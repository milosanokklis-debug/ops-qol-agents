// `canvas run [--print]` and `canvas status`: read Canvas, map to Tasks, estimate, queue and deliver.
import { existsSync, readFileSync } from "node:fs";
import type { TaskInput } from "@ops-hub/client";
import type { Io } from "../common/io.ts";
import { paths, type Env } from "../common/paths.ts";
import { openStore, type Store } from "../common/store.ts";
import { sendFeedHealth } from "../common/report.ts";
import { sendConnections } from "../common/connections.ts";
import { deliver, taskLane, type DeliverResult } from "../common/deliver.ts";
import { runModel, ModelError } from "../common/model.ts";
import { openReader, type ReadOnlyPage } from "./browser.ts";
import { checkCounts, mapCourse, ParseError, parseCourses } from "./parse.ts";
import { SignInError } from "./signin.ts";
import { canvasSettings, DEFAULT_LABEL, listCanvasAccounts } from "./settings.ts";
import { contextBlock, loadSettings, type Loaded } from "../common/agent-settings.ts";
import { checkSignedIn } from "./cli.ts";
import { isFeedHealth, reportFailure, reportRecovered, reportSignedOut } from "./health.ts";
import { classify, deliveryFailure, TransientError } from "./errors.ts";
import { withRetry } from "./retry.ts";

const AGENT = "canvas";
const DEFAULT_RETRY_BASE_MS = 2000;

export interface ReadResult {
  tasks: TaskInput[];
  courses: number;
  assignments: number;
  unparsed: number;
}

/** Opens the dashboard and each course's assignment list of one account label; maps what the pages loaded. */
export async function readCanvas(env: Env, label = DEFAULT_LABEL, canvasUrl?: string): Promise<ReadResult> {
  const s = canvasSettings(env, label, canvasUrl);
  const r = await openReader({ ...s, headless: true });
  try {
    await r.page.goto(s.canvasUrl + "/");
    checkResponses(r.page);
    await checkSignedIn(r.page, s.canvasUrl);
    const courses = parseCourses(r.page.json());
    const out: ReadResult = { tasks: [], courses: courses.length, assignments: 0, unparsed: 0 };
    for (const c of courses) {
      await r.page.goto(`${s.canvasUrl}/courses/${c.id}/assignments`);
      checkResponses(r.page);
      await checkSignedIn(r.page, s.canvasUrl);
      checkList(r.page, c.id);
      const m = mapCourse(c, r.page.json(), s.timeZone, taskLane(env));
      out.tasks.push(...m.tasks);
      out.assignments += m.assignments;
      out.unparsed += m.unparsed;
    }
    checkCounts(out.courses, out.assignments);
    return out;
  } finally {
    await r.close();
  }
}

/** What the pages loaded says Canvas failed: an API 401 is a sign-in; a failed API request or GraphQL errors are transient. */
function checkResponses(page: ReadOnlyPage): void {
  const json = page.json();
  if (json.some((j) => j.status === 401 && j.path.startsWith("/api/v1/"))) throw new SignInError("Canvas API answered 401");
  const [failed] = page.failures();
  if (failed) throw new TransientError(failed);
  for (const j of json) {
    const errors = (j.body as { errors?: unknown } | null)?.errors;
    if (j.operations && Array.isArray(errors) && errors.length > 0) throw new TransientError("Canvas GraphQL answered errors");
  }
}

/** Every course's assignment list must have loaded, or the run would pass with that course missing. */
function checkList(page: ReadOnlyPage, course: string): void {
  const got = page.json().filter((j) => j.path.split("?")[0] === `/api/v1/courses/${course}/assignment_groups`);
  if (got.some((j) => j.status >= 200 && j.status < 300 && Array.isArray(j.body))) return;
  const text = `the assignment list of course ${course} did not load`;
  // Elsewhere, or answered with something else: the page changed. No answer collected: worth another read.
  if (got.length > 0 || new URL(page.url()).pathname !== `/courses/${course}/assignments`) throw new ParseError(text);
  throw new TransientError(text);
}

/** A session saved by `canvas login` that holds at least one cookie. A damaged file is no session. */
export function hadSavedSession(file: string): boolean {
  try {
    const cookies: unknown = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    return Array.isArray(cookies) && cookies.length > 0;
  } catch {
    return false;
  }
}

