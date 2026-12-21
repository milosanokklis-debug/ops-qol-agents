// `ops-pc connections [--json] [--report]`: this OS user's personal agents (Canvas and email), one row per account
// label, as hub v3.71 `personal_agent` connections. Local only: a session file or refresh token exists, the open
// health incident and the last success. It never refreshes a token or opens a browser, and never reads out a cookie
// or token. --report replaces this device's ops-pc rows on the hub (best effort, exit 0 either way).
import type { Io } from "./io.ts";
import { paths, type Env } from "./paths.ts";
import { openStore } from "./store.ts";
import { secretStore } from "./secrets.ts";
import { reportConnections } from "./report.ts";
import { personalAgentsHere } from "./device.ts";
import { canvasSettings, listCanvasAccounts } from "../canvas/settings.ts";
import { hadSavedSession } from "../canvas/run.ts";
import { readIncident as canvasIncident } from "../canvas/health.ts";
import { listMailboxes } from "../email/mailboxes.ts";
import { readIncident as emailIncident } from "../email/health.ts";

export interface PersonalConnection {
  name: string;
  kind: "personal_agent";
  state: "connected" | "expired" | "failing";
  account: string;
  detail: string | null;
  last_error: string | null;
  checked_at: string;
}

// The hub's scrub patterns (ops-hub src/connections.ts), so nothing token-like leaves this PC.
const SECRETS = [
  /(?:Set-)?Cookie:[^\n]*/gi,
  /Authorization:\s*\S+(?:\s+\S+)?/gi,
  /\b[a-z][\w+.-]*:\/\/[^\s/@]*@\S*/gi,
  /gh[opsu]_\w+/g,
  /github_pat_\w+/g,
  /sk-ant-\S+/g,
  /Bearer\s+\S+/gi,
  /token["']?\s*[=:]\s*["']?[^\s"',}]+/gi,
  /[A-Za-z0-9+/=_-]{32,}/g,
];
const scrub = (s: string) => SECRETS.reduce((t, re) => t.replace(re, "[redacted]"), s).slice(0, 300);

const SIGNED_OUT = new Set(["signed_out", "auth_expired", "revoked_token"]);

function row(name: string, account: string, signedIn: boolean, incident: { error_class: string; error: string } | null, lastSuccess: string | null, at: string): PersonalConnection {
  const state = !signedIn || (incident && SIGNED_OUT.has(incident.error_class)) ? "expired" : incident ? "failing" : "connected";
  const err = !signedIn ? "not signed in" : incident?.error ?? null;
  return { name, kind: "personal_agent", state, account: scrub(account), detail: lastSuccess && `last success ${lastSuccess}`, last_error: err && scrub(err), checked_at: at };
}

export function personalConnections(env: Env, at = new Date().toISOString()): PersonalConnection[] {
  if (!personalAgentsHere(env)) return [];
  const store = openStore(paths(env).dbFile);
  try {
    const canvas = listCanvasAccounts(env).map((label) => {
      const s = canvasSettings(env, label);
      const i = canvasIncident(store, label);
      return row(`canvas:${label}`, label, hadSavedSession(s.sessionFile), i && { error_class: i.error_class, error: i.last_error }, store.getState(s.feed, "health:last_success_at"), at);
    });
    const secrets = secretStore(env);
    const email = listMailboxes(env).map((m) =>
      row(`email:${m.label}`, m.address, secrets.get(`gmail:${m.label}`) !== null, emailIncident(store, m.label), store.getState(`email.${m.label.toLowerCase()}`, "health:last_success_at"), at));
    return [...canvas, ...email];
  } finally {
    store.close();
  }
}

/** After a Canvas or email run: refreshes the hub rows; a failure is one stderr line, never an exception. */
export async function sendConnections(env: Env): Promise<void> {
  let items: PersonalConnection[];
  try {
    items = personalConnections(env);
  } catch (e) {
    process.stderr.write(`qol report: connections not read (${scrub((e as Error).message)})\n`);
    return;
  }
  await reportConnections(env, items);
}

export async function connectionsCommand(args: string[], io: Io): Promise<number> {
  const bad = args.find((a) => a !== "--json" && a !== "--report");
  if (bad) {
    io.err("usage: ops-pc connections [--json] [--report]");
    return 2;
  }
  let items: PersonalConnection[];
  try {
    items = personalConnections(io.env);
  } catch (e) {
    io.err(`ops-pc connections: ${(e as Error).message}`);
    return args.includes("--report") ? 0 : 1;
  }
  if (args.includes("--json")) io.out(JSON.stringify(items, null, 2));
  else for (const i of items) io.out(`${i.name.padEnd(24)} ${i.state.padEnd(10)} ${i.account}${i.last_error ? `  ${i.last_error}` : ""}`);
  if (args.includes("--report")) await reportConnections(io.env, items, io.fetch);
  return 0;
}
