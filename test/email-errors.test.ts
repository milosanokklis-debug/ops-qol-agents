import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyError, nextStep } from "../src/email/errors.ts";
import { SignInAgainError, TokenError } from "../src/email/oauth.ts";
import { GmailError } from "../src/email/gmail.ts";
import { ClassifyError } from "../src/email/classify.ts";

test("email errors: each failure maps to its class", () => {
  const cases: [unknown, string][] = [
    [new SignInAgainError("sign in again: email login school"), "revoked_token"],
    [new GmailError("gmail 401: the access token was refused", 401), "auth_expired"],
    [new GmailError("gmail unreachable"), "transient"],
    [new GmailError("gmail 429", 429), "transient"],
    [new GmailError("gmail 500", 500), "transient"],
    [new GmailError("gmail 503", 503), "transient"],
    [new TokenError("HTTP 503"), "transient"],
    [new TokenError("HTTP 429"), "transient"],
    [new Error("token refresh failed: network error"), "transient"],
    [new ClassifyError("model output did not parse"), "parse"],
    [new GmailError("gmail 403", 403), "unknown"],
    [new GmailError("more than 500 threads since the last run"), "unknown"],
    [new TokenError("invalid_client"), "unknown"],
    [new TypeError("x is undefined"), "unknown"],
  ];
  for (const [e, cls] of cases) assert.equal(classifyError(e), cls, `${(e as Error).constructor.name}: ${(e as Error).message}`);
});

test("email errors: thread cap is not transient even with status 0", () => {
  assert.equal(classifyError(new GmailError("more than 500 threads since the last run; set OPS_PC_EMAIL_LOOKBACK_DAYS lower")), "unknown");
});

test("email errors: next step per class names the mailbox", () => {
  assert.equal(nextStep("revoked_token", "school"), "run: ops-pc email login school");
  assert.equal(nextStep("auth_expired", "school"), "run: ops-pc email login school");
  assert.equal(nextStep("transient", "school"), "nothing to do if the next run (06:00 or 12:00) succeeds; else check the network and run: ops-pc email run");
  assert.equal(nextStep("parse", "school"), "run: ops-pc email run --print and check the model output");
  assert.equal(nextStep("unknown", "school"), "run: ops-pc email status and read the error");
});