const ESTIMATE_SCHEMA = {
  type: "object",
  properties: {
    estimates: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, minutes: { type: ["integer", "null"] } },
        required: ["id", "minutes"],
      },
    },
  },
  required: ["estimates"],
};

/**
 * Fills estimate_min from the cache (store state, per source_id); asks the model once for the rest.
 * The model sees only each assignment's submission types and points. A failed call leaves new ones null.
 */
async function estimate(tasks: TaskInput[], store: Store, env: Env, notes: string): Promise<void> {
  const missing: TaskInput[] = [];
  for (const t of tasks) {
    const cached = store.getState(AGENT, `estimate:${t.source_id}`);
    if (cached !== null) t.estimate_min = Number(cached);
    else missing.push(t);
  }
  if (missing.length === 0) return;
  const ids = new Set(missing.map((t) => t.source_id));
  const items = missing.map((t) => ({ id: t.source_id, submission_types: t.meta.submission_types, points: t.meta.points }));
  let got: Map<string, number | null>;
  try {
    got = await runModel(
      {
        feed: "canvas",
        prompt:
          "Estimate how many minutes a college student needs for each assignment, from its submission types and points only. " +
          "Use null when unsure. Reply with one entry per id.\n" + JSON.stringify(items) + contextBlock(notes),
        schema: ESTIMATE_SCHEMA,
        validate: (o) => {
          const list = (o as { estimates?: unknown }).estimates;
          if (!Array.isArray(list)) throw new Error("bad");
          const m = new Map<string, number | null>();
          for (const e of list) {
            const { id, minutes } = e as { id?: unknown; minutes?: unknown };
            if (typeof id !== "string" || !ids.has(id)) continue;
            if (minutes === null || (Number.isInteger(minutes) && (minutes as number) > 0 && (minutes as number) <= 24 * 60)) m.set(id, minutes as number | null);
          }
          return m;
        },
      },
      env,
    );
  } catch (e) {
    if (e instanceof ModelError) return;
    throw e;
  }
  for (const t of missing) {
    const m = got.get(t.source_id);
    if (typeof m === "number") {
      t.estimate_min = m;
      store.setState(AGENT, `estimate:${t.source_id}`, String(m));
    }
  }
}

/** Runs every account label in turn; the exit code is the worst of them. Then refreshes the hub's connection rows. */
export async function canvasRun(args: string[], io: Io): Promise<number> {
  const print = args.includes("--print");
  const loaded = await loadSettings(AGENT, io, !print);
  const store = print ? null : openStore(paths(io.env).dbFile);
  let rc = 0;
  let unknown: unknown = null;
  try {
    for (const label of listCanvasAccounts(io.env)) {
      try {
        rc = Math.max(rc, await runLabel(label, store, io, loaded));
      } catch (e) {
        unknown ??= e;
      }
    }
  } finally {
    store?.close();
  }
  if (!print) await sendConnections(io.env);
  if (unknown) throw unknown;
  return rc;
}

/** The runs table scope of a label: `canvas` for `default`, as before labels existed. */
const scopeOf = (label: string) => (label === DEFAULT_LABEL ? AGENT : label);

