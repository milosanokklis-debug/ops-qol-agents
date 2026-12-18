import { test } from "node:test";
import assert from "node:assert/strict";
import { SENTINELS } from "./helpers/fake-google.ts";
import { setup, run, db, healthCalls, healthTasks, LEAKS, type Ctx } from "./helpers/email.ts";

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
