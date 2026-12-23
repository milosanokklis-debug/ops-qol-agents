import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskInput } from "@ops-hub/client";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { startFakeCanvas, type FakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

// Two made-up courses with one assignment each: a run that reads only one of them must never end ok.
const assignment = (course: number, id: number) => ({ id, course_id: course, name: `Worksheet ${id}`, due_at: "2026-10-31T23:59:00-04:00",
  html_url: `https://canvas.example.test/courses/${course}/assignments/${id}`, points_possible: 10, submission_types: ["online_upload"], workflow_state: "published", published: true });
const submission = (id: number) => [{ id: id + 7000, assignment_id: id, workflow_state: "unsubmitted", submitted_at: null, excused: null }];
const fc = await startFakeCanvas({
  cards: [{ id: "101", shortName: "Course A" }, { id: "102", shortName: "Course B" }],
  groups: { "101": [{ id: 1, name: "Homework", assignments: [assignment(101, 2001)] }], "102": [{ id: 2, name: "Homework", assignments: [assignment(102, 2002)] }] },
  submissions: { "101": submission(2001), "102": submission(2002) },
});
after(() => fc.close());
const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

const LIMIT = { timeout: 90_000 };
const CARDS = "/api/v1/dashboard/dashboard_cards";
const GROUPS = "/api/v1/courses/102/assignment_groups";

type Faults = Pick<FakeCanvas, "pageFailure" | "drop" | "cancels" | "redirect">;

async function setup() {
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

async function canvasRun(env: Record<string, string | undefined>, faults: Faults = {}) {
  Object.assign(fc, { pageFailure: undefined, drop: undefined, cancels: undefined, redirect: undefined, ...faults });
  fc.requests.length = 0;
  const io = captureIo(env);
  const rc = await main(["canvas", "run"], io);
  /** One dashboard load per read. */
  return { rc, err: io.errors.join("\n"), reads: fc.requests.filter((r) => r === "GET /").length };
}

const health = (hub: FakeHub): TaskInput[] => hub.calls.filter((c) => c.source_id.startsWith("feed-health:"));
const homework = (hub: FakeHub) => hub.calls.filter((c) => !c.source_id.startsWith("feed-health:")).map((c) => c.source_id).sort();
const BOTH = ["101:2001", "102:2002"];

function assertOneOpenTask(hub: FakeHub, errorClass: string) {
  assert.deepEqual(homework(hub), [], "nothing is delivered from a partial read");
  const h = health(hub);
  assert.equal(h.length, 1);
  assert.equal(h[0].status, "open");
  assert.equal(h[0].important, true);
  assert.equal(h[0].meta.error_class, errorClass);
}

const lasting: [string, Faults][] = [
  ["an HTML 502 on assignment_groups", { pageFailure: { path: GROUPS, status: 502, times: 99 } }],
  ["a dropped assignment_groups request", { drop: { path: GROUPS, times: 99 } }],
  ["an assignment_groups body cut off mid-way", { drop: { path: GROUPS, times: 99, midBody: true } }],
  ["a dropped students/submissions request", { drop: { path: "/api/v1/courses/102/students/submissions", times: 99 } }],
  ["an HTML 503 on dashboard_cards",{ pageFailure: { path: CARDS, status: 503, times: 99 } }],
];
for (const [name, faults] of lasting) {
  test(`unseen failure: ${name} that lasts ends with one open transient task`, LIMIT, async () => {
    const { hub, env } = await setup();
    const r = await canvasRun(env, structuredClone(faults));
    assert.equal(r.rc, 1, r.err);
    assert.equal(r.reads, 3);
    assertOneOpenTask(hub, "transient");
  });
}

for (const [path, status] of [[CARDS, 503], [GROUPS, 502]] as const) {
  test(`unseen failure: one HTML ${status} on ${path} is retried and the run ends ok`, LIMIT, async () => {
    const { hub, env } = await setup();
    const r = await canvasRun(env, { pageFailure: { path, status, times: 1 } });
    assert.equal(r.rc, 0, r.err);
    assert.equal(r.reads, 2);
    assert.deepEqual(homework(hub), BOTH);
    assert.equal(health(hub).length, 0);
  });
}

test("unseen failure: an API request the page cancels itself is not a failure", LIMIT, async () => {
  const { hub, env } = await setup();
  const r = await canvasRun(env, { cancels: "/api/v1/users/self/activity" });
  assert.equal(r.rc, 0, r.err);
  assert.equal(r.reads, 1);
  assert.deepEqual(homework(hub), BOTH);
});

const unlisted: [string, string, Partial<FakeCanvas["data"]> & Faults][] = [
  ["answers an HTML 404", "transient", { pageFailure: { path: GROUPS, status: 404, times: 99 } }],
  ["answers an object, not a list", "parse", { groups: { ...fc.data.groups, "102": { message: "unavailable" } as unknown as unknown[] } }],
  ["is never asked for: the course page redirects to the course home", "parse", { redirect: { path: "/courses/102/assignments", to: "/courses/102" } }],
];
for (const [name, errorClass, { groups, ...faults }] of unlisted) {
  test(`partial read: a course whose assignment list ${name} fails the run`, LIMIT, async () => {
    const { hub, env } = await setup();
    const listed = fc.data.groups;
    if (groups) fc.data.groups = groups;
    try {
      const r = await canvasRun(env, structuredClone(faults));
      assert.equal(r.rc, 1, r.err);
      assert.match(r.err, /the assignment list of course 102 did not load/);
    } finally {
      fc.data.groups = listed;
    }
    assertOneOpenTask(hub, errorClass);
  });
}

test("partial read: a course with no assignments is not a failure", LIMIT, async () => {
  const { hub, env } = await setup();
  const listed = fc.data.groups;
  fc.data.groups = { ...listed, "102": [] };
  try {
    const r = await canvasRun(env);
    assert.equal(r.rc, 0, r.err);
  } finally {
    fc.data.groups = listed;
  }
  assert.deepEqual(homework(hub), ["101:2001"]);
  assert.equal(health(hub).length, 0);
});

for (const [name, faults] of [lasting[0], lasting[1]]) {
  test(`incident: an open task survives a partial read (${name}) and closes on a full read`, LIMIT, async () => {
    const { hub, env } = await setup();
    assert.equal((await canvasRun(env, { pageFailure: { path: CARDS, status: 503, times: 99 } })).rc, 1);
    const [open] = health(hub);
    assert.equal(open.status, "open");

    const partial = await canvasRun(env, structuredClone(faults));
    assert.equal(partial.rc, 1, partial.err);
    assert.deepEqual(health(hub).filter((c) => c.source_id !== open.source_id || c.status !== "open"), [], "still the one open task");
    assert.deepEqual(homework(hub), []);

    const full = await canvasRun(env);
    assert.equal(full.rc, 0, full.err);
    const last = health(hub).at(-1)!;
    assert.deepEqual([last.source_id, last.status], [open.source_id, "done"]);
    assert.deepEqual(homework(hub), BOTH);
  });
}

const PAGE = "/courses/102/assignments";
const pageFaults: [string, (times: number) => Faults][] = [
  ["answers HTML 502", (times) => ({ pageFailure: { path: PAGE, status: 502, times } })],
  ["is dropped", (times) => ({ drop: { path: PAGE, times } })],
];
for (const [name, fault] of pageFaults) {
  test(`incident: the page of one of two courses ${name} once: the run ends ok`, LIMIT, async () => {
    const { hub, env } = await setup();
    const r = await canvasRun(env, fault(1));
    assert.equal(r.rc, 0, r.err);
    assert.deepEqual(homework(hub), BOTH);
    assert.equal(health(hub).length, 0);
  });

  test(`incident: the page of one of two courses ${name} every time: one open transient task`, LIMIT, async () => {
    const { hub, env } = await setup();
    const r = await canvasRun(env, fault(99));
    assert.equal(r.rc, 1, r.err);
    assert.equal(r.reads, 3);
    assertOneOpenTask(hub, "transient");
  });
}
