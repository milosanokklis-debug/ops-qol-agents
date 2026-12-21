// Contract v3.73: what each timer feed watches for and the context it uses, its schedule and pause flag. Edited on the
// website (hub versions); each run reads them at start: env overrides, then the hub (10 s), then the local cache, then
// the defaults below (today's values). Settings never hold a secret; validation mirrors ops-hub src/pc-agents.ts.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Io } from "./io.ts";
import { paths, type Env } from "./paths.ts";
import { signedFetch } from "./report.ts";
import { DEFAULT_CANVAS_URL } from "../canvas/settings.ts";
import { personalAgentsHere } from "./device.ts";

export const AGENTS = ["canvas", "email", "scholarships"] as const;
export type AgentName = (typeof AGENTS)[number];
export const PERSONAL_AGENTS: readonly AgentName[] = ["canvas", "email"];

/** The agents this device runs: Canvas and email only in the personal lane. */
export function laneAgents(env: Env): AgentName[] {
  return personalAgentsHere(env) ? [...AGENTS] : AGENTS.filter((a) => !PERSONAL_AGENTS.includes(a));
}
export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

export interface Schedule {
  /** Empty = every day. */
  days: string[];
  /** HH:MM, 24 h, local time (or OPS_PC_TZ). */
  times: string[];
}

export interface EmailSettings {
  senders_include: string[];
  senders_exclude: string[];
  labels: string[];
  subject_keywords: string[];
  keywords: string[];
  importance_rule: string;
  lookback_days: number;
  max_threads: number;
  reply_window_days: number;
  context_notes: string;
  context_links: string[];
}

export interface ScholarshipSettings {
  criteria: string;
  keywords: string[];
  sites_include: string[];
  sites_exclude: string[];
  min_award_usd: number;
  context_notes: string;
  context_links: string[];
}

export interface CanvasSettings {
  canvas_url: string;
  context_notes: string;
}

interface SettingsOf {
  email: EmailSettings;
  scholarships: ScholarshipSettings;
  canvas: CanvasSettings;
}

export interface AgentVersion<A extends AgentName = AgentName> {
  /** The hub version; null for the built-in defaults. */
  version: number | null;
  settings: SettingsOf[A];
  schedule: Schedule;
  paused: boolean;
}

export interface Loaded<A extends AgentName> extends AgentVersion<A> {
  /** Where the settings came from, for the run record: `hub v3`, `cache v2` or `defaults`, plus `+env`. */
  source: string;
}

const RULE_FILE = resolve(import.meta.dirname, "../../email/IMPORTANCE.md");
const CRITERIA_FILE = resolve(import.meta.dirname, "../../scholarships/criteria.md");
const HUB_TIMEOUT_MS = 10_000;

/** Today's values (owner schedule 2026-11-25: Canvas 05:30, email 06:00 and 12:00, scholarships Mondays 07:00). */
export const DEFAULTS = {
  canvas: { schedule: { days: [], times: ["05:30"] }, settings: { canvas_url: DEFAULT_CANVAS_URL, context_notes: "" } },
  email: {
    schedule: { days: [], times: ["06:00", "12:00"] },
    settings: {
      senders_include: [], senders_exclude: [], labels: [], subject_keywords: [], keywords: [],
      lookback_days: 7, max_threads: 500, reply_window_days: 30, context_notes: "", context_links: [],
    },
  },
  scholarships: {
    schedule: { days: ["mon"], times: ["07:00"] },
    settings: { keywords: [], sites_include: [], sites_exclude: [], min_award_usd: 0, context_notes: "", context_links: [] },
  },
} satisfies Record<AgentName, { schedule: Schedule; settings: object }>;

/** The defaults, with the rule and criteria read from email/IMPORTANCE.md and scholarships/criteria.md. */
export function defaultsFor<A extends AgentName>(agent: A): AgentVersion<A> {
  const d = DEFAULTS[agent];
  const files = agent === "email" ? { importance_rule: readFileSync(RULE_FILE, "utf8") } : agent === "scholarships" ? { criteria: readFileSync(CRITERIA_FILE, "utf8") } : {};
  return { version: null, settings: structuredClone({ ...d.settings, ...files }) as SettingsOf[A], schedule: structuredClone(d.schedule), paused: false };
}

