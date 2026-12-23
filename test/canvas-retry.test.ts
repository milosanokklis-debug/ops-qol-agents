import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskInput } from "@ops-hub/client";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { withRetry } from "../src/canvas/retry.ts";
import { TransientError } from "../src/canvas/errors.ts";
import { startFakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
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

async function setup(dashboard: "cards" | "graphql", failNext: number) {
  fc.mode = "signed-in";
  fc.dashboard = dashboard;
  fc.failNext = failNext;
  fc.pageFailure = undefined;
  fc.requests.length = 0;
  fc.graphql.length = 0;
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify({ estimates: [] }));
  const env = { ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel(), OPS_PC_CANVAS_PROFILE: join(t.root, "profile"),
    OPS_PC_TZ: "America/New_York", FAKE_CLAUDE_DIR: claudeDir, OPS_PC_CANVAS_RETRY_BASE_MS: "0" };
  return { hub, env };
}
const canvasRun = async (env: Record<string, string | undefined>) => {
  const io = captureIo(env);
  try {
    return { rc: await main(["canvas", "run"], io), err: io.errors.join("\n") };
  } finally {
    fc.dashboard = "cards";
    fc.failNext = 0;
  }
};
const health = (hub: FakeHub): TaskInput[] => hub.calls.filter((c) => c.source_id.startsWith("feed-health:"));
const dashboardLoads = () =>
  fc.requests.filter((r) => r === "GET /api/v1/dashboard/dashboard_cards").length + fc.graphql.filter((g) => g.endsWith("GetUserCourseStatistics")).length;

for (const dashboard of ["cards", "graphql"] as const) {
  test(`step 2 (${dashboard}): one transient dashboard failure is retried; the run succeeds with no health task`, async () => {
    const { hub, env } = await setup(dashboard, 1);
    const r = await canvasRun(env);
    assert.equal(r.rc, 0, r.err);
    assert.equal(dashboardLoads(), 2);
    assert.equal(hub.calls.filter((c) => c.source_id === "101:2001").length, 1, "each assignment task once");
    assert.equal(health(hub).length, 0, "no feed-health task");
  });
}

test("step 2: a persistent transient failure exits 1 after 3 loads with one open, important transient health task", async () => {
  const { hub, env } = await setup("cards", 99);
  const r = await canvasRun(env);
  assert.equal(r.rc, 1);
  assert.equal(dashboardLoads(), 3);
  assert.equal(hub.calls.filter((c) => c.source_id === "101:2001").length, 0);
  const h = health(hub);
  assert.equal(h.length, 1);
  assert.equal(h[0].status, "open");
  assert.equal(h[0].important, true);
  assert.equal(h[0].meta.error_class, "transient");
  assert.equal(h[0].meta.error, "Canvas API answered 503");
  assert.ok(h[0].meta.next_step);
});

test("step 2: withRetry backs off 2 s then 4 s with jitter and retries only transient errors", async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new TransientError("x"); }, { attempts: 3, baseMs: 2000, sleep }), TransientError);
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 1000 && waits[0] <= 3000, String(waits[0]));
  assert.ok(waits[1] >= 2000 && waits[1] <= 6000, String(waits[1]));
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new Error("other"); }, { attempts: 3, baseMs: 0, sleep }), /other/);
  assert.equal(calls, 1, "a non-transient error is not retried");
  assert.equal(await withRetry(async () => 7, { attempts: 3, baseMs: 0, sleep }), 7);
});

const pageLoads = (path: string) => fc.requests.filter((r) => r === `GET ${path}`).length;

for (const [status, path] of [[503, "/"], [502, "/"], [429, "/"], [503, "/courses/101/assignments"]] as const) {
  test(`html outage: one ${status} page on ${path} is retried; the run succeeds with no health task`, async () => {
    const { hub, env } = await setup("cards", 0);
    fc.pageFailure = { path, status, times: 1 };
    const r = await canvasRun(env);
    assert.equal(r.rc, 0, r.err);
    assert.equal(pageLoads(path), 2);
    assert.equal(hub.calls.filter((c) => c.source_id === "101:2001").length, 1);
    assert.equal(health(hub).length, 0);
  });
}

for (const path of ["/", "/courses/101/assignments"]) {
  test(`html outage: a persistent 503 page on ${path} ends with one open transient task`, async () => {
    const { hub, env } = await setup("cards", 0);
    fc.pageFailure = { path, status: 503, times: 99 };
    const r = await canvasRun(env);
    assert.equal(r.rc, 1);
    assert.equal(pageLoads(path), 3);
    const h = health(hub);
    assert.equal(h.length, 1);
    assert.equal(h[0].status, "open");
    assert.equal(h[0].meta.error_class, "transient");
    assert.equal(h[0].meta.error, "Canvas page answered 503");
    assert.equal(h[0].meta.next_step, "Nothing if the next run succeeds; else check the PC's network and Canvas status");
  });
}

test("html outage: a 200 page with no courses is still a parse failure, read once", async () => {
  const { hub, env } = await setup("cards", 0);
  const cards = fc.data.cards;
  fc.data.cards = [];
  try {
    const r = await canvasRun(env);
    assert.equal(r.rc, 1);
  } finally {
    fc.data.cards = cards;
  }
  assert.equal(pageLoads("/"), 1);
  assert.equal(health(hub)[0].meta.error_class, "parse");
});
