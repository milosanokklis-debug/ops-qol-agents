// Error classes of a failed Canvas run (read or delivery), each with fixed text (never page content or URLs) and the owner's next step.
import { errors } from "playwright";
import { SignInError } from "./signin.ts";
import { ParseError } from "./parse.ts";

export type ErrorClass = "transient" | "auth_expired" | "signed_out" | "parse" | "delivery" | "unknown";

/** A failure worth retrying: Canvas answered 429/5xx or GraphQL errors. Its message is fixed text. */
export class TransientError extends Error {}

export interface Classified {
  cls: ErrorClass;
  text: string;
  nextStep: string;
}

const LOGIN = "Run `ops-pc canvas login` on the PC and sign in";
const NEXT_STEP: Record<Exclude<ErrorClass, "delivery">, string> = {
  signed_out: LOGIN,
  auth_expired: LOGIN,
  transient: "Nothing if the next run succeeds; else check the PC's network and Canvas status",
  parse: "Canvas changed its pages: start a job to update src/canvas/parse.ts",
  unknown: "Run `ops-pc canvas run` on the PC and read the error",
};

/** Homework was read but not delivered. Fixed text: the hub's detail can echo a task's fields. */
export function deliveryFailure(refused: boolean): Classified {
  return refused
    ? { cls: "delivery", text: "homework not delivered: the hub refused one or more tasks", nextStep: "Start a job to find why the hub refuses Canvas tasks" }
    : {
        cls: "delivery",
        text: "homework not delivered: the hub could not be reached or did not accept this device",
        nextStep: "Nothing if the next run succeeds; else check the hub, the PC's network and `ops-pc canvas status`",
      };
}

const TRANSIENT_MESSAGE = /net::ERR_|Target page, context or browser has been closed|browserType\.launch/;

export function isTransient(e: unknown): boolean {
  return e instanceof TransientError || e instanceof errors.TimeoutError || (e instanceof Error && TRANSIENT_MESSAGE.test(e.message));
}

/** `hadSession`: a saved Canvas session with cookies existed before the run. */
export function classify(e: unknown, ctx: { hadSession: boolean }): Classified {
  const of = (cls: keyof typeof NEXT_STEP, text: string): Classified => ({ cls, text, nextStep: NEXT_STEP[cls] });
  // Other errors may carry page text or URLs: only their kind is reported.
  const kind = `Canvas read failed (${(e as Error)?.name ?? "error"})`;
  if (e instanceof SignInError) {
    return ctx.hadSession
      ? of("auth_expired", "sign-in page: the saved Canvas session expired; run ops-pc canvas login")
      : of("signed_out", "sign-in page: Canvas is signed out; run ops-pc canvas login");
  }
  if (e instanceof ParseError) return of("parse", e.message);
  if (e instanceof TransientError) return of("transient", e.message);
  if (isTransient(e)) return of("transient", kind);
  return of("unknown", kind);
}
