// Feed health per mailbox, like src/canvas/health.ts: a failed mailbox run opens (or updates) one important Task
// for that mailbox, and the mailbox's next good run upserts it done. A later failure opens a new incident, because
// the hub never reopens a done task by upsert. `error` is always this repo's fixed text (no mail text).
import type { TaskInput } from "@ops-hub/client";
import type { Store } from "../common/store.ts";
import { nextStep, type ErrorClass } from "./errors.ts";

const AGENT = "email";
const incidentKey = (label: string) => `health:incident:${label}`;

interface Incident {
  mailbox: string;
  since: string;
  runs_failed: number;
  error: string;
  error_class: ErrorClass;
  last_failed_at: string;
}

export function readIncident(store: Store, label: string): Incident | null {
  const raw = store.getState(AGENT, incidentKey(label));
  try {
    return raw ? (JSON.parse(raw) as Incident) : null;
  } catch {
    return null;
  }
}

function task(i: Incident, lane: TaskInput["lane"], status: "open" | "done"): TaskInput {
  return {
    source: "gmail",
    source_id: `feed-health:${i.mailbox}:${i.since}`,
    lane,
    kind: "personal",
    title: `Email (${i.mailbox}) failed: ${i.error.slice(0, 120)}`,
    url: null,
    due_at: null,
    estimate_min: null,
    status,
    important: true,
    meta: {
      feed_health: true,
      agent: AGENT,
      mailbox: i.mailbox,
      error_class: i.error_class,
      error: i.error,
      next_step: nextStep(i.error_class, i.mailbox),
      runs_failed: i.runs_failed,
      since: i.since,
      last_failed_at: i.last_failed_at,
    },
  };
}

export function reportFailure(store: Store, label: string, lane: TaskInput["lane"], error: string, cls: ErrorClass, at = new Date().toISOString()): void {
  const prev = readIncident(store, label);
  const i: Incident = { mailbox: label, since: prev?.since ?? at, runs_failed: (prev?.runs_failed ?? 0) + 1, error, error_class: cls, last_failed_at: at };
  store.setState(AGENT, incidentKey(label), JSON.stringify(i));
  store.queue(AGENT, task(i, lane, "open"));
}

export function reportRecovered(store: Store, label: string, lane: TaskInput["lane"]): void {
  const i = readIncident(store, label);
  if (!i) return;
  store.queue(AGENT, task(i, lane, "done"));
  store.setState(AGENT, incidentKey(label), null);
}
