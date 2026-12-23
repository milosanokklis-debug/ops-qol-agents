import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TaskInput } from "@ops-hub/client";
import { openStore } from "../src/common/store.ts";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { startFakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
import { canvasSettings } from "../src/canvas/settings.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

// Made-up course data.
const A = { id: 2001, course_id: 101, name: "Worksheet 1", due_at: "2026-10-31T23:59:00-04:00", html_url: "https://canvas.example.test/courses/101/assignments/2001",
  points_possible: 10, submission_types: ["online_upload"], workflow_state: "published", published: true };
const fc = await startFakeCanvas({
  cards: [{ id: "101", shortName: "Course A" }],
  groups: { "101": [{ id: 1, name: "Homework", assignments: [A] }] },
  submissions: { "101": [{ id: 9001, assignment_id: 2001, workflow_state: "unsubmitted", submitted_at: null, excused: null }] },
});
after(() => fc.close());
const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

async function setup() {
  fc.mode = "signed-in";
  fc.failNext = 0;
  fc.failStatus = 503;
  fc.data.cards = [{ id: "101", shortName: "Course A" }];
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify({ estimates: [] }));
  const env = { ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel(), OPS_PC_CANVAS_PROFILE: join(t.root, "profile"), OPS_PC_TZ: "America/New_York", FAKE_CLAUDE_DIR: claudeDir, OPS_PC_CANVAS_RETRY_BASE_MS: "0" };
  return { hub, env };
}
const canvasRun = async (env: Record<string, string | undefined>) => {
  const io = captureIo(env);
  return { rc: await main(["canvas", "run"], io), err: io.errors.join("\n") };
};
const health = (hub: FakeHub): TaskInput[] => hub.calls.filter((c) => c.source_id.startsWith("feed-health:"));

test("AC-3.3 a signed-out run reports one open, important feed-health task; a repeat sends nothing new", async () => {
  const { hub, env } = await setup();
  fc.mode = "login";
  const r1 = await canvasRun(env);
  assert.equal(r1.rc, 0, r1.err);
  const h = health(hub);
  assert.equal(h.length, 1);
  const t = h[0];
  assert.equal(t.source, "canvas");
  assert.match(t.source_id, /^feed-health:\d{4}-\d\d-\d\dT/);
  assert.equal(t.kind, "personal");
  assert.equal(t.lane, "personal");
  assert.equal(t.important, true);
  assert.equal(t.status, "open");
  assert.match(t.title, /Canvas/);
  assert.equal(t.meta.feed_health, true);
  assert.match(String(t.meta.error), /sign/i);
  const r2 = await canvasRun(env);
  assert.equal(r2.rc, 0, r2.err);
  assert.equal(health(hub).length, 1, "a repeat of the same sign-in error sends nothing new to the hub");
  const store = openStore(join((env as Record<string, string | undefined>).OPS_PC_HOME!, "state", "state.db"));
  const inc = JSON.parse(store.getState("canvas", "health:incident")!);
  store.close();
  assert.equal(inc.runs_failed, 2);
  const io = captureIo(env);
  await main(["canvas", "status"], io);
  assert.match(io.lines.join("\n"), /signed out/);
});

test("AC-3.4 a good run closes the incident; the next failure opens a new one", async () => {
  const { hub, env } = await setup();
  fc.mode = "login";
  assert.equal((await canvasRun(env)).rc, 0);
  const first = health(hub)[0].source_id;
  fc.mode = "signed-in";
  const ok = await canvasRun(env);
  assert.equal(ok.rc, 0, ok.err);
  const closed = health(hub).at(-1)!;
  assert.equal(closed.source_id, first);
  assert.equal(closed.status, "done");
  assert.ok(hub.tasks.has("canvas|101:2001"));
  const before = health(hub).length;
  assert.equal((await canvasRun(env)).rc, 0);
  assert.equal(health(hub).length, before, "a good run with no incident sends no health task");
  await new Promise((r) => setTimeout(r, 1100));
  fc.mode = "login";
  assert.equal((await canvasRun(env)).rc, 0);
  const again = health(hub).at(-1)!;
  assert.equal(again.status, "open");
  assert.notEqual(again.source_id, first);
});

