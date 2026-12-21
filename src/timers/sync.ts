// `ops-pc sync` (contract v3.73), every minute from ops-pc-sync.timer: seeds the hub with the defaults for feeds it has
// no settings for, applies a changed version (validated again, cached, that feed's timer re-rendered, enabled or
// disabled), starts the run requests the hub hands over (v3.75: also Canvas sign-ins), and reports each timer's state. A hub before v3.73 answers
// 404: nothing changes and the timers keep today's schedule.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Io } from "../common/io.ts";
import { paths } from "../common/paths.ts";
import { openStore, type Store } from "../common/store.ts";
import { signedFetch } from "../common/report.ts";
import { AGENTS, defaultsFor, laneAgents, PERSONAL_AGENTS, validateAgent, writeCache, type AgentName } from "../common/agent-settings.ts";
import { deviceLane, isLane, readConfig, writeConfig } from "../common/device.ts";
import { validLabel } from "../email/mailboxes.ts";
import { BIN, removePersonalUnits, serviceUnit, systemctl, timerUnit, unitDir, type Unit } from "./timers.ts";

const STATE = "sync";
const TIMEOUT_MS = 10_000;
const STATUS_EVERY_MS = 30 * 60_000;

const isAgent = (a: unknown): a is AgentName => (AGENTS as readonly unknown[]).includes(a);

async function hub(io: Io, method: string, path: string, body: object | null): Promise<Response | null> {
  return signedFetch(io.env, method, path, body, io.fetch, TIMEOUT_MS);
}

async function postJson(io: Io, path: string, body: object): Promise<boolean> {
  try {
    const r = await hub(io, "POST", path, body);
    await r?.body?.cancel();
    if (r && !r.ok) io.err(`sync: POST ${path.split("/").slice(0, 5).join("/")} answered ${r.status}`);
    return !!r?.ok;
  } catch (e) {
    io.err(`sync: POST ${path.split("/").slice(0, 5).join("/")} failed (${(e as Error).name})`);
    return false;
  }
}

/** The timer's next run and state from `systemctl --user show`; null and "unknown" when it does not say. */
function timerStatus(io: Io, agent: AgentName): { next_run_at: string | null; timer_state: string } {
  const out = systemctl(io.env, ["show", "--timestamp=unix", "-p", "NextElapseUSecRealtime", "-p", "ActiveState", `ops-pc-${agent}.timer`]).out;
  const next = /^NextElapseUSecRealtime=@(\d+)$/m.exec(out);
  const state = /^ActiveState=([a-z-]{1,32})$/m.exec(out);
  return { next_run_at: next ? new Date(Number(next[1]) * 1000).toISOString() : null, timer_state: state ? state[1] : "unknown" };
}

/** Setup and timers install remove units without the sync's state, so an applied version counts only while both are there. */
const hasUnits = (io: Io, agent: AgentName) => ["service", "timer"].every((t) => existsSync(join(unitDir(io.env), `ops-pc-${agent}.${t}`)));

/** Writes the feed's timer unit when its text changed, and its service unit when there is none. True when it wrote. */
function writeUnits(io: Io, agent: AgentName, schedule: Parameters<typeof timerUnit>[2]): boolean {
  const file = (u: Unit) => join(unitDir(io.env), u.name);
  const timer = timerUnit(io.env, agent, schedule);
  const service = serviceUnit(io.env, agent);
  const todo: Unit[] = [];
  if (!existsSync(file(service))) todo.push(service);
  if (!existsSync(file(timer)) || readFileSync(file(timer), "utf8") !== timer.text) todo.push(timer);
  if (todo.length) mkdirSync(unitDir(io.env), { recursive: true });
  for (const u of todo) writeFileSync(file(u), u.text);
  return todo.length > 0;
}

