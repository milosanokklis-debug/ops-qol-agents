// `ops-pc timers install [--print] | status`: systemd user timers so the feeds run unattended.
// Each feed's schedule and pause flag come from its agent settings (the cache the runs and `ops-pc sync` write, else
// the defaults: Canvas 05:30, email 06:00 and 12:00, scholarship scout Mondays 07:00, local time).
// The feeds talk to the hub directly; nothing here depends on the Cloudflare tunnel.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Io } from "../common/io.ts";
import type { Env } from "../common/paths.ts";
import { deviceLane, type Lane } from "../common/device.ts";
import { AGENTS, defaultsFor, laneAgents, PERSONAL_AGENTS, readCache, validateSchedule, type AgentName, type AgentVersion, type Schedule } from "../common/agent-settings.ts";

export const REPO = resolve(import.meta.dirname, "..", "..");
export const BIN = join(REPO, "bin", "ops-pc");
export const SYNC_TIMER = "ops-pc-sync.timer";

/** The OnCalendar values for a schedule (systemd calendar syntax), rendered only from validated parts. */
export function onCalendar(s: Schedule): string[] {
  const { days, times } = validateSchedule(s);
  const dow = days.map((d) => d[0].toUpperCase() + d.slice(1)).join(",");
  return times.map((t) => `${dow ? `${dow} ` : ""}*-*-* ${t}:00`);
}

export interface Unit {
  name: string;
  text: string;
}

export function unitDir(env: Env): string {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || ".", ".config"), "systemd", "user");
}

/** systemd reads % as a specifier: write it as %%. */
export const lit = (s: string) => s.replace(/%/g, "%%");

/** The [Service] lines every ops-pc unit shares: the checkout, the user's PATH at install time, and ExecStart. */
export function serviceLines(env: Env, command: string): string[] {
  return [
    `WorkingDirectory=${lit(REPO)}`,
    // The user's PATH at install time, so node, claude and secret-tool are found.
    ...(env.PATH ? [`Environment="PATH=${lit(env.PATH)}"`] : []),
    `ExecStart=${/\s/.test(BIN) ? `"${lit(BIN)}"` : lit(BIN)} ${command}`,
  ];
}