test("AC-3.5 a run with zero courses reports feed health like a failure", async () => {
  const { hub, env } = await setup();
  fc.data.cards = [];
  assert.notEqual((await canvasRun(env)).rc, 0);
  const h = health(hub);
  assert.equal(h.length, 1);
  assert.match(String(h[0].meta.error), /no courses/);
  fc.data.cards = [{ id: "101", shortName: "Course A" }];
});

const homework = (hub: FakeHub) => hub.calls.filter((c) => !c.source_id.startsWith("feed-health:"));
const saveSession = (env: Record<string, string | undefined>) => {
  const f = canvasSettings(env).sessionFile;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify([{ name: "_normandy_session", value: "old", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }]));
};

async function expectSignIn(hub: FakeHub, env: Record<string, string | undefined>, cls: string) {
  const r1 = await canvasRun(env);
  assert.equal(r1.rc, 0, r1.err);
  const h = health(hub);
  assert.equal(h.length, 1);
  assert.equal(h[0].status, "open");
  assert.equal(h[0].important, true);
  assert.equal(h[0].meta.error_class, cls);
  assert.equal(h[0].meta.next_step, "Run `ops-pc canvas login` on the PC and sign in");
  assert.equal(homework(hub).length, 0, "no homework task delivered");
  const calls = hub.calls.length;
  const r2 = await canvasRun(env);
  assert.equal(r2.rc, 0, r2.err);
  assert.equal(hub.calls.length, calls, "a repeat run sends no new hub call");
}

test("step 3: a sign-in page with no saved session is signed_out", async () => {
  const { hub, env } = await setup();
  fc.mode = "login";
  await expectSignIn(hub, env, "signed_out");
});

test("step 3: a sign-in page after a saved session is auth_expired", async () => {
  const { hub, env } = await setup();
  saveSession(env);
  fc.mode = "login";
  await expectSignIn(hub, env, "auth_expired");
  assert.match(String(health(hub)[0].meta.error), /expired/);
});

test("step 3: an API 401 after a saved session is auth_expired, not retried", async () => {
  const { hub, env } = await setup();
  saveSession(env);
  fc.failStatus = 401;
  fc.failNext = 99;
  await expectSignIn(hub, env, "auth_expired");
  assert.equal(fc.failNext, 97, "one dashboard load per run: a sign-in error is not retried");
  fc.failNext = 0;
  fc.failStatus = 503;
});

const openHealth = (hub: FakeHub) => [...hub.tasks.values()].filter((t) => t.meta?.feed_health === true && t.status === "open");

test("step 4: a good run after a transient incident closes its task", async () => {
  const { hub, env } = await setup();
  fc.failNext = 99;
  assert.equal((await canvasRun(env)).rc, 1);
  const id = health(hub)[0].source_id;
  assert.equal(openHealth(hub).length, 1);
  fc.failNext = 0;
  const ok = await canvasRun(env);
  assert.equal(ok.rc, 0, ok.err);
  assert.equal(hub.tasks.get(`canvas|${id}`)?.status, "done");
  assert.equal(openHealth(hub).length, 0);
});

test("step 4: signed_out then persistent transient leaves one open task, now transient, with class in the title", async () => {
  const { hub, env } = await setup();
  fc.mode = "login";
  assert.equal((await canvasRun(env)).rc, 0);
  const id = health(hub)[0].source_id;
  assert.match(health(hub)[0].title, /^Canvas feed failed \(signed_out\): /);
  fc.mode = "signed-in";
  fc.failNext = 99;
  assert.equal((await canvasRun(env)).rc, 1);
  fc.failNext = 0;
  const open = openHealth(hub);
  assert.equal(open.length, 1);
  assert.equal(open[0].source_id, id);
  assert.equal(open[0].important, true);
  assert.equal(open[0].meta.error_class, "transient");
  assert.equal(open[0].meta.error, "Canvas API answered 503");
  assert.ok(String(open[0].meta.next_step).length > 0);
  assert.equal(open[0].title, "Canvas feed failed (transient): Canvas API answered 503");
});

