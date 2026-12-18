import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, run, db } from "./helpers/email.ts";
import { retryingFetch } from "../src/email/retry.ts";

const listCalls = (c: Awaited<ReturnType<typeof setup>>, mailbox: string) =>
  c.g.gmailRequests.filter((r) => r.mailbox === mailbox && r.path === "/gmail/v1/users/me/threads").length;
const lastRun = (c: Awaited<ReturnType<typeof setup>>, label: string) => db(c, (s) => s.lastRuns("email").find((r) => r.scope === label));

test("retry (a): Gmail answering 503 twice then ok: the mailbox succeeds and its tasks go out", async () => {
  const c = await setup();
  c.g.gmailFlaky = { mailbox: "school", failures: 2, status: 503 };
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.ok(c.hub.tasks.has("gmail|t-msg"));
  assert.ok(c.hub.tasks.has("gmail|t-inv"));
  assert.equal(lastRun(c, "school")?.error, null);
  assert.equal(listCalls(c, "school"), 3);
});

test("retry (b): the token endpoint answering 500 once then ok: the run succeeds", async () => {
  const c = await setup();
  c.g.tokenFlaky = { failures: 1, status: 500 };
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(lastRun(c, "school")?.error, null);
  assert.equal(lastRun(c, "personal")?.error, null);
  assert.ok(c.hub.tasks.has("gmail|t-msg"));
  assert.ok(c.hub.tasks.has("gmail|t-p1"));
});

test("retry (c): Gmail always answering 503: exactly 3 attempts, then the mailbox fails", async () => {
  const c = await setup();
  c.g.gmailRefusal = { mailbox: "school", status: 503, body: {} };
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(listCalls(c, "school"), 3);
  assert.match(lastRun(c, "school")?.error ?? "", /gmail 503/);
  assert.equal(lastRun(c, "personal")?.error, null);
});

test("retry (d): a Gmail 401 is not retried", async () => {
  const c = await setup();
  c.g.gmailRefusal = { mailbox: "school", status: 401, body: {} };
  await run(c.env, "run");
  assert.equal(listCalls(c, "school"), 1);
});

test("retry: invalid_grant is not retried", async () => {
  const c = await setup();
  c.g.revoked.add("1//RT-school");
  await run(c.env, "run");
  assert.equal(c.g.tokenRequests.filter((p) => p.get("refresh_token") === "1//RT-school").length, 1);
});

test("retry: a request whose timeout fired is not retried", async () => {
  let calls = 0;
  const failing = (async () => {
    calls++;
    throw new DOMException("timed out", "TimeoutError");
  }) as typeof fetch;
  const f = retryingFetch(failing, { OPS_PC_EMAIL_RETRY_BASE_MS: "0" });
  await assert.rejects(f("http://127.0.0.1:9/", { signal: AbortSignal.abort() }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(f("http://127.0.0.1:9/"));
  assert.equal(calls, 3, "a network error without an aborted signal is retried");
});
