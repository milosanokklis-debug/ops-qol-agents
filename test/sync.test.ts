import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { DEFAULTS, defaultsFor, readCache } from "../src/common/agent-settings.ts";
import { unitDir } from "../src/timers/timers.ts";
import { paths } from "../src/common/paths.ts";
import { startFakeHub, servePcAgents, type FakeHub } from "./helpers/fake-hub.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled(closers.map((c) => c())));

interface Ctx { hub: FakeHub; env: Record<string, string | undefined>; calls: () => string[]; dir: string }

async function setup(): Promise<Ctx> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  setDevice(t.env, "dev-1", hub.url);
  closers.push(hub.close);
  const bin = join(t.root, "sysbin");
  mkdirSync(bin);
  const log = join(t.root, "systemctl.log");
  writeFileSync(join(bin, "systemctl"), [
    "#!/usr/bin/env bash",
    `echo "$*" >> ${log}`,
    'if [ "$2" = "$FAKE_SYSTEMCTL_FAIL" ]; then echo "Failed to connect to bus" >&2; exit 1; fi',
    'if [ "$2" = show ]; then case "${@: -1}" in *.service) echo "${FAKE_SERVICE_STATE:-inactive}" ;; *) printf "NextElapseUSecRealtime=@1766318400\\nActiveState=active\\n" ;; esac; fi',
    'if [ "$2" = show-environment ]; then printf "%b" "${FAKE_SYSTEMD_ENV:-PATH=/usr/bin\\nHOME=/home/u\\n}"; fi',
    "",
  ].join("\n"));
  chmodSync(join(bin, "systemctl"), 0o755);
  writeFileSync(join(bin, "loginctl"), "#!/usr/bin/env bash\necho yes\n");
  chmodSync(join(bin, "loginctl"), 0o755);
  writeFileSync(join(bin, "systemd-run"), ["#!/usr/bin/env bash", `echo "systemd-run $*" >> ${log}`, 'exit "${FAKE_SYSTEMD_RUN_RC:-0}"', ""].join("\n"));
  chmodSync(join(bin, "systemd-run"), 0o755);
  const env = { ...t.env, PATH: `${bin}:${t.env.PATH}` };
  // Seed, status and run results answer like the hub.
  const prev = hub.route;
  hub.route = (method, path, body) => {
    if (method === "POST" && path === "/d/v1/pc-agents/seed") return [200, { ...(body as object), version: 1, device_id: "dev-1", changed_by: "device:dev-1", note: "defaults" }];
    if (method === "POST" && path === "/d/v1/pc-agents/status") return [200, { ok: true }];
    if (method === "POST" && /^\/d\/v1\/pc-agents\/runs\/[^/]+\/result$/.test(path)) return [200, { state: "done" }];
    return prev(method, path, body);
  };
  return { hub, env, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []), dir: unitDir(env) };
}

