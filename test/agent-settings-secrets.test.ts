import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultsFor, SettingsError, validateAgent } from "../src/common/agent-settings.ts";

const SHAPES = [
  "refresh 1//0gLk3Rx-9aB_cD2eF-gH7iJ_kL8mN-oP9qR", "GOCSPX-Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9", "github_pat_11ABCDEFG0abcdefghijkl",
  "glpat-abcdefghij1234567890", "key q7Zk2+Lm9/Xw4Rt8Yp1Nv/6Hs3Jd0Fb5Gc/Ke7Wu2Ma==", "base64url Zk2-Lm9_Xw4Rt8Yp1Nv_6Hs3Jd0Fb5Gc-Ke7Wu2Ma",
];

test("the PC refuses the same secret shapes as the hub, naming only the field", () => {
  const base = defaultsFor("email");
  for (const v of SHAPES) {
    assert.throws(() => validateAgent("email", { ...base, settings: { ...base.settings, context_notes: v } }), (e: unknown) => {
      assert.ok(e instanceof SettingsError, v);
      assert.ok(!e.message.includes(v), "the value was echoed");
      return e.message.includes("settings.context_notes");
    }, v);
  }
});

test("links and notes with mixed-case paths, ids and dates pass on the PC", () => {
  const base = defaultsFor("scholarships");
  const settings = {
    ...base.settings,
    criteria: "Junior, CS major; see https://example.org/Scholarships/2026-Undergrad-Awards-List and apply by 2027-03-01",
    sites_include: ["scholarships-2026-vermont-state-colleges.org"],
    context_notes: "Profile: https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd/edit",
    context_links: ["https://example.org/Scholarships/2026-Undergrad-Awards-List", "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd/edit"],
  };
  assert.deepEqual(validateAgent("scholarships", { ...base, settings }).settings, settings);
});
