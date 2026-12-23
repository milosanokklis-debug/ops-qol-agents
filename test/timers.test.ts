import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { main } from "../src/cli.ts";
import { testEnv, captureIo } from "./helpers/env.ts";
import { onCalendar, timerUnits } from "../src/timers/timers.ts";
import { defaultsFor, writeCache } from "../src/common/agent-settings.ts";

const REPO = resolve(import.meta.dirname, "..");
const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["timers", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};

/** Splits `--print` output into units by its `# <file>` header lines. */
function units(out: string): Map<string, string> {
  const m = new Map<string, string>();
  let name = "";
  for (const line of out.split("\n")) {
    const h = /^# (ops-pc-[\w.-]+\.(?:service|timer))$/.exec(line);
    if (h) {
      name = h[1];
      m.set(name, "");
    } else if (name) m.set(name, m.get(name) + line + "\n");
  }
  return m;
}

test("AC-3.1 timers install --print shows the owner's schedule, oneshot services and no tunnel dependency", async () => {
  const t = testEnv();
  const r = await run(t.env, "install", "--print");
  assert.equal(r.rc, 0, r.err);
  const u = units(r.out);
  for (const n of ["canvas", "email", "scholarships"]) {
    assert.ok(u.has(`ops-pc-${n}.service`), `ops-pc-${n}.service missing`);
    assert.ok(u.has(`ops-pc-${n}.timer`), `ops-pc-${n}.timer missing`);
    const svc = u.get(`ops-pc-${n}.service`)!;
    assert.match(svc, /Type=oneshot/);
    assert.ok(svc.includes(`ExecStart=${join(REPO, "bin", "ops-pc")} ${n} run`), svc);
    assert.match(u.get(`ops-pc-${n}.timer`)!, /Persistent=true/);
    assert.match(u.get(`ops-pc-${n}.timer`)!, /WantedBy=timers.target/);
  }
  assert.match(u.get("ops-pc-canvas.timer")!, /^OnCalendar=\*-\*-\* 05:30:00$/m);
  const email = u.get("ops-pc-email.timer")!.match(/^OnCalendar=.*$/gm) ?? [];
  assert.deepEqual(email, ["OnCalendar=*-*-* 06:00:00", "OnCalendar=*-*-* 12:00:00"]);
  assert.match(u.get("ops-pc-scholarships.timer")!, /^OnCalendar=Mon \*-\*-\* 07:00:00$/m);
  assert.doesNotMatch(r.out, /cloudflared/i);
  assert.ok(!existsSync(join(t.env.HOME!, ".config", "systemd")), "--print wrote units");
});

test("AC-3.1 OPS_PC_TZ pins the timer zone", async () => {
  const t = testEnv();
  const u = units((await run({ ...t.env, OPS_PC_TZ: "America/New_York" }, "install", "--print")).out);
  assert.match(u.get("ops-pc-canvas.timer")!, /^OnCalendar=\*-\*-\* 05:30:00 America\/New_York$/m);
});

test("AC-3.2 timers install writes the units and enables each timer with systemctl --user", async () => {
  const t = testEnv();
  const bin = join(t.root, "sysbin");
  mkdirSync(bin);
  const log = join(t.root, "systemctl.log");
  writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> ${log}\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
  const env = { ...t.env, PATH: `${bin}:${t.env.PATH}` };
  const r = await run(env, "install");
  assert.equal(r.rc, 0, r.err);
  const dir = join(t.env.HOME!, ".config", "systemd", "user");
  for (const n of ["canvas", "email", "scholarships"]) {
    assert.ok(existsSync(join(dir, `ops-pc-${n}.service`)));
    assert.ok(existsSync(join(dir, `ops-pc-${n}.timer`)));
  }
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(calls[0], "--user daemon-reload");
  assert.deepEqual(calls.slice(1).sort(), [
    "--user enable --now ops-pc-canvas.timer",
    "--user enable --now ops-pc-email.timer",
    "--user enable --now ops-pc-scholarships.timer",
    "--user enable --now ops-pc-sync.timer",
  ]);
  assert.match(r.out, /enable-linger/);
});