const version = (agent: "canvas" | "email" | "scholarships", v: number, over: Record<string, unknown> = {}) => ({
  agent, version: v, settings: defaultsFor(agent).settings, schedule: DEFAULTS[agent].schedule, paused: false, ...over,
});
const all = (over: Partial<Record<string, ReturnType<typeof version>>> = {}) => [
  over.canvas ?? version("canvas", 1), over.email ?? version("email", 1), over.scholarships ?? version("scholarships", 1),
];
const sync = async (c: Ctx) => {
  const io = captureIo(c.env);
  const rc = await main(["sync"], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};
const posts = (c: Ctx, path: RegExp) => c.hub.requests.filter((r) => r.method === "POST" && path.test(r.path));

test("step 7: a new email schedule rewrites only the email timer and reloads once; a second sync with no change does nothing", async () => {
  const c = await setup();
  let current = all();
  servePcAgents(c.hub, () => current);
  assert.equal((await sync(c)).rc, 0);
  const before = c.calls().length;
  const canvasTimer = readFileSync(join(c.dir, "ops-pc-canvas.timer"), "utf8");

  current = all({ email: version("email", 2, { schedule: { days: ["mon", "wed"], times: ["07:15"] } }) });
  const r = await sync(c);
  assert.equal(r.rc, 0, r.err);
  assert.match(readFileSync(join(c.dir, "ops-pc-email.timer"), "utf8"), /^OnCalendar=Mon,Wed \*-\*-\* 07:15:00$/m);
  assert.equal(readFileSync(join(c.dir, "ops-pc-canvas.timer"), "utf8"), canvasTimer);
  const second = c.calls().slice(before);
  assert.equal(second.filter((x) => x === "--user daemon-reload").length, 1, second.join("\n"));
  assert.ok(second.includes("--user enable --now ops-pc-email.timer"), second.join("\n"));
  assert.ok(!second.some((x) => /ops-pc-(canvas|scholarships)\.timer/.test(x) && !/ show /.test(x)), second.join("\n"));
  assert.equal(readCache(c.env, "email", captureIo(c.env))!.version, 2);
  const status = posts(c, /^\/d\/v1\/pc-agents\/status$/).at(-1)!.body as { agents: { agent: string; applied_version: number; next_run_at: string | null; timer_state: string }[] };
  assert.deepEqual(status.agents.find((a) => a.agent === "email"), { agent: "email", applied_version: 2, next_run_at: "2025-12-21T12:00:00.000Z", timer_state: "active" });

  const n = c.calls().length;
  const statusPosts = posts(c, /status$/).length;
  assert.equal((await sync(c)).rc, 0);
  assert.deepEqual(c.calls().slice(n).filter((x) => !/ show /.test(x)), []);
  assert.equal(posts(c, /status$/).length, statusPosts, "status posted with no change inside 30 minutes");
});

test("step 7: agents the hub has no settings for are seeded from the defaults", async () => {
  const c = await setup();
  servePcAgents(c.hub, () => [version("email", 4)]);
  const r = await sync(c);
  assert.equal(r.rc, 0, r.err);
  const seeds = posts(c, /^\/d\/v1\/pc-agents\/seed$/).map((p) => p.body as { agent: string; settings: unknown; schedule: unknown; paused: boolean });
  assert.deepEqual(seeds.map((s) => s.agent).sort(), ["canvas", "scholarships"]);
  const sch = seeds.find((s) => s.agent === "scholarships")!;
  assert.deepEqual(sch, { agent: "scholarships", settings: defaultsFor("scholarships").settings, schedule: DEFAULTS.scholarships.schedule, paused: false });
});

test("step 7: a paused version disables its timer and keeps the unit file", async () => {
  const c = await setup();
  servePcAgents(c.hub, () => all({ canvas: version("canvas", 2, { paused: true }) }));
  assert.equal((await sync(c)).rc, 0);
  assert.ok(c.calls().includes("--user disable --now ops-pc-canvas.timer"), c.calls().join("\n"));
  assert.ok(!c.calls().includes("--user enable --now ops-pc-canvas.timer"));
  assert.ok(existsSync(join(c.dir, "ops-pc-canvas.timer")));
});

test("step 7: a claimed run request starts the service without waiting and posts the result", async () => {
  const c = await setup();
  let reqs: unknown[] = [{ id: "rq-1", agent: "scholarships", state: "claimed" }, { id: "rq-2", agent: "../../etc", state: "claimed" }];
  servePcAgents(c.hub, all, () => {
    const r = reqs;
    reqs = [];
    return r;
  });
  const r = await sync(c);
  assert.ok(c.calls().includes("--user start --no-block ops-pc-scholarships.service"), c.calls().join("\n"));
  assert.ok(!c.calls().some((x) => x.includes("etc")), "an unknown agent reached systemctl");
  const res = posts(c, /\/runs\/rq-1\/result$/);
  assert.equal(res.length, 1);
  assert.equal((res[0].body as { ok: boolean }).ok, true);
  assert.equal((posts(c, /\/runs\/rq-2\/result$/)[0]?.body as { ok?: boolean } | undefined)?.ok, false);
  assert.equal(r.rc, 0, r.err);
});

test("step 7: a run request while the service is running reports already running and starts nothing", async () => {
  const c = await setup();
  c.env.FAKE_SERVICE_STATE = "activating";
  let reqs: unknown[] = [{ id: "rq-3", agent: "email", state: "claimed" }];
  servePcAgents(c.hub, all, () => {
    const r = reqs;
    reqs = [];
    return r;
  });
  const r = await sync(c);
  assert.ok(!c.calls().some((x) => x.startsWith("--user start")), c.calls().join("\n"));
  assert.deepEqual(posts(c, /\/runs\/rq-3\/result$/).map((p) => p.body), [{ ok: false, note: "already running" }]);
  assert.equal(r.rc, 0, r.err);
});

const once = (reqs: unknown[]) => () => {
  const r = reqs;
  reqs = [];
  return r;
};

test("v3.75: sync asks for login requests; with no display it posts the manual step and starts nothing", async () => {
  const c = await setup();
  servePcAgents(c.hub, all, once([{ id: "lg-1", agent: "canvas", action: "login", label: "school2", state: "claimed" }]));
  const r = await sync(c);
  assert.ok(c.hub.requests.some((q) => q.method === "GET" && q.path === "/d/v1/pc-agents/sync?login=1"));
  assert.ok(!c.calls().some((x) => x.startsWith("systemd-run")), c.calls().join("\n"));
  assert.deepEqual(posts(c, /\/runs\/lg-1\/result$/).map((p) => p.body), [{ ok: false, note: "no display on this PC: run ops-pc canvas login school2 there by hand" }]);
  assert.equal(r.rc, 0, r.err);
});

test("v3.75: with a display, sync starts the sign-in as a transient unit with the display and posts nothing", async () => {
  const c = await setup();
  c.env.FAKE_SYSTEMD_ENV = "PATH=/usr/bin\\nDISPLAY=:0\\nXAUTHORITY=/run/user/1000/xauth\\n";
  servePcAgents(c.hub, all, once([{ id: "lg-2", agent: "canvas", action: "login", label: "school2", state: "claimed" }]));
  const r = await sync(c);
  const run = c.calls().find((x) => x.startsWith("systemd-run"));
  assert.ok(run, c.calls().join("\n"));
  assert.match(run, /^systemd-run --user --collect --unit ops-pc-canvas-login-school2 --setenv DISPLAY=:0 --setenv XAUTHORITY=\/run\/user\/1000\/xauth -- \S+\/bin\/ops-pc canvas login school2 --request lg-2$/);
  assert.ok(!c.calls().some((x) => x.includes("start --no-block")), "a login started a timer run");
  assert.deepEqual(posts(c, /\/runs\/lg-2\/result$/), []);
  assert.equal(r.rc, 0, r.err);
});

test("v3.75: a sign-in already open, a failed start and a bad label each post ok false", async () => {
  const c = await setup();
  c.env.FAKE_SYSTEMD_ENV = "WAYLAND_DISPLAY=wayland-0\\n";
  c.env.FAKE_SERVICE_STATE = "active";
  servePcAgents(c.hub, all, once([{ id: "lg-3", agent: "canvas", action: "login", label: "school", state: "claimed" }]));
  await sync(c);
  assert.deepEqual(posts(c, /\/runs\/lg-3\/result$/).map((p) => p.body), [{ ok: false, note: "a sign-in for school is already open" }]);
  assert.ok(!c.calls().some((x) => x.startsWith("systemd-run")));

  c.env.FAKE_SERVICE_STATE = "inactive";
  c.env.FAKE_SYSTEMD_RUN_RC = "1";
  servePcAgents(c.hub, all, once([{ id: "lg-4", agent: "canvas", action: "login", label: "school", state: "claimed" }, { id: "lg-5", agent: "canvas", action: "login", label: "../x y", state: "claimed" }]));
  await sync(c);
  assert.equal((posts(c, /\/runs\/lg-4\/result$/)[0].body as { ok: boolean }).ok, false);
  assert.equal((posts(c, /\/runs\/lg-5\/result$/)[0].body as { ok: boolean }).ok, false);
  assert.ok(!c.calls().some((x) => x.includes("x y")), "a bad label reached systemd-run");
});

test("step 7: a version with a secret is refused without echoing it and not applied", async () => {
  const c = await setup();
  servePcAgents(c.hub, () => all({ email: version("email", 3, { settings: { ...defaultsFor("email").settings, keywords: ["sk-abcdefghijklmnopqrstuvwxyz"] }, schedule: { days: ["fri"], times: ["09:00"] } }) }));
  const r = await sync(c);
  assert.match(r.err, /settings\.keywords\[0\]/);
  assert.ok(!`${r.out}\n${r.err}`.includes("sk-abc"));
  assert.ok(!existsSync(join(c.dir, "ops-pc-email.timer")) || !/Fri/.test(readFileSync(join(c.dir, "ops-pc-email.timer"), "utf8")));
  assert.equal(readCache(c.env, "email", captureIo(c.env)), null);
});

test("step 7: a hub that answers 404 (before v3.73) leaves the units alone and exits 0", async () => {
  const c = await setup();
  const r = await sync(c);
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(c.calls(), []);
  assert.ok(!existsSync(join(c.dir, "ops-pc-email.timer")));
  assert.equal(posts(c, /./).length, 0);
});

test("step 7: a cache that cannot be written leaves that agent unapplied, applies the others and exits 1", async () => {
  const c = await setup();
  servePcAgents(c.hub, () => all());
  mkdirSync(join(paths(c.env).configDir, "agent-settings.json.tmp"), { recursive: true });
  const r = await sync(c);
  assert.equal(r.rc, 1);
  assert.match(r.err, /settings cache not written/);
  assert.ok(!c.calls().some((x) => /enable --now ops-pc-(canvas|email|scholarships)\.timer/.test(x)), c.calls().join("\n"));
});

/** The sync answer carries `lane` (hub v3.91); a function is asked at each sync. */
function answerLane(hub: FakeHub, lane: unknown) {
  const prev = hub.route;
  hub.route = (method, path, body) => {
    const r = prev(method, path, body);
    return r && method === "GET" && path.startsWith("/d/v1/pc-agents/sync") ? [r[0], { ...(r[1] as object), lane: typeof lane === "function" ? lane() : lane }] : r;
  };
}
const laneOf = (c: Ctx) => JSON.parse(readFileSync(join(paths(c.env).configDir, "config.json"), "utf8")).lane;
const PERSONAL_UNITS = ["ops-pc-canvas.service", "ops-pc-canvas.timer", "ops-pc-email.service", "ops-pc-email.timer"];

test("v3.91: the hub says lane hub: config follows, Canvas and email units go, nothing of theirs is seeded, applied, reported or started", async () => {
  const c = await setup();
  mkdirSync(c.dir, { recursive: true });
  for (const n of PERSONAL_UNITS) writeFileSync(join(c.dir, n), "old");
  servePcAgents(c.hub, () => [version("canvas", 2), version("email", 2)], once([
    { id: "rq-c", agent: "canvas", state: "claimed" },
    { id: "rq-e", agent: "email", state: "claimed" },
    { id: "lg-c", agent: "canvas", action: "login", label: "school", state: "claimed" },
    { id: "rq-s", agent: "scholarships", state: "claimed" },
  ]));
  answerLane(c.hub, "hub");
  c.env.FAKE_SYSTEMD_ENV = "DISPLAY=:0\\n";
  const r = await sync(c);
  assert.equal(r.rc, 0, r.out + r.err);
  assert.equal(laneOf(c), "hub");
  for (const n of PERSONAL_UNITS) assert.ok(!existsSync(join(c.dir, n)), `${n} left behind`);
  assert.ok(c.calls().includes("--user disable --now ops-pc-canvas.timer ops-pc-email.timer"), c.calls().join("\n"));
  assert.deepEqual(posts(c, /\/seed$/).map((p) => (p.body as { agent: string }).agent), ["scholarships"]);
  assert.equal(readCache(c.env, "canvas", captureIo(c.env)), null);
  assert.equal(readCache(c.env, "email", captureIo(c.env)), null);
  assert.doesNotMatch(r.out, /(canvas|email) v2 applied/);
  const status = posts(c, /\/status$/).at(-1)!.body as { agents: { agent: string }[] };
  assert.deepEqual(status.agents.map((a) => a.agent), ["scholarships"]);
  assert.ok(!c.calls().some((x) => /start --no-block ops-pc-(canvas|email)|enable --now ops-pc-(canvas|email)/.test(x)), c.calls().join("\n"));
  assert.ok(!c.calls().some((x) => x.startsWith("systemd-run")), c.calls().join("\n"));
  assert.ok(c.calls().includes("--user start --no-block ops-pc-scholarships.service"), c.calls().join("\n"));
  for (const id of ["rq-c", "rq-e", "lg-c"]) assert.match(r.out, new RegExp(`^sync: .*${id}.*not started.*lane hub`, "m"));
  for (const id of ["rq-c", "rq-e", "lg-c"]) assert.equal((posts(c, new RegExp(`/runs/${id}/result$`))[0]?.body as { ok?: boolean } | undefined)?.ok, false, id);
});

test("v3.91: a sync answer without a valid lane leaves config.json as it is", async () => {
  const c = await setup();
  servePcAgents(c.hub, all);
  const before = readFileSync(join(paths(c.env).configDir, "config.json"), "utf8");
  assert.equal((await sync(c)).rc, 0);
  assert.equal(readFileSync(join(paths(c.env).configDir, "config.json"), "utf8"), before);
  answerLane(c.hub, "Hub");
  assert.equal((await sync(c)).rc, 0);
  assert.equal(readFileSync(join(paths(c.env).configDir, "config.json"), "utf8"), before);
  assert.ok(existsSync(join(c.dir, "ops-pc-canvas.timer")), "a personal device lost its Canvas timer");
});

type Leave = (c: Ctx, lane: string, hubLane: (l: string) => void) => Promise<void>;
const installOutside: Leave = async (c, lane) => {
  writeLane(c, lane);
  assert.equal(await main(["timers", "install"], captureIo(c.env)), 0);
};
const leavePersonal: Record<string, Leave> = {
  "sync removed the units": async (c, lane, hubLane) => {
    hubLane(lane);
    assert.equal((await sync(c)).rc, 0);
  },
  "timers install removed the units, then sync ran": async (c, lane, hubLane) => {
    await installOutside(c, lane, hubLane);
    hubLane(lane);
    assert.equal((await sync(c)).rc, 0);
  },
  "timers install removed the units, no sync in between": installOutside,
  "timers install removed the units, then config.json went back to personal": async (c, lane, hubLane) => {
    await installOutside(c, lane, hubLane);
    writeLane(c, "personal");
  },
  "setup removed the units": async (c, lane, hubLane) => {
    hubLane(lane);
    const io = captureIo(c.env);
    await main(["setup", "--user-only", "--lane", lane], io);
    assert.match(io.lines.join("\n"), /\[timers\] removed ops-pc-canvas\.service/);
  },
};
function writeLane(c: Ctx, lane: string) {
  const f = join(paths(c.env).configDir, "config.json");
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), lane }));
}

