import { test } from "node:test";
import assert from "node:assert/strict";
import { errors } from "playwright";
import { classify, TransientError } from "../src/canvas/errors.ts";
import { SignInError } from "../src/canvas/signin.ts";
import { ParseError } from "../src/canvas/parse.ts";

const LOGIN = "Run `ops-pc canvas login` on the PC and sign in";

test("step 1: a sign-in page with no saved session is signed_out", () => {
  const f = classify(new SignInError("sign-in page at http://x/login"), { hadSession: false });
  assert.equal(f.cls, "signed_out");
  assert.equal(f.nextStep, LOGIN);
  assert.match(f.text, /signed out/);
  assert.doesNotMatch(f.text, /http/, "no page URL in the text");
});

test("step 1: a sign-in page after a saved session is auth_expired", () => {
  const f = classify(new SignInError("x"), { hadSession: true });
  assert.equal(f.cls, "auth_expired");
  assert.equal(f.nextStep, LOGIN);
  assert.match(f.text, /expired/);
});

test("step 1: a ParseError is parse and keeps its fixed message", () => {
  const f = classify(new ParseError("no courses: the dashboard listed none"), { hadSession: false });
  assert.equal(f.cls, "parse");
  assert.equal(f.text, "no courses: the dashboard listed none");
  assert.equal(f.nextStep, "Canvas changed its pages: start a job to update src/canvas/parse.ts");
});

test("step 1: timeouts, net errors, closed browsers, launch failures and TransientError are transient", () => {
  const cases: unknown[] = [
    new errors.TimeoutError("page.goto: Timeout 30000ms exceeded."),
    new Error("page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9/"),
    new Error("page.goto: Target page, context or browser has been closed"),
    new Error("browserType.launchPersistentContext: Failed to launch"),
    new TransientError("Canvas API answered 503"),
  ];
  for (const e of cases) {
    const f = classify(e, { hadSession: false });
    assert.equal(f.cls, "transient", String(e));
    assert.equal(f.nextStep, "Nothing if the next run succeeds; else check the PC's network and Canvas status");
    assert.doesNotMatch(f.text, /127\.0\.0\.1/, "no URL in the text");
  }
  assert.equal(classify(new TransientError("Canvas API answered 503"), { hadSession: false }).text, "Canvas API answered 503");
});

test("step 1: anything else is unknown and only its kind is named", () => {
  const f = classify(new RangeError("secret page text"), { hadSession: false });
  assert.equal(f.cls, "unknown");
  assert.equal(f.text, "Canvas read failed (RangeError)");
  assert.equal(f.nextStep, "Run `ops-pc canvas run` on the PC and read the error");
  assert.equal(classify("not an error", { hadSession: false }).cls, "unknown");
});