test("an incident stored before error classes closes with class unknown, not undefined", async () => {
  const { hub, env } = await setup();
  const store = openStore(join((env as Record<string, string | undefined>).OPS_PC_HOME!, "state", "state.db"));
  store.setState("canvas", "health:incident", JSON.stringify({ since: "2026-12-01T05:30:00.000Z", runs_failed: 1, last_error: "no courses: x", last_failed_at: "2026-12-01T05:30:00.000Z" }));
  store.close();
  const ok = await canvasRun(env);
  assert.equal(ok.rc, 0, ok.err);
  const done = hub.tasks.get("canvas|feed-health:2026-12-01T05:30:00.000Z");
  assert.equal(done?.status, "done");
  assert.equal(done?.title, "Canvas feed failed (unknown): no courses: x");
  assert.equal(done?.meta.error_class, "unknown");
});

const isHealth = (t: TaskInput) => t.meta?.feed_health === true;
const failHomework = (hub: FakeHub, status: number) => { hub.respond = (t) => (isHealth(t) ? null : status); };
const pendingRows = (env: Record<string, string | undefined>) => {
  const store = openStore(join(env.OPS_PC_HOME!, "state", "state.db"));
  const rows = store.pending("canvas");
  store.close();
  return rows;
};

function onlyOpenDelivery(hub: FakeHub): TaskInput {
  const open = openHealth(hub);
  assert.equal(open.length, 1);
  assert.equal(open[0].important, true);
  assert.equal(open[0].meta.error_class, "delivery");
  assert.ok(String(open[0].meta.next_step).length > 0);
  return open[0];
}

test("delivery: refused homework keeps one open task without hub detail; the next good run closes it", async () => {
  const { hub, env } = await setup();
  failHomework(hub, 422);
  assert.equal((await canvasRun(env)).rc, 1);
  const id = onlyOpenDelivery(hub).source_id;
  assert.equal((await canvasRun(env)).rc, 1);
  const t = onlyOpenDelivery(hub);
  assert.equal(t.source_id, id);
  const { since, last_failed_at, ...meta } = t.meta;
  assert.doesNotMatch(t.title + JSON.stringify(meta), /422|forced|Worksheet/);
  hub.respond = () => null;
  const ok = await canvasRun(env);
  assert.equal(ok.rc, 0, ok.err);
  assert.equal(hub.tasks.get(`canvas|${id}`)?.status, "done");
});

test("delivery: a 500 for homework only still delivers the health task at once", async () => {
  const { hub, env } = await setup();
  failHomework(hub, 500);
  assert.equal((await canvasRun(env)).rc, 1);
  onlyOpenDelivery(hub);
});

test("delivery: with the hub down the health task waits, and a good run leaves nothing open or pending", async () => {
  const { hub, env } = await setup();
  hub.respond = () => 500;
  assert.equal((await canvasRun(env)).rc, 1);
  assert.equal(pendingRows(env).filter((r) => isHealth(r.body) && r.body.status === "open").length, 1);
  hub.respond = () => null;
  const ok = await canvasRun(env);
  assert.equal(ok.rc, 0, ok.err);
  assert.ok(hub.tasks.has("canvas|101:2001"));
  assert.equal(openHealth(hub).length, 0);
  assert.equal(pendingRows(env).length, 0);
});

test("delivery: a health task queued while the hub was down arrives once, open, when only homework still fails", async () => {
  const { hub, env } = await setup();
  hub.respond = () => 500;
  assert.equal((await canvasRun(env)).rc, 1);
  failHomework(hub, 422);
  assert.equal((await canvasRun(env)).rc, 1);
  onlyOpenDelivery(hub);
});

test("delivery: an open read incident is not closed while homework is refused", async () => {
  const { hub, env } = await setup();
  fc.failNext = 99;
  assert.equal((await canvasRun(env)).rc, 1);
  const id = health(hub)[0].source_id;
  fc.failNext = 0;
  failHomework(hub, 422);
  assert.equal((await canvasRun(env)).rc, 1);
  assert.equal(onlyOpenDelivery(hub).source_id, id);
  assert.ok(health(hub).every((c) => c.status !== "done"));
});