/** A feed's timer unit; local time unless OPS_PC_TZ is set. */
export function timerUnit(env: Env, feed: AgentName, s: Schedule): Unit {
  const tz = env.OPS_PC_TZ ? ` ${env.OPS_PC_TZ}` : "";
  return {
    name: `ops-pc-${feed}.timer`,
    text: [
      "[Unit]",
      `Description=ops-pc ${feed} feed schedule`,
      "",
      "[Timer]",
      ...onCalendar(s).map((t) => `OnCalendar=${t}${tz}`),
      // A run missed while the PC was off happens at the next boot.
      "Persistent=true",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n"),
  };
}

/** Each feed's applied settings: the cache, else the defaults. */
export function appliedSettings(io: Io): Record<AgentName, AgentVersion> {
  return Object.fromEntries(AGENTS.map((a) => [a, readCache(io.env, a, io) ?? defaultsFor(a)])) as Record<AgentName, AgentVersion>;
}

export function timerUnits(env: Env, applied?: Record<AgentName, AgentVersion>, lane: Lane = deviceLane(env)): Unit[] {
  return laneAgents(lane).map((a) => timerUnit(env, a, (applied?.[a] ?? defaultsFor(a)).schedule));
}

/** A feed's service unit: one run. */
export function serviceUnit(env: Env, feed: AgentName): Unit {
  // A oneshot has no start timeout by default: https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#TimeoutStartSec=
  const limit = feed === "canvas" ? ["TimeoutStartSec=1h"] : [];
  return {
    name: `ops-pc-${feed}.service`,
    text: ["[Unit]", `Description=ops-pc ${feed} feed (one run)`, "", "[Service]", "Type=oneshot", ...limit, ...serviceLines(env, `${feed} run`), ""].join("\n"),
  };
}

export function units(env: Env, applied?: Record<AgentName, AgentVersion>, lane: Lane = deviceLane(env)): Unit[] {
  return [...laneAgents(lane).map((a) => serviceUnit(env, a)), ...timerUnits(env, applied, lane), ...syncUnits(env)];
}

/** `ops-pc sync` every minute; a minute missed while the PC was off is not caught up. */
function syncUnits(env: Env): Unit[] {
  return [
    {
      name: SYNC_TIMER.replace(".timer", ".service"),
      text: ["[Unit]", "Description=ops-pc settings, schedules and run-now from the hub", "", "[Service]", "Type=oneshot", ...serviceLines(env, "sync"), ""].join("\n"),
    },
    {
      name: SYNC_TIMER,
      text: ["[Unit]", "Description=ops-pc sync every minute", "", "[Timer]", "OnCalendar=*-*-* *:*:00", "", "[Install]", "WantedBy=timers.target", ""].join("\n"),
    },
  ];
}

/** The Canvas and email unit files this lane must not have; none on personal. */
export function leftoverUnits(env: Env, lane: Lane): string[] {
  if (lane === "personal") return [];
  return PERSONAL_AGENTS.flatMap((a) => [`ops-pc-${a}.service`, `ops-pc-${a}.timer`]).filter((n) => existsSync(join(unitDir(env), n)));
}

/** Outside the personal lane only: disables the Canvas and email timers, deletes their unit files, then reloads.
 * A failed disable keeps the files, so the next run tries again. Never touches another ops-pc unit. */
export function removePersonalUnits(env: Env): { found: string[]; ok: boolean } {
  const found = leftoverUnits(env, deviceLane(env));
  if (!found.length) return { found, ok: true };
  const d = systemctl(env, ["disable", "--now", ...PERSONAL_AGENTS.map((a) => `ops-pc-${a}.timer`)]);
  // A timer whose unit is already gone fails here; that is not an error.
  if (!d.ok && !/does not exist|not loaded|not found/i.test(d.out)) return { found, ok: false };
  for (const n of found) rmSync(join(unitDir(env), n), { force: true });
  return { found, ok: systemctl(env, ["daemon-reload"]).ok };
}

export function systemctl(env: Env, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("systemctl", ["--user", ...args], { env: env as NodeJS.ProcessEnv, encoding: "utf8" });
  return { ok: !r.error && r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

export async function timersCommand(args: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "install") {
    const applied = appliedSettings(io);
    const us = units(io.env, applied);
    if (rest.includes("--print")) {
      for (const u of us) io.out(`# ${u.name}\n${u.text}`);
      return 0;
    }
    const dir = unitDir(io.env);
    const gone = removePersonalUnits(io.env);
    if (gone.found.length) io.out(`${gone.ok ? "removed" : "FAILED "} Canvas and email units (this user is lane ${deviceLane(io.env)})`);
    mkdirSync(dir, { recursive: true });
    for (const u of us) writeFileSync(join(dir, u.name), u.text);
    io.out(`Wrote ${us.length} units to ${dir}.`);
    if (!systemctl(io.env, ["daemon-reload"]).ok) {
      io.err("systemctl --user daemon-reload failed");
      return 1;
    }
    let failed = !gone.ok;
    for (const feed of laneAgents(deviceLane(io.env))) {
      const name = `ops-pc-${feed}.timer`;
      // A paused feed keeps its unit file; its timer is only disabled.
      const paused = applied[feed].paused;
      const r = systemctl(io.env, [paused ? "disable" : "enable", "--now", name]);
      io.out(`${r.ok ? (paused ? "paused " : "enabled") : "FAILED "} ${name}`);
      failed ||= !r.ok;
    }
    const s = systemctl(io.env, ["enable", "--now", SYNC_TIMER]);
    io.out(`${s.ok ? "enabled" : "FAILED "} ${SYNC_TIMER}`);
    failed ||= !s.ok;
    io.out("So the timers run while you are logged out, run once: loginctl enable-linger $USER");
    return failed ? 1 : 0;
  }
  if (cmd === "status") {
    const r = systemctl(io.env, ["list-timers", "--all", "ops-pc-*"]);
    io.out(r.out || "no ops-pc timers");
    return r.ok ? 0 : 1;
  }
  io.err("usage: ops-pc timers install [--print] | status");
  return 2;
}
