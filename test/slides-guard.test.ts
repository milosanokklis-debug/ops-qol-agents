import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDir } from "./helpers/tmp.ts";

const GUARD = resolve(import.meta.dirname, "../src/slides/guard.ts");
const D = "mcp__claude_ai_Google_Drive__";
const S = "mcp__claude_ai_Google_Slides__";
const T = "TEMPLATE_ID_0123456789";
const C = "COPY_ID_0123456789";
const I = "UPLOAD_ID_0123456789";
const REQUESTS = [{ insertText: { objectId: "qol_s01_t", text: "Hello" } }, { deleteObject: { objectId: "p1" } }];

/** Canonical JSON: object keys sorted at every level. */
const canon = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`
  : JSON.stringify(v);
const H = createHash("sha256").update(canon(REQUESTS)).digest("hex");

function setup(allow: string[], extra: Record<string, unknown> = {}) {
  const dir = tempDir();
  const spec = join(dir, "spec.json");
  const audit = join(dir, "audit.jsonl");
  const results = join(dir, "results.jsonl");
  writeFileSync(spec, JSON.stringify({ phase: "test", allow, templateId: T, copyId: C, requestHashes: [H], uploads: ["sha256:ab:/data/chart.png"], audit, results, ...extra }), { mode: 0o600 });
  const call = (event: string, tool: string, input: unknown, response?: unknown) => {
    const r = spawnSync(process.execPath, ["--no-warnings", GUARD, spec], {
      input: JSON.stringify({ hook_event_name: event, tool_name: tool, tool_input: input, ...(response === undefined ? {} : { tool_response: response }) }),
      encoding: "utf8",
    });
    assert.ok(r.status === 0 || r.status === 2, `guard exit ${r.status}: ${r.stderr}`);
    const out = r.stdout.trim() ? JSON.parse(r.stdout) : {};
    return { status: r.status, denied: r.status === 2 || out?.hookSpecificOutput?.permissionDecision === "deny" };
  };
  const pre = (tool: string, input: unknown) => call("PreToolUse", tool, input).denied;
  const auditLines = () => readFileSync(audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { pre, call, auditLines };
}

const ALL = [`${D}copy_file`, `${D}get_file_metadata`, `${D}create_file`, `${D}share_file`, `${D}trash_file`, `${S}read_presentation`, `${S}update_presentation`];

test("AC-3.1 allows update_presentation on the copy with exactly the generated requests, copy_file from the template, trash of this run's upload", () => {
  const g = setup(ALL);
  assert.equal(g.pre(`${S}update_presentation`, { presentationId: C, requests: JSON.parse(JSON.stringify(REQUESTS)) }), false);
  assert.equal(g.pre(`${D}copy_file`, { fileId: T, title: "Demo" }), false);
  g.call("PostToolUse", `${D}create_file`, { title: "chart.png", base64Content: "sha256:ab:/data/chart.png", contentMimeType: "image/png" }, [{ type: "text", text: JSON.stringify({ id: I, title: "chart.png" }) }]);
  assert.equal(g.pre(`${D}trash_file`, { fileId: I }), false);
  assert.equal(g.pre(`${D}share_file`, { fileId: I, role: "reader", permissionId: "anyoneWithLink" }), false);
});

test("AC-3.2 denies writes on the template, other requests, tools off the list, other files, wider shares, missing arguments", () => {
  const g = setup(ALL);
  g.call("PostToolUse", `${D}create_file`, { title: "x" }, { id: I });
  const denied: [string, unknown][] = [
    [`${S}update_presentation`, { presentationId: T, requests: REQUESTS }],
    [`${S}update_presentation`, { presentationId: C, requests: [...REQUESTS, { deleteObject: { objectId: "p2" } }] }],
    [`${S}update_presentation`, { presentationId: C }],
    [`${S}update_presentation`, { id: C, requests: REQUESTS }],
    [`${D}search_files`, { query: "x" }],
    [`${S}read_slide_page_thumbnail`, { presentationId: C, pageId: "p" }],
    [`${S}read_presentation`, { presentationId: T }],
    [`${D}get_file_metadata`, { fileId: T }],
    [`${D}copy_file`, { fileId: "OTHER_FILE" }],
    [`${D}trash_file`, { fileId: "OTHER_FILE" }],
    [`${D}trash_file`, { fileId: T }],
    [`${D}trash_file`, {}],
    [`${D}share_file`, { fileId: "OTHER_FILE", role: "reader", permissionId: "anyoneWithLink" }],
    [`${D}share_file`, { fileId: I, role: "writer", permissionId: "anyoneWithLink" }],
    [`${D}share_file`, { fileId: I, role: "reader", emailAddress: "x@example.com" }],
    [`${D}share_file`, { fileId: I, role: "reader", permissionId: "anyoneWithLink", emailAddress: "x@example.com" }],
    [`${D}create_file`, { title: "x", textContent: "hi", contentMimeType: "text/plain" }],
    [`${D}create_file`, { title: "x", base64Content: "sha256:cd:/etc/passwd", contentMimeType: "image/png" }],
  ];
  for (const [tool, input] of denied) assert.equal(g.pre(tool, input), true, `${tool} ${JSON.stringify(input)}`);
  const decisions = g.auditLines().filter((l) => l.event === "PreToolUse");
  assert.equal(decisions.length, denied.length);
  assert.ok(decisions.every((l) => l.decision === "deny" && typeof l.reason === "string" && l.tool));
});

test("AC-3.3 each decision is in the audit log, with the ids it saw", () => {
  const g = setup(ALL);
  g.pre(`${S}update_presentation`, { presentationId: C, requests: REQUESTS });
  g.pre(`${S}update_presentation`, { presentationId: T, requests: REQUESTS });
  const [a, b] = g.auditLines();
  assert.equal(a.decision, "allow");
  assert.equal(a.presentationId, C);
  assert.equal(a.phase, "test");
  assert.equal(b.decision, "deny");
  assert.equal(b.presentationId, T);
});

test("AC-3.4 a spec it cannot read or input it cannot parse fails closed", () => {
  const r = spawnSync(process.execPath, ["--no-warnings", GUARD, "/nonexistent/spec.json"], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: `${S}read_presentation`, tool_input: { presentationId: C } }), encoding: "utf8" });
  assert.equal(r.status, 2);
  const g = setup(ALL);
  const r2 = spawnSync(process.execPath, ["--no-warnings", GUARD, join(tempDir(), "x")], { input: "not json", encoding: "utf8" });
  assert.equal(r2.status, 2);
  assert.equal(g.pre(`${S}read_presentation`, "not an object"), true);
});

test("AC-3.5 a dry run may read the template, and nothing else", () => {
  const g = setup([`${S}read_presentation`], { copyId: undefined, readTemplate: true });
  assert.equal(g.pre(`${S}read_presentation`, { presentationId: T }), false);
  assert.equal(g.pre(`${S}update_presentation`, { presentationId: T, requests: REQUESTS }), true);
});