for (const lane of ["hub", "work"]) for (const [how, leave] of Object.entries(leavePersonal)) {
  test(`v3.91: ${lane} back to personal after ${how}: the Canvas and email timers and services come back`, async () => {
    const c = await setup();
    servePcAgents(c.hub, all);
    let answered = "personal";
    const hubLane = (l: string) => { answered = l; };
    answerLane(c.hub, () => answered);
    assert.equal((await sync(c)).rc, 0);
    for (const n of PERSONAL_UNITS) assert.ok(existsSync(join(c.dir, n)), `${n} not written`);
    await leave(c, lane, hubLane);
    for (const n of PERSONAL_UNITS) assert.ok(!existsSync(join(c.dir, n)), `${n} left behind`);
    hubLane("personal");
    const before = c.calls().length;
    const r = await sync(c);
    assert.equal(r.rc, 0, r.err);
    assert.equal(laneOf(c), "personal");
    for (const n of PERSONAL_UNITS) assert.ok(existsSync(join(c.dir, n)), `${n} not written again`);
    assert.match(readFileSync(join(c.dir, "ops-pc-canvas.service"), "utf8"), /^ExecStart=.* canvas run$/m);
    const calls = c.calls().slice(before);
    for (const a of ["canvas", "email"]) assert.ok(calls.indexOf("--user daemon-reload") < calls.indexOf(`--user enable --now ops-pc-${a}.timer`) && calls.includes("--user daemon-reload"), calls.join("\n"));
  });
}

