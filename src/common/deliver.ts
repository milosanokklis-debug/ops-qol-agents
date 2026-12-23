// Sends the outbox to POST /d/v1/tasks/upsert. A row is delivered only when the hub accepts it.
// A refused body (4xx other than 401/403) stays pending with its error and the rest go on;
// anything that means the hub or this device is not usable (network, 5xx, 401, 403) stops the run.
import { deviceClient, HubError, type TaskInput } from "@ops-hub/client";
import type { Store } from "./store.ts";
import type { Env } from "./paths.ts";
import { deviceLane, hubSettings, loadPrivateKey } from "./device.ts";

/** This device's lane on a Task body.
 * shortcut: the vendored client 0.2.0 types Lane without hub (the hub accepts it); drop the cast when the client is upgraded. */
export const taskLane = (env: Env): TaskInput["lane"] => deviceLane(env) as TaskInput["lane"];

export interface DeliverResult {
  delivered: number;
  pending: number;
  /** Set when delivery stopped early (hub down, bad proof, not set up). */
  error: string | null;
  /** Set when the run went through and the hub refused one or more rows. */
  refused?: true;
}

/** `only` limits both what is sent and what `pending` counts to the matching rows. */
export async function deliver(store: Store, agent: string, env: Env, f: typeof fetch = fetch, only: (t: TaskInput) => boolean = () => true): Promise<DeliverResult> {
  const matching = () => store.pending(agent).filter((r) => only(r.body));
  const rows = matching();
  const left = () => matching().length;
  const key = loadPrivateKey(env);
  if (!key) return { delivered: 0, pending: rows.length, error: "no device key: run `ops-pc device init`" };
  const { url, deviceId } = hubSettings(env);
  if (!deviceId) return { delivered: 0, pending: rows.length, error: "no device id: register the key, then run `ops-pc device set <id>`" };
  const hub = deviceClient({ baseUrl: url, deviceId, privateKey: key, fetch: f });

  // The hub ties a device to one lane, so every Task goes out in this user's lane.
  const lane = taskLane(env);
  let delivered = 0;
  for (const r of rows) {
    try {
      await hub.upsertTask({ ...r.body, lane });
      store.markDelivered(r.source, r.source_id, r.version);
      delivered++;
    } catch (e) {
      const msg = e instanceof HubError ? `hub ${e.status} ${e.error}: ${e.detail}` : `hub unreachable: ${(e as Error).message}`;
      store.markError(r.source, r.source_id, msg);
      const refusedBody = e instanceof HubError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 403;
      if (!refusedBody) return { delivered, pending: left(), error: msg };
    }
  }
  const pending = left();
  if (!pending) return { delivered, pending, error: null };
  return { delivered, pending, error: `${pending} task(s) refused by the hub; see status`, refused: true };
}