export async function syncCommand(io: Io): Promise<number> {
  let r: Response | null;
  try {
    r = await hub(io, "GET", "/d/v1/pc-agents/sync?login=1", null);
  } catch (e) {
    io.err(`sync: hub unreachable (${(e as Error).name})`);
    return 1;
  }
  if (!r) {
    io.out("sync: this PC has no hub device yet (ops-pc device init); nothing to sync");
    return 0;
  }
  if (r.status === 404) {
    await r.body?.cancel();
    return 0;
  }
  if (!r.ok) {
    await r.body?.cancel();
    io.err(`sync: hub answered ${r.status}`);
    return 1;
  }
  const body = (await r.json()) as { lane?: unknown; agents?: unknown; run_requests?: unknown };
  // v3.91: the hub's registered lane is the source of truth; an older hub sends none.
  const cfg = readConfig(io.env);
  if (isLane(body.lane) && body.lane !== cfg.lane) {
    writeConfig(io.env, { ...cfg, lane: body.lane });
    io.out(`sync: lane ${body.lane} (the hub's registered lane for this device)`);
  }
  const lane = deviceLane(io.env);
  const agents = laneAgents(lane);
  const rows = (Array.isArray(body.agents) ? body.agents : []) as Record<string, unknown>[];
  const requests = (Array.isArray(body.run_requests) ? body.run_requests : []) as Record<string, unknown>[];
  const store = openStore(paths(io.env).dbFile);
  try {
    const gone = removePersonalUnits(io.env);
    if (gone.found.length) io.out(`sync: ${gone.ok ? "removed" : "could not fully remove"} the Canvas and email units (lane ${lane})`);
    for (const a of PERSONAL_AGENTS) if (lane !== "personal" || !hasUnits(io, a)) store.setState(STATE, `applied:${a}`, null);
    let failed = !gone.ok;
    for (const agent of agents) {
      if (rows.some((x) => x?.agent === agent)) continue;
      const d = defaultsFor(agent);
      const seeded = await hub(io, "POST", "/d/v1/pc-agents/seed", { agent, settings: d.settings, schedule: d.schedule, paused: d.paused }).catch(() => null);
      if (seeded?.ok) rows.push(((await seeded.json()) as Record<string, unknown>));
      else {
        await seeded?.body?.cancel();
        // 409 already_seeded: another sync won the race; the next minute reads it.
        if (seeded?.status !== 409) {
          io.err(`sync: seeding ${agent} failed${seeded ? ` (${seeded.status})` : ""}`);
          failed = true;
        }
      }
    }
    const changed = applyVersions(io, store, rows.filter((x) => agents.includes(x?.agent as AgentName)));
    failed ||= changed.failed;
    for (const q of requests) {
      if (isAgent(q?.agent) && !agents.includes(q.agent) && typeof q.id === "string") {
        const note = `${q.agent} runs only on personal-lane devices; this user is lane ${lane}`;
        io.out(`sync: ${q.action === "login" ? "login" : "run"} ${q.agent} ${q.id.slice(0, 64)} not started: ${note}`);
        failed = !(await postJson(io, `/d/v1/pc-agents/runs/${encodeURIComponent(q.id)}/result`, { ok: false, note })) || failed;
        continue;
      }
      failed = !(await (q?.action === "login" ? startLogin(io, q) : startRun(io, q))) || failed;
    }
    failed = !(await reportStatus(io, store, agents, changed.agents.length > 0)) || failed;
    return failed ? 1 : 0;
  } finally {
    store.close();
  }
}

/** Applies each version that differs from the applied one. The timers change only after every unit is written. */
function applyVersions(io: Io, store: Store, rows: Record<string, unknown>[]): { agents: AgentName[]; failed: boolean } {
  const todo: { agent: AgentName; version: number; paused: boolean }[] = [];
  let wrote = false;
  let cacheFailed = false;
  for (const row of rows) {
    const agent = row?.agent;
    if (!isAgent(agent) || store.getState(STATE, `applied:${agent}`) === String(row.version)) continue;
    let v;
    try {
      v = validateAgent(agent, row);
    } catch (e) {
      io.err(`sync: ${agent} settings v${String(row.version).slice(0, 10)} refused: ${(e as Error).message}`);
      continue;
    }
    try {
      writeCache(io.env, agent, v);
    } catch (e) {
      io.err(`sync: ${agent} settings cache not written (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}); v${v.version} not applied`);
      cacheFailed = true;
      continue;
    }
    wrote = writeUnits(io, agent, v.schedule) || wrote;
    todo.push({ agent, version: v.version!, paused: v.paused });
  }
  if (wrote && !systemctl(io.env, ["daemon-reload"]).ok) {
    io.err("sync: systemctl --user daemon-reload failed");
    return { agents: [], failed: true };
  }
  let failed = cacheFailed;
  const agents: AgentName[] = [];
  for (const t of todo) {
    const name = `ops-pc-${t.agent}.timer`;
    if (!systemctl(io.env, [t.paused ? "disable" : "enable", "--now", name]).ok) {
      io.err(`sync: could not ${t.paused ? "disable" : "enable"} ${name}`);
      failed = true;
      continue;
    }
    store.setState(STATE, `applied:${t.agent}`, String(t.version));
    io.out(`sync: ${t.agent} v${t.version} applied${t.paused ? " (paused)" : ""}`);
    agents.push(t.agent);
  }
  return { agents, failed };
}

