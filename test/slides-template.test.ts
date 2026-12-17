import { test } from "node:test";
import assert from "node:assert/strict";
import * as template from "../src/slides/template.ts";
import { slidesSetup, scriptCopyAndRead, D, S, T, C, LINK } from "./helpers/slides.ts";

test("AC-4.1 a Slides link gives the template id; any other link is a clear error", () => {
  assert.equal(template.templateIdFrom(LINK), T);
  for (const bad of ["https://docs.google.com/document/d/abcdefghijklmnop/edit", "https://example.com/presentation/d/abcdefghijklmnop", "not a link"]) {
    assert.throws(() => template.templateIdFrom(bad), /Google Slides link/);
  }
});

test("AC-4.2 the copy run may only copy and read metadata; the read run reads the copy; the catalogue lists layouts and placeholders", async () => {
  const s = slidesSetup();
  scriptCopyAndRead(s);
  const run = template.startRun(s.env, T);
  assert.equal(await template.copyTemplate(run, "Demo"), C);
  const allowed = s.argv(1)[s.argv(1).indexOf("--allowedTools") + 1].split(",").sort();
  assert.deepEqual(allowed, [`${D}copy_file`, `${D}get_file_metadata`]);
  const deck = await template.readCopy(run);
  assert.deepEqual(s.argv(2)[s.argv(2).indexOf("--allowedTools") + 1].split(",").sort(), [`${S}read_presentation`, `${S}read_slide_page`]);
  const reads = s.calls().filter((c) => c.tool === `${S}read_presentation`);
  assert.deepEqual(reads.map((c) => [c.input.presentationId, c.decision]), [[C, "allow"]]);
  assert.deepEqual(deck.layouts.map((l) => [l.objectId, l.name]), [["L_TITLE", "Title slide"], ["L_BODY", "Title and body"], ["L_PIC", "Picture with caption"]]);
  assert.deepEqual(deck.layouts[2].placeholders.map((p) => [p.type, p.index]), [["TITLE", 0], ["PICTURE", 0], ["BODY", 1]]);
  assert.deepEqual(deck.slides.map((x) => x.objectId), ["sample1", "sample2"]);
  assert.ok(!s.stdin(1).includes("\"structured_output\""));
});

test("AC-4.3 a copy id equal to the template id fails the run", async () => {
  const s = slidesSetup();
  scriptCopyAndRead(s, T);
  await assert.rejects(template.copyTemplate(template.startRun(s.env, T), "Demo"), /copy/);
});

test("AC-4.3 a copy run that made no copy fails the run", async () => {
  const s = slidesSetup();
  await assert.rejects(template.copyTemplate(template.startRun(s.env, T), "Demo"), /no copy/);
});