async function runLabel(label: string, store: Store | null, io: Io, loaded: Loaded<"canvas">): Promise<number> {
  const started = new Date().toISOString();
  const s = canvasSettings(io.env, label, loaded.settings.canvas_url);
  const scope = scopeOf(label);
  const login = label === DEFAULT_LABEL ? "ops-pc canvas login" : `ops-pc canvas login ${label}`;
  const hadSession = hadSavedSession(s.sessionFile);
  const base = Number(io.env.OPS_PC_CANVAS_RETRY_BASE_MS || DEFAULT_RETRY_BASE_MS);
  let read: ReadResult;
  try {
    // At most 3 reads per run, each with a fresh reader; a failed attempt's results are dropped.
    read = await withRetry(() => readCanvas(io.env, label, s.canvasUrl), { attempts: 3, baseMs: Number.isFinite(base) && base >= 0 ? base : DEFAULT_RETRY_BASE_MS });
  } catch (e) {
    const c = classify(e, { hadSession });
    const f = { ...c, text: c.text.replace("ops-pc canvas login", login), nextStep: c.nextStep.replace("ops-pc canvas login", login) };
    if (f.cls === "signed_out" || f.cls === "auth_expired") {
      // A signed-out Canvas is a state, not a crash: exit 0 so the unit does not fail every day. The hub gets one
      // feed-health task per incident (fixed text, no page URL); `canvas status` shows the error. Only a failed
      // delivery of that task fails the run, so the next run retries it.
      const error = `Canvas is signed out; run ${login} (owner action)`;
      io.err(label === DEFAULT_LABEL ? error : `${label}: ${error}`);
      if (!store) return 0;
      reportSignedOut(store, label, taskLane(io.env), f);
      const d = await deliver(store, AGENT, io.env).catch(() => null);
      store.recordRun({ agent: AGENT, scope, started_at: started, finished_at: new Date().toISOString(), seen: 0, delivered: d?.delivered ?? 0, error, settings: loaded.source });
      await sendFeedHealth(store, s.feed, io.env, { error, items: 0 });
      return !d || d.error || d.pending > 0 ? 1 : 0;
    }
    const error = f.text;
    io.err(label === DEFAULT_LABEL ? error : `${label}: ${error}`);
    if (store) {
      reportFailure(store, label, taskLane(io.env), f);
      const d = await deliver(store, AGENT, io.env).catch(() => null);
      store.recordRun({ agent: AGENT, scope, started_at: started, finished_at: new Date().toISOString(), seen: 0, delivered: d?.delivered ?? 0, error, settings: loaded.source });
      await sendFeedHealth(store, s.feed, io.env, { error, items: 0 });
    }
    if (f.cls === "unknown") throw e;
    return 1;
  }
  // A cross-listed assignment shows up under each course: one task per source_id, the last one wins.
  read.tasks = [...new Map(read.tasks.map((t) => [t.source_id, t])).values()];
  const counts = `courses ${read.courses}, assignments ${read.assignments}, tasks ${read.tasks.length}, unparsed ${read.unparsed}`;
  if (!store) {
    // Estimates need the cache, which lives in the store: --print writes nothing, so it shows none.
    for (const t of read.tasks) io.out(`${t.status.padEnd(4)} ${t.due_at ?? "no due date"}  ${t.title}  (${t.source_id})`);
    io.out(counts);
    return 0;
  }
  await estimate(read.tasks, store, io.env, loaded.settings.context_notes);
  for (const t of read.tasks) store.queue(AGENT, t);
  const d = await deliverReportingHealth(store, label, io.env);
  store.recordRun({ agent: AGENT, scope, started_at: started, finished_at: new Date().toISOString(), seen: read.tasks.length, delivered: d.delivered, error: d.error, settings: loaded.source });
  // Hub error details can echo a task's fields: keep only the part before the first colon.
  await sendFeedHealth(store, s.feed, io.env, { error: d.error && `delivery stopped: ${d.error.split(":")[0]}`, items: read.tasks.length });
  io.out(`${counts}; delivered ${d.delivered}, pending ${d.pending}`);
  if (d.error) {
    io.err(`delivery stopped: ${d.error}; ${d.pending} pending for the next run`);
    return 1;
  }
  return 0;
}

async function deliverReportingHealth(store: Store, label: string, env: Env): Promise<DeliverResult> {
  const work = await deliver(store, AGENT, env, fetch, (t) => !isFeedHealth(t));
  if (work.error) reportFailure(store, label, taskLane(env), deliveryFailure(work.refused === true));
  else reportRecovered(store, label, taskLane(env));
  const health = await deliver(store, AGENT, env, fetch, isFeedHealth);
  return { delivered: work.delivered + health.delivered, pending: work.pending + health.pending, error: work.error ?? health.error };
}

export function canvasStatus(io: Io): number {
  const store = openStore(paths(io.env).dbFile);
  try {
    const runs = new Map(store.lastRuns(AGENT).map((r) => [r.scope, r]));
    for (const label of listCanvasAccounts(io.env)) {
      const r = runs.get(scopeOf(label));
      if (!r) {
        io.out(`canvas ${label}  no runs yet; pending ${store.pending(AGENT).length}`);
        continue;
      }
      io.out(`canvas ${label}  last run ${r.finished_at}  seen ${r.seen}  delivered ${r.delivered}  pending ${r.pending}${r.error ? `  error: ${r.error}` : ""}`);
    }
    return 0;
  } finally {
    store.close();
  }
}