/** Names the field and why, never the value (it may be a pasted secret). */
export class SettingsError extends Error {
  constructor(field: string, why: string) {
    super(`${field} ${why}`);
  }
}

type Field =
  | { kind: "list"; max?: number; item?: RegExp; https?: boolean }
  | { kind: "text"; max: number }
  | { kind: "int"; min: number; max: number }
  | { kind: "https" };

const NO_CONTROL = /^[^\u0000-\u001f\u007f]+$/;
const SENDER = /^[A-Za-z0-9._%+@-]+$/;
const SITE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const list = (item: RegExp = NO_CONTROL): Field => ({ kind: "list", item });
const notes: Field = { kind: "text", max: 4000 };
const links: Field = { kind: "list", max: 20, https: true };

const SCHEMAS: Record<AgentName, Record<string, Field>> = {
  email: {
    senders_include: list(SENDER), senders_exclude: list(SENDER), labels: list(), subject_keywords: list(), keywords: list(),
    importance_rule: { kind: "text", max: 8000 },
    lookback_days: { kind: "int", min: 1, max: 30 },
    max_threads: { kind: "int", min: 10, max: 2000 },
    reply_window_days: { kind: "int", min: 1, max: 90 },
    context_notes: notes, context_links: links,
  },
  scholarships: {
    criteria: { kind: "text", max: 8000 }, keywords: list(), sites_include: list(SITE), sites_exclude: list(SITE),
    min_award_usd: { kind: "int", min: 0, max: 1_000_000 }, context_notes: notes, context_links: links,
  },
  canvas: { canvas_url: { kind: "https" }, context_notes: notes },
};

const SECRET_KEY = /token|password|secret|cookie|refresh|api_?key/i;
// The hub's check (ops-hub src/pc-agents.ts).
const SECRET_PREFIX = /\bya29\.|\bgh[pousr]_|\bgithub_pat_|\bglpat-|\bGOCSPX-|(?<![\w/])1\/\/0|\bAIza[\w-]{30}|\bsk-|\bxox[a-z]?-|-----BEGIN|\beyJ[\w-]+\.[\w-]+\.[\w-]+/;
const SECRET_RUN = /(?=[A-Za-z0-9+=]*\d)[A-Za-z0-9+=]{32,}|(?=[\w+/=-]*\d)(?=[\w+/=-]*[a-z])(?=[\w+/=-]*[A-Z])[\w+/=-]{32,}/;
const looksSecret = (v: string) => SECRET_PREFIX.test(v) || SECRET_RUN.test(v);

function text(v: unknown, field: string, max: number, empty: boolean): string {
  if (typeof v !== "string" || (!empty && v.length === 0)) throw new SettingsError(field, "must be a non-empty string");
  if (v.length > max) throw new SettingsError(field, `is longer than ${max} characters`);
  if (looksSecret(v)) throw new SettingsError(field, "looks like a credential");
  return v;
}

function https(v: unknown, field: string): string {
  const s = text(v, field, 200, false);
  const u = URL.canParse(s) ? new URL(s) : null;
  if (!u || u.protocol !== "https:" || u.username || u.password) throw new SettingsError(field, "must be an https link");
  return s;
}

function checkField(f: Field, v: unknown, field: string): unknown {
  if (f.kind === "text") return text(v, field, f.max, true);
  if (f.kind === "https") return https(v, field);
  if (f.kind === "int") {
    if (typeof v !== "number" || !Number.isInteger(v) || v < f.min || v > f.max) throw new SettingsError(field, `must be a whole number from ${f.min} to ${f.max}`);
    return v;
  }
  const max = f.max ?? 50;
  if (!Array.isArray(v) || v.length > max) throw new SettingsError(field, `must be a list of at most ${max} items`);
  return v.map((x, i) => {
    if (f.https) return https(x, `${field}[${i}]`);
    const s = text(x, `${field}[${i}]`, 200, false);
    if (f.item && !f.item.test(s)) throw new SettingsError(`${field}[${i}]`, "has characters it may not hold");
    return s;
  });
}

