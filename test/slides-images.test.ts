import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { placeImages } from "../src/slides/images.ts";
import { startRun } from "../src/slides/template.ts";
import { slidesSetup, textResponse, D, S, T, C } from "./helpers/slides.ts";
import { validPlan, DECK } from "./slides-plan.test.ts";
import type { ProjectData } from "../src/slides/data.ts";

const IMG = { name: "chart.png", path: "/data/chart.png", mime: "image/png" as const, bytes: 10, sha256: "a".repeat(64) };
const DATA: ProjectData = { text: "x", tables: [], images: [IMG], skipped: [], warnings: [] };
const REF = `sha256:${IMG.sha256}:${IMG.path}`;
const UP = "UPLOADid_0123456789";

function scripts(s: ReturnType<typeof slidesSetup>, insert: "ok" | "fail") {
  s.script("upload", [
    { tool: `${D}create_file`, input: { title: "chart.png", base64Content: REF, contentMimeType: "image/png", disableConversionToGoogleType: true }, response: textResponse({ id: UP }) },
    { tool: `${D}share_file`, input: { fileId: UP, role: "reader", permissionId: "anyoneWithLink" }, response: textResponse({ shareableLink: "x" }) },
  ]);
  s.script("insert", insert === "ok" ? [{ tool: `${S}update_presentation`, input: "FROM_PROMPT", response: textResponse({ replies: [] }) }] : []);
  s.script("trash", [{ tool: `${D}trash_file`, input: { fileId: UP }, response: textResponse({}) }]);
}

test("AC-6.1 an image is uploaded by file reference, shared anyone-with-link reader, put in the picture placeholder, then trashed", async () => {
  const s = slidesSetup();
  scripts(s, "ok");
  const run = startRun(s.env, T);
  run.copyId = C;
  const issues = await placeImages(run, validPlan(), DECK, DATA);
  assert.deepEqual(issues, []);
  assert.deepEqual(s.calls().map((c) => [c.phase, c.tool.split("__")[2], c.decision]), [
    ["upload", "create_file", "allow"], ["upload", "share_file", "allow"], ["insert", "update_presentation", "allow"], ["trash", "trash_file", "allow"],
  ]);
  const insert = s.calls()[2].input.requests as Record<string, Record<string, unknown>>[];
  const create = insert.find((r) => r.createImage)!.createImage;
  assert.equal((create.elementProperties as { pageObjectId: string }).pageObjectId, "qol_s02");
  assert.match(String(create.url), new RegExp(UP));
  assert.ok(insert.some((r) => r.deleteObject?.objectId === "qol_s02_picture"));
  const spec = JSON.parse(readFileSync(join(run.dir, readdirSync(run.dir).find((f) => f.startsWith("guard-upload-"))!), "utf8"));
  assert.deepEqual(spec.uploads, [REF]);
});

test("AC-6.1 when the insert fails the upload is still trashed and the image is an open issue", async () => {
  const s = slidesSetup();
  scripts(s, "fail");
  const run = startRun(s.env, T);
  run.copyId = C;
  const issues = await placeImages(run, validPlan(), DECK, DATA);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /chart\.png/);
  assert.ok(s.calls().some((c) => c.tool === `${D}trash_file` && c.input.fileId === UP && c.decision === "allow"));
});

test("AC-6.1 an upload that never happened is an open issue and nothing is inserted", async () => {
  const s = slidesSetup();
  const run = startRun(s.env, T);
  run.copyId = C;
  const issues = await placeImages(run, validPlan(), DECK, DATA);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /chart\.png/);
  assert.ok(!s.calls().some((c) => c.tool === `${S}update_presentation`));
});

test("AC-6.1 every upload of the run is trashed, also a repeated upload of the same file", async () => {
  const s = slidesSetup();
  scripts(s, "ok");
  const FIRST = "UPLOADfirst_0123456789";
  s.script("upload", [
    { tool: `${D}create_file`, input: { title: "chart.png", base64Content: REF, contentMimeType: "image/png", disableConversionToGoogleType: true }, response: textResponse({ id: FIRST }) },
    { tool: `${D}share_file`, input: { fileId: FIRST, role: "reader", permissionId: "anyoneWithLink" }, response: textResponse({ shareableLink: "x" }) },
    { tool: `${D}create_file`, input: { title: "chart.png", base64Content: REF, contentMimeType: "image/png", disableConversionToGoogleType: true }, response: textResponse({ id: UP }) },
    { tool: `${D}share_file`, input: { fileId: UP, role: "reader", permissionId: "anyoneWithLink" }, response: textResponse({ shareableLink: "x" }) },
  ]);
  const run = startRun(s.env, T);
  run.copyId = C;
  const issues = await placeImages(run, validPlan(), DECK, DATA);
  assert.equal(issues.length, 1);
  assert.match(issues[0], new RegExp(`still in Drive.*${FIRST}`));
});
