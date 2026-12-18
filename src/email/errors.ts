// Error classes of a failed mailbox run, each with the owner's next step (the project doc's health contract).
import { SignInAgainError, TokenError, REFRESH_UNREACHABLE } from "./oauth.ts";
import { GmailError, GMAIL_UNREACHABLE } from "./gmail.ts";
import { ClassifyError } from "./classify.ts";

export type ErrorClass = "transient" | "auth_expired" | "revoked_token" | "parse" | "unknown";

/** Worth retrying: Gmail or the token endpoint unreachable, or answering 429 or 5xx. */
export function isTransient(e: unknown): boolean {
  const busy = (status: number) => status === 429 || status >= 500;
  if (e instanceof GmailError) return busy(e.status) || (e.status === 0 && e.message === GMAIL_UNREACHABLE);
  if (e instanceof TokenError) return /^HTTP \d+$/.test(e.code) && busy(Number(e.code.slice(5)));
  return e instanceof Error && e.constructor === Error && e.message === REFRESH_UNREACHABLE;
}

export function classifyError(e: unknown): ErrorClass {
  if (e instanceof SignInAgainError) return "revoked_token";
  if (e instanceof GmailError && e.status === 401) return "auth_expired";
  if (isTransient(e)) return "transient";
  if (e instanceof ClassifyError) return "parse";
  return "unknown";
}

export function nextStep(cls: ErrorClass, label: string): string {
  switch (cls) {
    case "revoked_token":
    case "auth_expired":
      return `run: ops-pc email login ${label}`;
    case "transient":
      return "nothing to do if the next run (06:00 or 12:00) succeeds; else check the network and run: ops-pc email run";
    case "parse":
      return "run: ops-pc email run --print and check the model output";
    case "unknown":
      return "run: ops-pc email status and read the error";
  }
}