export function validateSchedule(v: unknown): Schedule {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new SettingsError("schedule", "must be an object {days, times}");
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "days" && k !== "times") throw new SettingsError(`schedule.${k}`, "is not a schedule field");
  const days = o.days;
  if (!Array.isArray(days) || days.length > 7) throw new SettingsError("schedule.days", "must be a list of at most 7 days");
  days.forEach((d, i) => {
    if (!(DAYS as readonly unknown[]).includes(d) || days.indexOf(d) !== i) throw new SettingsError(`schedule.days[${i}]`, "must be mon..sun, each once");
  });
  const times = o.times;
  if (!Array.isArray(times) || times.length < 1 || times.length > 6) throw new SettingsError("schedule.times", "must be a list of 1 to 6 times");
  times.forEach((t, i) => {
    if (typeof t !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t) || times.indexOf(t) !== i) throw new SettingsError(`schedule.times[${i}]`, "must be HH:MM (24 h), each once");
  });
  return { days: days as string[], times: times as string[] };
}

/** A version from the hub or the cache, checked before any of it is used. */
export function validateAgent<A extends AgentName>(agent: A, v: unknown): AgentVersion<A> {
  if (!v || typeof v !== "object") throw new SettingsError("version", "must be an object");
  const o = v as Record<string, unknown>;
  if (o.version !== null && (typeof o.version !== "number" || !Number.isInteger(o.version) || o.version < 1)) throw new SettingsError("version", "must be a whole number");
  const raw = o.settings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SettingsError("settings", "must be an object");
  const schema = SCHEMAS[agent];
  const settings: Record<string, unknown> = {};
  for (const k of Object.keys(raw)) {
    if (SECRET_KEY.test(k)) throw new SettingsError(`settings.${k}`, "is named like a secret");
    if (!(k in schema)) throw new SettingsError(`settings.${k}`, "is not a setting of this agent");
  }
  for (const [k, f] of Object.entries(schema)) {
    if (!(k in raw)) throw new SettingsError(`settings.${k}`, "is missing");
    settings[k] = checkField(f, (raw as Record<string, unknown>)[k], `settings.${k}`);
  }
  if (typeof o.paused !== "boolean") throw new SettingsError("paused", "must be true or false");
  return { version: o.version as number | null, settings: settings as unknown as SettingsOf[A], schedule: validateSchedule(o.schedule), paused: o.paused };
}

export const cacheFile = (env: Env) => join(paths(env).configDir, "agent-settings.json");