test("sync leaves an existing service unit as it is", async () => {
  const c = await setup();
  servePcAgents(c.hub, all);
  mkdirSync(c.dir, { recursive: true });
  writeFileSync(join(c.dir, "ops-pc-canvas.service"), "installed");
  assert.equal((await sync(c)).rc, 0);
  assert.equal(readFileSync(join(c.dir, "ops-pc-canvas.service"), "utf8"), "installed");
});

test("v3.91: a disable or enable that fails is tried again by the next sync", async () => {
  const c = await setup();
  servePcAgents(c.hub, all);
  let lane = "personal";
  answerLane(c.hub, () => lane);
  assert.equal((await sync(c)).rc, 0);

  lane = "hub";
  c.env.FAKE_SYSTEMCTL_FAIL = "disable";
  assert.equal((await sync(c)).rc, 1);
  for (const n of PERSONAL_UNITS) assert.ok(existsSync(join(c.dir, n)), `${n} deleted while its timer may still run`);
  delete c.env.FAKE_SYSTEMCTL_FAIL;
  assert.equal((await sync(c)).rc, 0);
  for (const n of PERSONAL_UNITS) assert.ok(!existsSync(join(c.dir, n)), `${n} left behind`);

  lane = "personal";
  c.env.FAKE_SYSTEMCTL_FAIL = "enable";
  assert.equal((await sync(c)).rc, 1);
  delete c.env.FAKE_SYSTEMCTL_FAIL;
  const r = await sync(c);
  assert.equal(r.rc, 0, r.err);
  for (const a of ["canvas", "email"]) assert.match(r.out, new RegExp(`${a} v1 applied`));
});