// Step 6: timers render from the agent settings (contract v3.73).
const fakeSystemctl = (root: string) => {
  const bin = join(root, "sysbin");
  mkdirSync(bin, { recursive: true });
  const log = join(root, "systemctl.log");
  writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env bash\necho "$*" >> ${log}\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
  return { bin, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
};

test("step 6: today's defaults render today's units byte for byte", () => {
  const t = testEnv();
  const today = (feed: string, cal: string[]) => [
    "[Unit]", `Description=ops-pc ${feed} feed schedule`, "", "[Timer]", ...cal.map((c) => `OnCalendar=${c}`), "Persistent=true", "", "[Install]", "WantedBy=timers.target", "",
  ].join("\n");
  const u = new Map(timerUnits(t.env).map((x) => [x.name, x.text]));
  assert.equal(u.get("ops-pc-canvas.timer"), today("canvas", ["*-*-* 05:30:00"]));
  assert.equal(u.get("ops-pc-email.timer"), today("email", ["*-*-* 06:00:00", "*-*-* 12:00:00"]));
  assert.equal(u.get("ops-pc-scholarships.timer"), today("scholarships", ["Mon *-*-* 07:00:00"]));
});

test("step 6: a schedule renders OnCalendar from its days and times; a bad one is refused", () => {
  assert.deepEqual(onCalendar({ days: ["mon", "wed"], times: ["07:15"] }), ["Mon,Wed *-*-* 07:15:00"]);
  assert.deepEqual(onCalendar({ days: [], times: ["06:00", "18:30"] }), ["*-*-* 06:00:00", "*-*-* 18:30:00"]);
  assert.throws(() => onCalendar({ days: [], times: ["06:00\nExecStart=x"] }), /schedule\.times\[0\]/);
  assert.throws(() => onCalendar({ days: ["mon\n"], times: ["06:00"] }), /schedule\.days\[0\]/);
});

test("step 6: install uses the cached schedule; a paused agent's timer is disabled, not deleted", async () => {
  const t = testEnv();
  const sys = fakeSystemctl(t.root);
  const env = { ...t.env, PATH: `${sys.bin}:${t.env.PATH}` };
  writeCache(env, "email", { ...defaultsFor("email"), version: 2, schedule: { days: ["mon", "wed"], times: ["07:15"] } });
  writeCache(env, "scholarships", { ...defaultsFor("scholarships"), version: 3, paused: true });
  const r = await run(env, "install");
  assert.equal(r.rc, 0, r.err);
  const dir = join(t.env.HOME!, ".config", "systemd", "user");
  assert.match(readFileSync(join(dir, "ops-pc-email.timer"), "utf8"), /^OnCalendar=Mon,Wed \*-\*-\* 07:15:00$/m);
  assert.ok(existsSync(join(dir, "ops-pc-scholarships.timer")), "the paused timer was deleted");
  assert.ok(sys.calls().includes("--user disable --now ops-pc-scholarships.timer"), sys.calls().join("\n"));
  assert.ok(!sys.calls().includes("--user enable --now ops-pc-scholarships.timer"));
  assert.ok(sys.calls().includes("--user enable --now ops-pc-email.timer"));
});

test("step 7: install adds the minute sync timer, with no catch-up after boot", async () => {
  const t = testEnv();
  const u = units((await run(t.env, "install", "--print")).out);
  assert.ok(u.get("ops-pc-sync.service")!.includes(`ExecStart=${join(REPO, "bin", "ops-pc")} sync`), u.get("ops-pc-sync.service"));
  assert.match(u.get("ops-pc-sync.service")!, /Type=oneshot/);
  const timer = u.get("ops-pc-sync.timer")!;
  assert.deepEqual(timer.match(/^OnCalendar=.*$/gm), ["OnCalendar=*-*-* *:*:00"]);
  assert.doesNotMatch(timer, /Persistent/);
  assert.match(timer, /WantedBy=timers.target/);
});

const setLane = (env: Record<string, string | undefined>, lane: string) => {
  mkdirSync(join(env.OPS_PC_HOME!, "config"), { recursive: true });
  writeFileSync(join(env.OPS_PC_HOME!, "config", "config.json"), JSON.stringify({ lane }));
};
const PERSONAL_UNITS = ["ops-pc-canvas.service", "ops-pc-canvas.timer", "ops-pc-email.service", "ops-pc-email.timer"];

for (const lane of ["hub", "work"]) {
  test(`lane ${lane}: timers install writes only scholarships and sync, removes old Canvas and email units`, async () => {
    const t = testEnv();
    const sys = fakeSystemctl(t.root);
    const env = { ...t.env, PATH: `${sys.bin}:${t.env.PATH}` };
    setLane(env, lane);
    const dir = join(t.env.HOME!, ".config", "systemd", "user");
    mkdirSync(dir, { recursive: true });
    for (const n of PERSONAL_UNITS) writeFileSync(join(dir, n), "old");
    writeFileSync(join(dir, "ops-pc-concierge.service"), "keep");
    const r = await run(env, "install");
    assert.equal(r.rc, 0, r.err);
    for (const n of PERSONAL_UNITS) assert.ok(!existsSync(join(dir, n)), `${n} left behind`);
    assert.equal(readFileSync(join(dir, "ops-pc-concierge.service"), "utf8"), "keep");
    for (const n of ["ops-pc-scholarships.service", "ops-pc-scholarships.timer", "ops-pc-sync.service", "ops-pc-sync.timer"]) assert.ok(existsSync(join(dir, n)), n);
    const calls = sys.calls();
    assert.ok(calls.includes("--user disable --now ops-pc-canvas.timer ops-pc-email.timer"), calls.join("\n"));
    assert.ok(calls.includes("--user enable --now ops-pc-scholarships.timer"), calls.join("\n"));
    assert.ok(!calls.some((c) => /enable --now ops-pc-(canvas|email)/.test(c)), calls.join("\n"));
    const printed = units((await run(env, "install", "--print")).out);
    assert.deepEqual([...printed.keys()].filter((n) => /canvas|email/.test(n)), []);
    assert.ok(printed.has("ops-pc-scholarships.timer"));
  });
}

test("lane personal: timers install keeps writing and enabling Canvas and email", async () => {
  const t = testEnv();
  const sys = fakeSystemctl(t.root);
  const env = { ...t.env, PATH: `${sys.bin}:${t.env.PATH}` };
  setLane(env, "personal");
  assert.equal((await run(env, "install")).rc, 0);
  const dir = join(t.env.HOME!, ".config", "systemd", "user");
  for (const n of PERSONAL_UNITS) assert.ok(existsSync(join(dir, n)), n);
  assert.ok(!sys.calls().some((c) => c.startsWith("--user disable")), sys.calls().join("\n"));
});

for (const [why, out, rc] of [["the unit is already gone", "Failed to disable unit: Unit file ops-pc-canvas.timer does not exist.", 0], ["systemd is unreachable", "Failed to connect to bus: No such file or directory", 1]] as const) {
  test(`lane hub: a failed disable because ${why} gives exit ${rc}`, async () => {
    const t = testEnv();
    const bin = join(t.root, "sysbin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env bash\nif [ "$2" = disable ]; then echo "${out}" >&2; exit 1; fi\n`);
    chmodSync(join(bin, "systemctl"), 0o755);
    const env = { ...t.env, PATH: `${bin}:${t.env.PATH}` };
    setLane(env, "hub");
    const dir = join(t.env.HOME!, ".config", "systemd", "user");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ops-pc-canvas.timer"), "old");
    const r = await run(env, "install");
    assert.equal(r.rc, rc, r.out + r.err);
    assert.equal(existsSync(join(dir, "ops-pc-canvas.timer")), rc === 1, "kept only while the disable must be tried again");
  });
}

test("the Canvas service has a start timeout as a backstop; the other feeds have none", async () => {
  const t = testEnv();
  setLane(t.env, "personal");
  const u = units((await run(t.env, "install", "--print")).out);
  assert.match(u.get("ops-pc-canvas.service")!, /^\[Service\]\n(?:[^[\n].*\n)*TimeoutStartSec=1h$/m);
  for (const n of ["email", "scholarships"]) assert.doesNotMatch(u.get(`ops-pc-${n}.service`)!, /TimeoutStartSec/);
});