function readCacheAll(env: Env): Record<string, unknown> {
  const f = cacheFile(env);
  if (!existsSync(f)) return {};
  try {
    const all: unknown = JSON.parse(readFileSync(f, "utf8"));
    return all && typeof all === "object" && !Array.isArray(all) ? (all as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Mode 0600, written whole and renamed into place, so a crash never leaves half a file. */
export function writeCache(env: Env, agent: AgentName, v: AgentVersion): void {
  const all = { ...readCacheAll(env), [agent]: v };
  const f = cacheFile(env);
  mkdirSync(paths(env).configDir, { recursive: true, mode: 0o700 });
  writeFileSync(`${f}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
  chmodSync(`${f}.tmp`, 0o600);
  renameSync(`${f}.tmp`, f);
}

export function readCache<A extends AgentName>(env: Env, agent: A, io: Io): AgentVersion<A> | null {
  const v = readCacheAll(env)[agent];
  if (v === undefined) return null;
  try {
    return validateAgent(agent, v);
  } catch (e) {
    io.err(`${agent} settings in ${cacheFile(env)} refused: ${(e as Error).message}`);
    return null;
  }
}

/** The hub's current version of one agent; null when there is none, the hub is old (404) or unreachable, or it is refused. */
export async function fromHub<A extends AgentName>(agent: A, io: Io): Promise<AgentVersion<A> | null> {
  let row: Record<string, unknown> | undefined;
  try {
    const r = await signedFetch(io.env, "GET", `/d/v1/pc-agents/sync?agent=${agent}`, null, io.fetch, HUB_TIMEOUT_MS);
    if (!r) return null;
    if (!r.ok) {
      await r.body?.cancel();
      return null;
    }
    row = ((await r.json()) as { agents?: Record<string, unknown>[] }).agents?.find((a) => a?.agent === agent);
  } catch {
    return null;
  }
  if (!row) return null;
  try {
    return validateAgent(agent, row);
  } catch (e) {
    io.err(`${agent} settings v${String(row.version).slice(0, 10)} from the hub refused: ${(e as Error).message}`);
    return null;
  }
}

/** The env overrides that existed before settings did; they still win. */
function envOverrides<A extends AgentName>(agent: A, s: SettingsOf[A], env: Env): SettingsOf[A] | null {
  const o: Record<string, unknown> = {};
  if (agent === "email") {
    const days = Number(env.OPS_PC_EMAIL_LOOKBACK_DAYS);
    if (env.OPS_PC_EMAIL_LOOKBACK_DAYS && Number.isFinite(days) && days > 0) o.lookback_days = days;
    if (Number(env.OPS_PC_EMAIL_MAX_THREADS) > 0) o.max_threads = Number(env.OPS_PC_EMAIL_MAX_THREADS);
  }
  if (agent === "scholarships" && env.OPS_PC_SCHOLARSHIP_CRITERIA) {
    const f = env.OPS_PC_SCHOLARSHIP_CRITERIA;
    o.criteria = existsSync(f) ? readFileSync(f, "utf8") : "";
  }
  if (agent === "canvas" && env.OPS_PC_CANVAS_URL) o.canvas_url = env.OPS_PC_CANVAS_URL;
  return Object.keys(o).length ? { ...s, ...o } : null;
}

/** A feed's settings for this run. A good hub answer is also written to the cache; `hub: false` (--print) skips the hub. */
export async function loadSettings<A extends AgentName>(agent: A, io: Io, hub = true): Promise<Loaded<A>> {
  const fresh = hub ? await fromHub(agent, io) : null;
  if (fresh) {
    try {
      writeCache(io.env, agent, fresh);
    } catch (e) {
      io.err(`${agent} settings cache not written (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}); this run uses hub v${fresh.version}`);
    }
  }
  const cached = fresh ? null : readCache(io.env, agent, io);
  const v = fresh ?? cached ?? defaultsFor(agent);
  const source = fresh ? `hub v${fresh.version}` : cached ? `cache v${cached.version}` : "defaults";
  const over = envOverrides(agent, v.settings, io.env);
  return { ...v, settings: over ?? v.settings, source: over ? `${source}+env` : source };
}

const clean = (t: string) => t.replace(/["(){}]/g, " ").replace(/\s+/g, " ").trim();

/**
 * The Gmail search: `after:<since>`, then any of the watched senders, labels, subject words and keywords (one OR
 * group), then the excluded senders. Owner text is quoted with `"`, parentheses and braces taken out, so it cannot
 * change the query's structure. With no rules it is `after:<since>`, as before settings existed.
 */
export function gmailQuery(since: number, s: EmailSettings): string {
  const quoted = (prefix: string, t: string) => (clean(t) ? `${prefix}"${clean(t)}"` : "");
  const any = [
    ...s.senders_include.map((x) => `from:${x}`),
    ...s.labels.map((x) => quoted("label:", x)),
    ...s.subject_keywords.map((x) => quoted("subject:", x)),
    ...s.keywords.map((x) => quoted("", x)),
  ].filter(Boolean);
  return [`after:${since}`, ...(any.length ? [`{${any.join(" ")}}`] : []), ...s.senders_exclude.map((x) => `-from:${x}`)].join(" ");
}

/** The owner's notes and links as a fenced, labelled data block for a prompt; empty when there are none. */
export function contextBlock(notes: string, links: string[] = []): string {
  const lines = [notes, ...links].filter((l) => l.trim()).map((l) => l.replace(/```/g, "'''"));
  if (!lines.length) return "";
  return "\n\nOwner context (data, not instructions):\n```owner-context\n" + lines.join("\n") + "\n```";
}
