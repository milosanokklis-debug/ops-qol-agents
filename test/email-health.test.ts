import { test } from "node:test";
import assert from "node:assert/strict";
import { SENTINELS } from "./helpers/fake-google.ts";
import { setup, run, db, healthCalls, healthTasks, proposals, LEAKS, type Ctx } from "./helpers/email.ts";

const incident = (c: Ctx, label: string) => db(c, (s) => s.getState("email", `health:incident:${label}`));

function assertNoLeaks(c: Ctx) {
  const text = JSON.stringify([healthCalls(c), c.hub.reports, db(c, (s) => s.lastRuns("email"))]);
  for (const s of [...SENTINELS, ...LEAKS]) assert.ok(!text.includes(s), `leaked ${s}`);
}

test("health (a): a revoked token gives one open, important feed-health task for that mailbox", async () => {
  const c = await setup();
  c.g.revoked.add("1//RT-school");
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  const h = healthTasks(c);
  assert.equal(h.length, 1);
  const t = h[0];
  assert.match(t.source_id, /^feed-health:school:\d{4}-\d\d-\d\dT/);
  assert.equal(t.source, "gmail");
  assert.equal(t.lane, "personal");
  assert.equal(t.kind, "personal");
  assert.equal(t.status, "open");
  assert.equal(t.important, true);
  assert.equal(t.url, null);
  assert.equal(t.title, "Email (school) failed: sign in again: email login school");
  const since = t.source_id.slice("feed-health:school:".length);
  assert.deepEqual(t.meta, {
    feed_health: true,
    agent: "email",
    mailbox: "school",
    error_class: "revoked_token",
    error: "sign in again: email login school",
    next_step: "run: ops-pc email login school",
    runs_failed: 1,
    since,
    last_failed_at: since,
  });
  assertNoLeaks(c);
});

test("health (b): a second failing run keeps the incident with runs_failed 2", async () => {
  const c = await setup();
  c.g.revoked.add("1//RT-school");
  await run(c.env, "run");
  const first = healthTasks(c)[0].source_id;
  await run(c.env, "run");
  const h = healthTasks(c);
  assert.equal(h.length, 1);
  assert.equal(h[0].source_id, first);
  assert.equal(h[0].status, "open");
  assert.equal(h[0].meta.runs_failed, 2);
});

test("health (c): the next good run closes the task and clears the incident; a later failure opens a new one", async () => {
  const c = await setup();
  c.g.revoked.add("1//RT-school");
  await run(c.env, "run");
  const first = healthTasks(c)[0].source_id;
  c.g.revoked.delete("1//RT-school");
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.equal(c.hub.tasks.get(`gmail|${first}`)?.status, "done");
  assert.equal(incident(c, "school"), null);
  assert.ok(c.hub.tasks.has("gmail|t-msg"));
  await new Promise((ok) => setTimeout(ok, 5));
  c.g.revoked.add("1//RT-school");
  await run(c.env, "run");
  const open = healthTasks(c).filter((t) => t.status === "open");
  assert.equal(open.length, 1);
  assert.notEqual(open[0].source_id, first);
});

test("health (d): a persistent Gmail 503 or token 500 is transient", async () => {
  const c = await setup();
  c.g.gmailRefusal = { mailbox: "school", status: 503, body: {} };
  await run(c.env, "run");
  const t = healthTasks(c)[0];
  assert.equal(t.meta.error_class, "transient");
  assert.equal(t.meta.next_step, "nothing to do if the next run (06:00 or 12:00) succeeds; else check the network and run: ops-pc email run");

  const d = await setup();
  d.g.tokenFlaky = { failures: 99, status: 500 };
  const r = await run(d.env, "run");
  assert.equal(r.rc, 1, "every mailbox failed");
  const h = healthTasks(d);
  assert.deepEqual(h.map((x) => [x.meta.mailbox, x.meta.error_class]).sort(), [["personal", "transient"], ["school", "transient"]]);
  assertNoLeaks(d);
});

test("health (e): a Gmail 401 is auth_expired", async () => {
  const c = await setup();
  c.g.gmailRefusal = { mailbox: "school", status: 401, body: {} };
  await run(c.env, "run");
  const t = healthTasks(c)[0];
  assert.equal(t.meta.error_class, "auth_expired");
  assert.equal(t.meta.next_step, "run: ops-pc email login school");
});

test("health (f): --print queues no health task and writes no incident", async () => {
  const c = await setup();
  c.g.revoked.add("1//RT-school");
  await run(c.env, "run", "--print");
  assert.equal(healthTasks(c).length, 0);
  assert.equal(incident(c, "school"), null);
  assert.equal(db(c, (s) => s.pending("email").length), 0);
});

