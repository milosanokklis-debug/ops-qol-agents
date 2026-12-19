// Canvas sign-in per account label: `default` keeps today's paths; each other label has its own profile, session,
// feed health (`canvas.<label>`) and incident.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TaskInput } from "@ops-hub/client";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { paths } from "../src/common/paths.ts";
import { canvasSettings, listCanvasAccounts, saveCanvasAccount } from "../src/canvas/settings.ts";
import { startFakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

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

test("with no accounts file, default keeps today's profile and session paths", () => {
  const t = testEnv();
  const env = { ...t.env, OPS_PC_CANVAS_PROFILE: undefined };
  const s = canvasSettings(env, "default");
  assert.equal(s.profileDir, join(paths(env).stateDir, "chrome-canvas"));
  assert.equal(s.sessionFile, join(paths(env).stateDir, "canvas-session.json"));
  assert.equal(canvasSettings({ ...env, OPS_PC_CANVAS_PROFILE: "/p" }, "default").profileDir, "/p");
  assert.deepEqual(listCanvasAccounts(env), ["default"]);
});

test("labels default and uni have their own profile and session; a bad label is refused", () => {
  const t = testEnv();
  saveCanvasAccount(t.env, "uni");
  assert.deepEqual(listCanvasAccounts(t.env), ["default", "uni"]);
  const [d, u] = [canvasSettings(t.env, "default"), canvasSettings(t.env, "uni")];
  assert.notEqual(d.profileDir, u.profileDir);
  assert.notEqual(d.sessionFile, u.sessionFile);
  assert.throws(() => canvasSettings(t.env, "a/b"), /label/);
  assert.throws(() => canvasSettings(t.env, "x".repeat(33)), /label/);
  assert.throws(() => saveCanvasAccount(t.env, "../x"), /label/);
});

test("a run over default and uni reports feed health canvas and canvas.uni; a signed-out uni opens an incident only for uni", async () => {
  fc.mode = "cookie";
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify({ estimates: [] }));
  const env = { ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel(), OPS_PC_CANVAS_PROFILE: join(t.root, "profile"), OPS_PC_TZ: "America/New_York", FAKE_CLAUDE_DIR: claudeDir, OPS_PC_CANVAS_RETRY_BASE_MS: "0" };
  saveCanvasAccount(env, "uni");
  const f = canvasSettings(env, "default").sessionFile;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify([{ name: "_normandy_session", value: "s", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }]));

  const io = captureIo(env);
  const rc = await main(["canvas", "run"], io);
  fc.mode = "signed-in";
  assert.equal(rc, 0, io.errors.join("\n"));
  const feeds = hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => r.body as { feed: string; last_error?: string });
  assert.deepEqual(feeds.map((x) => x.feed).sort(), ["canvas", "canvas.uni"]);
  assert.equal(feeds.find((x) => x.feed === "canvas")!.last_error, undefined);
  assert.match(String(feeds.find((x) => x.feed === "canvas.uni")!.last_error), /signed out/);
  const health = hub.calls.filter((c: TaskInput) => c.source_id.startsWith("feed-health:") && c.status === "open");
  assert.equal(health.length, 1);
  assert.match(health[0].source_id, /^feed-health:uni:/);
  assert.match(health[0].title, /uni/);
  assert.ok(hub.tasks.has("canvas|101:2001"));

  const st = captureIo(env);
  await main(["canvas", "status"], st);
  const out = st.lines.join("\n");
  assert.match(out, /default/);
  assert.match(out, /uni .*signed out/);
});

test("an unknown error on default still runs uni and refreshes the hub's connections, then fails the run", async () => {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  const env = { ...t.env, OPS_PC_CANVAS_URL: "notaurl", OPS_PC_BROWSER_CHANNEL: readerChannel(), OPS_PC_CANVAS_RETRY_BASE_MS: "0" };
  saveCanvasAccount(env, "uni");
  const io = captureIo(env);
  assert.notEqual(await main(["canvas", "run"], io), 0);
  assert.ok(io.errors.some((l) => /^uni: Canvas read failed/.test(l)), io.errors.join("\n"));
  const feeds = hub.reports.filter((r) => r.path === "/d/v1/feeds/health").map((r) => (r.body as { feed: string }).feed);
  assert.deepEqual(feeds.sort(), ["canvas", "canvas.uni"]);
  assert.equal(hub.reports.filter((r) => r.path === "/d/v1/connections").length, 1);
});
