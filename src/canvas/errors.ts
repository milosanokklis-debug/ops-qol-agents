// Error classes of a failed Canvas read, each with fixed text (never page content or URLs) and the owner's next step.
import { errors } from "playwright";
import { SignInError } from "./signin.ts";
import { ParseError } from "./parse.ts";

export type ErrorClass = "transient" | "auth_expired" | "signed_out" | "parse" | "unknown";

/** A failure worth retrying: Canvas answered 429/5xx or GraphQL errors. Its message is fixed text. */
export class TransientError extends Error {}

export interface Classified {
  cls: ErrorClass;
  text: string;
  nextStep: string;
}

const NEXT_STEP: Record<ErrorClass, string> = {
  signed_out: "Run `ops-pc canvas login` on the PC and sign in",
  auth_expired: "Run `ops-pc canvas login` on the PC and sign in",
  transient: "Nothing if the next run succeeds; else check the PC's network and Canvas status",
  parse: "Canvas changed its pages: start a job to update src/canvas/parse.ts",
  unknown: "Run `ops-pc canvas run` on the PC and read the error",
};

const TRANSIENT_MESSAGE = /net::ERR_|Target page, context or browser has been closed|browserType\.launch/;

export function isTransient(e: unknown): boolean {
  return e instanceof TransientError || e instanceof errors.TimeoutError || (e instanceof Error && TRANSIENT_MESSAGE.test(e.message));
}

/** `hadSession`: a saved Canvas session with cookies existed before the run. */
export function classify(e: unknown, ctx: { hadSession: boolean }): Classified {
  const of = (cls: ErrorClass, text: string): Classified => ({ cls, text, nextStep: NEXT_STEP[cls] });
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
