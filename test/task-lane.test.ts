// Canvas and email Tasks carry the device's lane, not a fixed one. No Chrome needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as canvas from "../src/canvas/health.ts";
import * as email from "../src/email/health.ts";
import { toTask } from "../src/email/run.ts";
import { taskLane } from "../src/common/deliver.ts";
import { paths } from "../src/common/paths.ts";
import { openStore, type Store } from "../src/common/store.ts";
import { testEnv } from "./helpers/env.ts";

const SIGNED_OUT = { cls: "signed_out", text: "signed out", nextStep: "sign in" } as const;

function withStore(fn: (store: Store) => void) {
  const store = openStore(paths(testEnv().env).dbFile);
  try {
    fn(store);
  } finally {
    store.close();
  }
}
const queued = (store: Store) => store.pending().map((r) => [r.body.status, r.body.lane]);

for (const report of ["reportFailure", "reportSignedOut"] as const) {
  test(`canvas health: ${report} and reportRecovered queue Tasks in the given lane`, () => withStore((store) => {
    canvas[report](store, "default", "work", SIGNED_OUT);
    assert.deepEqual(queued(store), [["open", "work"]]);
    canvas.reportRecovered(store, "default", "work");
    assert.deepEqual(queued(store), [["done", "work"]]);
  }));
}

test("email health: reportFailure and reportRecovered queue Tasks in the given lane", () => withStore((store) => {
  email.reportFailure(store, "school", "work", "Gmail is unreachable", "transient");
  assert.deepEqual(queued(store), [["open", "work"]]);
  email.reportRecovered(store, "school", "work");
  assert.deepEqual(queued(store), [["done", "work"]]);
}));

test("an email Task carries the given lane", () => {
  const thread = { id: "t-1", messages: [{ id: "m-1", at: 0, sent: false, from: "a@example.test", subject: "Question", snippet: "" }] };
  const verdict = { class: "reply_owed", important: true, due_at: null, event: null } as const;
  assert.equal(toTask({ label: "school", address: "me@example.test" }, thread, verdict, "work").lane, "work");
});

for (const lane of ["personal", "work", "hub"]) {
  test(`Tasks take the lane from config.json: ${lane}`, () => {
    const { env } = testEnv();
    mkdirSync(paths(env).configDir, { recursive: true });
    writeFileSync(join(paths(env).configDir, "config.json"), JSON.stringify({ lane }));
    assert.equal(taskLane(env), lane);
  });
}
