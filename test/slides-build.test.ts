import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRequests, applyRequests } from "../src/slides/build.ts";
import { requestsHash } from "../src/slides/guard.ts";
import { startRun } from "../src/slides/template.ts";
import { slidesSetup, presentation, S, T, C } from "./helpers/slides.ts";
import { validPlan } from "./slides-plan.test.ts";
import type { Deck } from "../src/slides/template.ts";

const DECK: Deck = {
  layouts: presentation().layouts.map((l) => ({
    objectId: l.objectId,
    name: l.layoutProperties.displayName,
    placeholders: l.pageElements.map((e) => ({ type: e.shape.placeholder.type, index: e.shape.placeholder.index, objectId: e.objectId, size: e.size, transform: e.transform })),
  })),
  slides: [{ objectId: "sample1" }, { objectId: "sample2" }],
};
const DATA = { text: "", tables: [{ name: "results.csv", rows: [["Run", "Speed"], ["A", "40"]] }], images: [], skipped: [], warnings: [] };

type Req = Record<string, Record<string, unknown>>;

test("AC-5.3 requests: createSlide with the planned layout and placeholder mappings, text into placeholders, a table, sample slides deleted", () => {
  const plan = validPlan();
  const reqs = buildRequests(plan, DECK, DATA) as Req[];
  const creates = reqs.filter((r) => r.createSlide).map((r) => r.createSlide);
  assert.equal(creates.length, plan.slides.length);
  assert.deepEqual(creates.map((c) => (c.slideLayoutReference as { layoutId: string }).layoutId), plan.slides.map((s) => s.layout));
  assert.deepEqual(creates[0].placeholderIdMappings, [
    { layoutPlaceholder: { type: "CENTERED_TITLE", index: 0 }, objectId: "qol_s01_title" },
    { layoutPlaceholder: { type: "SUBTITLE", index: 0 }, objectId: "qol_s01_subtitle" },
  ]);
  const text = (id: string) => reqs.find((r) => r.insertText?.objectId === id)?.insertText.text;
  assert.equal(text("qol_s01_title"), "Solar car");
  assert.equal(text("qol_s01_subtitle"), "Team four");
  assert.equal(text("qol_s04_body"), "One short bullet\nAnother one");
  const table = reqs.find((r) => r.createTable)!.createTable;
  assert.deepEqual([table.rows, table.columns, (table.elementProperties as { pageObjectId: string }).pageObjectId], [2, 2, "qol_s03"]);
  assert.ok(reqs.some((r) => r.insertText?.objectId === table.objectId && JSON.stringify(r.insertText.cellLocation) === JSON.stringify({ rowIndex: 1, columnIndex: 1 }) && r.insertText.text === "40"));
  assert.ok(reqs.some((r) => r.deleteObject?.objectId === "qol_s03_body"), "the body placeholder under the table goes");
  assert.deepEqual(reqs.filter((r) => r.deleteObject && String(r.deleteObject.objectId).startsWith("sample")).map((r) => r.deleteObject.objectId), ["sample1", "sample2"]);
  assert.ok(reqs.findIndex((r) => r.deleteObject?.objectId === "sample1") > reqs.findLastIndex((r) => r.createSlide), "samples go after the new slides exist");
  assert.ok(!reqs.some((r) => r.createShape || r.updateTextStyle), "no free text boxes or new styles");
});

test("AC-5.4 the build run may only update the copy with exactly those requests", async () => {
  const s = slidesSetup();
  const run = startRun(s.env, T);
  run.copyId = C;
  const reqs = buildRequests(validPlan(), DECK, DATA);
  s.script("build", [{ tool: `${S}update_presentation`, input: "FROM_PROMPT", response: { replies: [] } }]);
  await applyRequests(run, "build", reqs);
  const spec = JSON.parse(readFileSync(join(run.dir, readdirSync(run.dir).find((f) => f.startsWith("guard-build-"))!), "utf8"));
  assert.equal(spec.copyId, C);
  assert.deepEqual(spec.requestHashes, [requestsHash(reqs)]);
  assert.deepEqual(spec.allow, [`${S}update_presentation`]);
  const argv = s.argv(1);
  assert.equal(argv[argv.indexOf("--allowedTools") + 1], `${S}update_presentation`);
  assert.deepEqual(s.calls().map((c) => [c.tool, c.input.presentationId, c.decision]), [[`${S}update_presentation`, C, "allow"]]);
});

test("AC-5.4 a build run whose update was denied or never made fails", async () => {
  const s = slidesSetup();
  const run = startRun(s.env, T);
  run.copyId = C;
  s.script("build", [{ tool: `${S}update_presentation`, input: { presentationId: C, requests: [{ deleteObject: { objectId: "x" } }] }, response: {} }]);
  await assert.rejects(applyRequests(run, "build", buildRequests(validPlan(), DECK, DATA)), /not applied/);
});

test("AC-5.3 a built slide with notes but no notes placeholder in the read-back is reported, not dropped", async () => {
  const { notesRequests } = await import("../src/slides/build.ts");
  const plan = validPlan();
  const built: Deck = { layouts: DECK.layouts, slides: plan.slides.map((_, i) => ({ objectId: `qol_s${String(i + 1).padStart(2, "0")}`, notesId: i === 2 ? undefined : `n${i}` })) };
  const r = notesRequests(plan, built);
  assert.deepEqual(r.missing, [3]);
  assert.equal(r.requests.length, plan.slides.filter((s) => s.notes.trim()).length - 1);
});
