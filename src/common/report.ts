// Best-effort reports to the hub: each claude run (POST /d/v1/runs), each feed's health (POST /d/v1/feeds/health) and
// the personal agents' connections (POST /d/v1/connections, source ops-pc).
// A report never throws, never retries and waits at most 5 s; a failure is one stderr line without any body.
// The vendored client 0.2.0 has no call for these routes, so the request is signed here like its deviceClient does
// (signedFetch; the v3.73 PC agent settings and sync use it too).
import { importPrivateKey, signRequest } from "@ops-hub/client";
import type { Env } from "./paths.ts";
import type { Store } from "./store.ts";
import { hubSettings, loadPrivateKey } from "./device.ts";

export type Feed = "canvas" | `canvas.${string}` | "email" | `email.${string}` | "scholarships" | "concierge" | "slides";

export interface RunReport {
  started_at: string;
  ended_at: string;
  outcome: "done" | "error";
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd?: number;
  num_turns?: number;
  duration_ms?: number;
}

export interface FeedHealth {
  last_success_at?: string;
  last_error_at?: string;
  last_error?: string;
  items?: number;
}

const TIMEOUT_MS = 5000;

/** A device-signed hub request; null when this PC has no hub device yet. Throws on a network error or timeout. */
export async function signedFetch(env: Env, method: string, path: string, body: object | null, f: typeof fetch, timeoutMs: number): Promise<Response | null> {
  const { url, deviceId } = hubSettings(env);
  if (!deviceId) return null;
  const key = loadPrivateKey(env);
  if (!key) return null;
  const text = body === null ? "" : JSON.stringify(body);
  const headers = await signRequest({ deviceId, privateKey: await importPrivateKey(key), method, path, body: text });
  if (body !== null) headers["content-type"] = "application/json";
  return f(url.replace(/\/+$/, "") + path, { method, headers, body: body === null ? undefined : text, signal: AbortSignal.timeout(timeoutMs) });
}

async function post(env: Env, feed: Feed | "connections", path: string, body: object, f: typeof fetch): Promise<void> {
  try {
    const r = await signedFetch(env, "POST", path, body, f, TIMEOUT_MS);
    if (!r) return;
    await r.body?.cancel();
    if (!r.ok) process.stderr.write(`qol report: ${feed} ${r.status}\n`);
  } catch {
    process.stderr.write(`qol report: ${feed} unreachable\n`);
  }
}

export function reportRun(env: Env, feed: Feed, run: RunReport, f: typeof fetch = fetch): Promise<void> {
  return post(env, feed, "/d/v1/runs", { run_key: `qol-${feed}-${crypto.randomUUID()}`, role: "qol", agent: `qol:${feed}`, ...run }, f);
}

export function reportFeedHealth(env: Env, feed: Feed, h: FeedHealth, f: typeof fetch = fetch): Promise<void> {
  return post(env, feed, "/d/v1/feeds/health", { feed, ...h }, f);
}

/** Keeps the feed's last success and last error in the store and posts both: the hub replaces the whole row. */
export async function sendFeedHealth(store: Store, feed: Feed, env: Env, run: { error: string | null; items?: number }): Promise<void> {
  const now = new Date().toISOString();
  if (run.error) {
    store.setState(feed, "health:last_error_at", now);
    store.setState(feed, "health:last_error", run.error.slice(0, 300));
  } else {
    store.setState(feed, "health:last_success_at", now);
  }
  const get = (k: string) => store.getState(feed, `health:${k}`) ?? undefined;
  await reportFeedHealth(env, feed, { last_success_at: get("last_success_at"), last_error_at: get("last_error_at"), last_error: get("last_error"), items: run.items });
}

/** Replaces this device's ops-pc rows on the hub (hub v3.71); opsctl's rows of the same device stay. */
export function reportConnections(env: Env, connections: object[], f: typeof fetch = fetch): Promise<void> {
  return post(env, "connections", "/d/v1/connections", { source: "ops-pc", connections }, f);
}