/** Starts a claimed run request without waiting for the run (not while the service runs), and tells the hub. */
async function startRun(io: Io, q: Record<string, unknown>): Promise<boolean> {
  const id = typeof q?.id === "string" ? q.id : "";
  if (!id) return false;
  const path = `/d/v1/pc-agents/runs/${encodeURIComponent(id)}/result`;
  if (!isAgent(q.agent)) return postJson(io, path, { ok: false, note: "unknown agent" });
  const state = systemctl(io.env, ["show", "-p", "ActiveState", "--value", `ops-pc-${q.agent}.service`]).out;
  if (state === "active" || state === "activating") {
    io.out(`sync: run now ${q.agent}: already running`);
    return postJson(io, path, { ok: false, note: "already running" });
  }
  const r = systemctl(io.env, ["start", "--no-block", `ops-pc-${q.agent}.service`]);
  io.out(`sync: run now ${q.agent}: ${r.ok ? "started" : "start failed"}`);
  const posted = await postJson(io, path, { ok: r.ok, note: r.ok ? "started" : "systemctl start failed" });
  return r.ok && posted;
}

/** Opens the headed Canvas sign-in window for a claimed login request in a transient unit; the login posts its own
 * outcome. Posts ok false itself only when it cannot start one. */
async function startLogin(io: Io, q: Record<string, unknown>): Promise<boolean> {
  const id = typeof q?.id === "string" ? q.id : "";
  if (!id) return false;
  const path = `/d/v1/pc-agents/runs/${encodeURIComponent(id)}/result`;
  if (typeof q.label !== "string" || !validLabel(q.label)) return postJson(io, path, { ok: false, note: "bad Canvas account label" });
  const label = q.label;
  const display = systemctl(io.env, ["show-environment"]).out.split("\n").filter((l) => /^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY)=./.test(l));
  if (!display.some((l) => !l.startsWith("XAUTHORITY="))) {
    io.out(`sync: canvas login ${label}: no display in the user session`);
    return postJson(io, path, { ok: false, note: `no display on this PC: run ops-pc canvas login ${label} there by hand` });
  }
  const unit = `ops-pc-canvas-login-${label}`;
  const state = systemctl(io.env, ["show", "-p", "ActiveState", "--value", `${unit}.service`]).out;
  if (state === "active" || state === "activating") return postJson(io, path, { ok: false, note: `a sign-in for ${label} is already open` });
  const r = spawnSync("systemd-run", ["--user", "--collect", "--unit", unit, ...display.flatMap((l) => ["--setenv", l]), "--", BIN, "canvas", "login", label, "--request", id],
    { env: io.env as NodeJS.ProcessEnv, encoding: "utf8" });
  const ok = !r.error && r.status === 0;
  io.out(`sync: canvas login ${label}: ${ok ? "window started" : "start failed"}`);
  return ok || postJson(io, path, { ok: false, note: "systemd-run could not start the sign-in" });
}

/** Reports each timer when something was applied, or every 30 minutes. */
async function reportStatus(io: Io, store: Store, agents: AgentName[], changed: boolean): Promise<boolean> {
  const last = Number(store.getState(STATE, "status_at") ?? 0);
  if (!changed && Date.now() - last < STATUS_EVERY_MS) return true;
  const report = agents.map((agent) => {
    const applied = Number(store.getState(STATE, `applied:${agent}`));
    return { agent, applied_version: applied > 0 ? applied : null, ...timerStatus(io, agent) };
  });
  const ok = await postJson(io, "/d/v1/pc-agents/status", { agents: report });
  if (ok) store.setState(STATE, "status_at", String(Date.now()));
  return ok;
}
