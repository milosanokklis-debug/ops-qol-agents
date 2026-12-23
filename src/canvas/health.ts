// Feed health: a failed or zero-result Canvas run is reported to the hub as one important Task the website
// shows (controller A 2, 2026-11-25). A failed delivery of the homework is a failure too. One incident per run of failures: the first failure's time names it, later
// failures update it (reportFailure re-queues it; reportSignedOut does so only when it is new or its text or class changed), and the next run that delivers the homework upserts it done. A later failure opens a new incident, because the
// hub never reopens a done task by upsert (contract v2.1).
import type { TaskInput } from "@ops-hub/client";
import type { Store } from "../common/store.ts";
import type { Classified, ErrorClass } from "./errors.ts";

const AGENT = "canvas";
/** The `default` label keeps the key and task id from before labels existed, so an open incident stays one. */
const incidentKey = (label: string) => (label === "default" ? "health:incident" : `health:incident:${label}`);

interface Incident {
  since: string;
  runs_failed: number;
  last_error: string;
  last_failed_at: string;
  error_class: ErrorClass;
  next_step: string;
}

export const isFeedHealth = (t: TaskInput): boolean => t.meta?.feed_health === true;

export function readIncident(store: Store, label: string): Incident | null {
  const raw = store.getState(AGENT, incidentKey(label));
  try {
    return raw ? ({ error_class: "unknown", next_step: "", ...JSON.parse(raw) } as Incident) : null;
  } catch {
    return null;
  }
}

function task(i: Incident, label: string, lane: TaskInput["lane"], status: "open" | "done"): TaskInput {
  const def = label === "default";
  return {
    source: "canvas",
    source_id: def ? `feed-health:${i.since}` : `feed-health:${label}:${i.since}`,
    lane,
    kind: "personal",
    title: `Canvas${def ? "" : ` (${label})`} feed failed (${i.error_class}): ${i.last_error.slice(0, 120)}`,
    url: null,
    due_at: null,
    estimate_min: null,
    status,
    important: true,
    meta: { feed_health: true, ...(def ? {} : { account: label }), error: i.last_error, runs_failed: i.runs_failed, since: i.since, last_failed_at: i.last_failed_at, error_class: i.error_class, next_step: i.next_step },
  };
}

/** Queues the open incident task for a failed run. `f.text` is this repo's fixed error text (no page content). */
export function reportFailure(store: Store, label: string, lane: TaskInput["lane"], f: Classified, at = new Date().toISOString(), onlyIfChanged = false): void {
  const prev = readIncident(store, label);
  const i: Incident = { since: prev?.since ?? at, runs_failed: (prev?.runs_failed ?? 0) + 1, last_error: f.text, last_failed_at: at, error_class: f.cls, next_step: f.nextStep };
  store.setState(AGENT, incidentKey(label), JSON.stringify(i));
  if (onlyIfChanged && prev && prev.last_error === f.text && prev.error_class === f.cls) return;
  store.queue(AGENT, task(i, label, lane, "open"));
}

/** A signed-out run: updates the counters, but queues the hub task only for a new incident or a changed error. */
export function reportSignedOut(store: Store, label: string, lane: TaskInput["lane"], f: Classified, at = new Date().toISOString()): void {
  reportFailure(store, label, lane, f, at, true);
}

/** After the homework was delivered: queues the open incident as done and forgets it. No incident, nothing queued. */
export function reportRecovered(store: Store, label: string, lane: TaskInput["lane"]): void {
  const i = readIncident(store, label);
  if (!i) return;
  store.queue(AGENT, task(i, label, lane, "done"));
  store.setState(AGENT, incidentKey(label), null);
}
