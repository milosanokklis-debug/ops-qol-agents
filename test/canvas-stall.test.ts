import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskInput } from "@ops-hub/client";
import { main } from "../src/cli.ts";
import { openReader } from "../src/canvas/browser.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { startFakeCanvas, type FakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
import { testEnv, captureIo } from "./helpers/env.ts";
import { tempDir } from "./helpers/tmp.ts";

// A Canvas that takes a request and never finishes answering it.
const GOTO_TIMEOUT_MS = 3000;
const LIMIT = { timeout: 90_000 };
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

/** `canvas run` against a fake Canvas with the given stall. */
async function run(stall: NonNullable<FakeCanvas["stall"]>) {
  fc.stall = stall;
  fc.requests.length = 0;
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify({ estimates: [] }));
  const io = captureIo({ ...t.env, OPS_PC_CANVAS_URL: fc.url, OPS_PC_BROWSER_CHANNEL: readerChannel(), OPS_PC_CANVAS_PROFILE: join(t.root, "profile"),
    OPS_PC_TZ: "America/New_York", FAKE_CLAUDE_DIR: claudeDir, OPS_PC_CANVAS_RETRY_BASE_MS: "0", OPS_PC_CANVAS_GOTO_TIMEOUT_MS: String(GOTO_TIMEOUT_MS) });
  const rc = await main(["canvas", "run"], io);
  return {
    rc,
    err: io.errors.join("\n"),
    loads: fc.requests.filter((r) => r === `GET ${stall.path}`).length,
    health: hub.calls.filter((c: TaskInput) => c.source_id.startsWith("feed-health:")),
    homework: hub.calls.filter((c: TaskInput) => c.source_id === "101:2001").length,
  };
}

function assertGivenUp(r: Awaited<ReturnType<typeof run>>) {
  assert.equal(r.rc, 1, r.err);
  assert.equal(r.loads, 3);
  assert.equal(r.homework, 0);
  assert.equal(r.health.length, 1);
  assert.equal(r.health[0].status, "open");
  assert.equal(r.health[0].important, true);
  assert.equal(r.health[0].meta.error_class, "transient");
}

function assertRecovered(r: Awaited<ReturnType<typeof run>>) {
  assert.equal(r.rc, 0, r.err);
  assert.equal(r.loads, 2);
  assert.equal(r.homework, 1);
  assert.equal(r.health.length, 0);
}

for (const path of ["/", "/courses/101/assignments"]) {
  test(`${path} never answers: 3 reads, then one transient health task`, LIMIT, async () => {
    assertGivenUp(await run({ path, times: 99 }));
  });
  test(`${path} stalls once: the retry ends ok`, LIMIT, async () => {
    assertRecovered(await run({ path, times: 1 }));
  });
}

const CARDS = "/api/v1/dashboard/dashboard_cards";
test("a JSON body that never ends: 3 reads, then one transient health task", LIMIT, async () => {
  assertGivenUp(await run({ path: CARDS, times: 99, midBody: true }));
});
test("a JSON body that stalls once: the retry ends ok", LIMIT, async () => {
  assertRecovered(await run({ path: CARDS, times: 1, midBody: true }));
});

test("the session is not saved after a page that failed to load", LIMIT, async () => {
  fc.stall = { path: "/", times: 99 };
  const dir = tempDir();
  const sessionFile = join(dir, "session.json");
  const r = await openReader({ profileDir: join(dir, "profile"), canvasUrl: fc.url, channel: readerChannel(), headless: true, sessionFile, gotoTimeoutMs: GOTO_TIMEOUT_MS });
  try {
    await r.page.goto(fc.url + "/set-session");
    await assert.rejects(r.page.goto(fc.url + "/"), { name: "TimeoutError" });
  } finally {
    await r.close();
  }
  assert.ok(!existsSync(sessionFile));
});