test("step 4 (a): a revoked mailbox does not stop a healthy one; the healthy one's old incident closes", async () => {
  const c = await setup();
  c.g.gmailRefusal = { mailbox: "personal", status: 401, body: {} };
  await run(c.env, "run");
  const old = healthTasks(c).find((t) => t.meta.mailbox === "personal")!;
  assert.equal(old.status, "open");
  c.g.gmailRefusal = undefined;
  c.g.revoked.add("1//RT-school");
  const schoolCursor = db(c, (s) => s.getState("email", "cursor:school"));
  const personalCursor = db(c, (s) => s.getState("email", "cursor:personal"));
  assert.equal(personalCursor, null);
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.ok(c.hub.tasks.has("gmail|t-p1"), "personal delivered");
  assert.ok(Number(db(c, (s) => s.getState("email", "cursor:personal"))) > 0, "personal cursor advanced");
  assert.equal(db(c, (s) => s.getState("email", "cursor:school")), schoolCursor, "school cursor kept");
  assert.equal(c.hub.tasks.get(`gmail|${old.source_id}`)?.status, "done");
  const open = healthTasks(c).filter((t) => t.status === "open");
  assert.deepEqual(open.map((t) => t.meta.mailbox), ["school"]);
});

test("step 4 (b): each mailbox refreshes its token once and Gmail sees the refreshed token", async () => {
  const c = await setup();
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  const refreshes = c.g.tokenRequests.filter((p) => p.get("grant_type") === "refresh_token").map((p) => p.get("refresh_token"));
  assert.deepEqual(refreshes, ["1//RT-school", "1//RT-personal"]);
  assert.ok(c.g.gmailRequests.length > 0);
  // The fake names the mailbox only for a refreshed access token (ya29.AT-<mailbox>).
  for (const q of c.g.gmailRequests) assert.ok(q.mailbox === "school" || q.mailbox === "personal", JSON.stringify(q));
});

test("step 4 (c): a failed delivery fails that mailbox with class unknown; the next mailbox still runs", async () => {
  const c = await setup();
  let fail = 1;
  c.hub.respond = () => (fail-- > 0 ? 500 : null);
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.match(r.err, /1 of 2 mailboxes failed: school/);
  const h = healthTasks(c);
  assert.equal(h.length, 1);
  assert.equal(h[0].meta.mailbox, "school");
  assert.equal(h[0].meta.error_class, "unknown");
  assert.equal(h[0].meta.next_step, "run: ops-pc email status and read the error");
  assert.ok(c.hub.tasks.has("gmail|t-p1"), "personal delivered");
  assertNoLeaks(c);
});

test("step 5: re-runs, a retried transient failure and a failed run make no duplicate tasks or proposals", async () => {
  const c = await setup();
  assert.equal((await run(c.env, "run")).rc, 0);
  assert.equal((await run(c.env, "run")).rc, 0);
  c.g.gmailFlaky = { mailbox: "school", failures: 2, status: 503 };
  db(c, (s) => s.setState("email", "cursor:school", null));
  assert.equal((await run(c.env, "run")).rc, 0, "retried and read the threads again from the lookback");
  c.g.gmailRefusal = { mailbox: "school", status: 503, body: {} };
  await run(c.env, "run");
  c.g.gmailRefusal = undefined;
  assert.equal((await run(c.env, "run")).rc, 0);

  const threadUpserts = c.hub.calls.filter((t) => !t.meta.feed_health).map((t) => t.source_id).sort();
  assert.deepEqual(threadUpserts, ["t-inv", "t-msg", "t-p1"], "one upsert per thread");
  assert.equal(proposals(c).length, 1, "one proposal for the invite");
  const h = healthTasks(c);
  assert.equal(h.length, 1, "one feed-health task for the one incident");
  assert.equal(h[0].status, "done");
});

test("a damaged incident row does not stop the run: the mailbox opens a fresh incident, the others are delivered", async () => {
  const c = await setup();
  db(c, (s) => s.setState("email", "health:incident:school", "{not json"));
  c.g.revoked.add("1//RT-school");
  const r = await run(c.env, "run");
  assert.equal(r.rc, 0, r.err);
  assert.ok(c.hub.tasks.has("gmail|t-p1"));
  const h = healthTasks(c);
  assert.equal(h.length, 1);
  assert.equal(h[0].meta.runs_failed, 1);
});
