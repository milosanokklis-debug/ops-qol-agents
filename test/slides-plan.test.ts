import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, planDeck, type Plan } from "../src/slides/plan.ts";
import { slidesSetup, presentation } from "./helpers/slides.ts";
import type { Deck } from "../src/slides/template.ts";
import type { ProjectData } from "../src/slides/data.ts";

export const DECK: Deck = {
  layouts: presentation().layouts.map((l) => ({
    objectId: l.objectId,
    name: l.layoutProperties.displayName,
    placeholders: l.pageElements.map((e) => ({ type: e.shape.placeholder.type, index: e.shape.placeholder.index, objectId: e.objectId, size: e.size, transform: e.transform })),
  })),
  slides: [{ objectId: "sample1" }, { objectId: "sample2" }],
};
const DATA: ProjectData = {
  text: "## project.md\nSolar car",
  tables: [{ name: "results.csv", rows: [["Run", "Speed"], ["A", "40"]] }],
  images: [{ name: "chart.png", path: "/d/chart.png", mime: "image/png", bytes: 10, sha256: "a".repeat(64) }],
  skipped: [],
  warnings: [],
};
const NOTES = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");

export function validPlan(n = 8): Plan {
  const content: Plan["slides"] = Array.from({ length: n - 2 }, (_, i) => ({ kind: "content", layout: "L_BODY", title: `Point ${i + 1}`, subtitle: "", bullets: ["One short bullet", "Another one"], notes: NOTES, image: null, table: null }));
  content[0] = { ...content[0], layout: "L_PIC", image: "chart.png", bullets: ["Caption here"] };
  content[1] = { ...content[1], bullets: [], table: "results.csv" };
  return {
    title: "Solar car",
    slides: [
      { kind: "title", layout: "L_TITLE", title: "Solar car", subtitle: "Team four", bullets: [], notes: "", image: null, table: null },
      ...content,
      { kind: "closing", layout: "L_BODY", title: "Summary", subtitle: "", bullets: ["We built it"], notes: NOTES, image: null, table: null },
    ],
  } as Plan;
}

const ctx = { deck: DECK, data: DATA };

test("AC-5.1 a valid plan passes", () => {
  assert.deepEqual(validatePlan(validPlan(), ctx), validPlan());
  assert.ok(validatePlan(validPlan(10), { ...ctx, slides: 10 }));
});

test("AC-5.1 plans that break the deck rules are rejected", () => {
  const bad: [string, (p: Plan) => void, number?][] = [
    ["unknown layout", (p) => (p.slides[2].layout = "L_NOPE")],
    ["bullets on a layout without a body placeholder", (p) => (p.slides[0].bullets = ["x"])],
    ["subtitle on a layout without one", (p) => (p.slides[3].subtitle = "x")],
    ["title over 10 words", (p) => (p.slides[3].title = "one two three four five six seven eight nine ten eleven")],
    ["empty title", (p) => (p.slides[3].title = " ")],
    ["7 bullets", (p) => (p.slides[3].bullets = ["a", "b", "c", "d", "e", "f", "g"])],
    ["bullet over 15 words", (p) => (p.slides[3].bullets = [Array(16).fill("w").join(" ")])],
    ["missing notes", (p) => (p.slides[3].notes = "")],
    ["notes under 60 words", (p) => (p.slides[3].notes = "too short")],
    ["notes over 150 words", (p) => (p.slides[3].notes = Array(151).fill("w").join(" "))],
    ["image not in the folder", (p) => (p.slides[1].image = "other.png")],
    ["table not in the folder", (p) => (p.slides[2].table = "other.csv")],
    ["image and bullets in one body", (p) => { p.slides[3].image = "chart.png"; }],
    ["first slide not a title", (p) => (p.slides[0].kind = "content")],
    ["last slide not closing", (p) => (p.slides[p.slides.length - 1].kind = "content")],
    ["wrong --slides count", () => {}, 9],
    ["under 8 slides", (p) => p.slides.splice(2, 1)],
  ];
  for (const [name, change, slides] of bad) {
    const p = validPlan();
    change(p);
    assert.throws(() => validatePlan(p, { ...ctx, slides }), Error, name);
  }
  const big = validPlan(16);
  assert.throws(() => validatePlan(big, ctx), Error, "over 15 slides");
});

test("AC-5.2 the plan call is a tool-less slides call; an invalid plan gets one retry", async () => {
  const s = slidesSetup();
  s.reply(1, { ...validPlan(), slides: [] });
  s.reply(2, validPlan());
  assert.deepEqual(await planDeck({ ...ctx, env: s.env }), validPlan());
  const argv = s.argv(1);
  assert.equal(argv[argv.indexOf("--tools") + 1], "");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(!argv.includes("--allowedTools") && !argv.includes("--settings"));
  assert.match(s.stdin(1), /Solar car/);
});

test("AC-5.2 two invalid plans fail the run", async () => {
  const s = slidesSetup();
  s.reply(1, { title: "x", slides: [] });
  s.reply(2, { title: "x", slides: [] });
  await assert.rejects(planDeck({ ...ctx, env: s.env }), /plan/);
  assert.equal(s.count(), 2);
});
