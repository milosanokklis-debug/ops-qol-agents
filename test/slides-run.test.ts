import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { paths } from "../src/common/paths.ts";
import { captureIo } from "./helpers/env.ts";
import { slidesSetup, scriptCopyAndRead, presentation, textResponse, D, S, T, C, LINK } from "./helpers/slides.ts";
import { validPlan } from "./slides-plan.test.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
const fakeFetch = (async () => new Response(PNG, { status: 200 })) as unknown as typeof fetch;

function project(root: string) {
  const dir = join(root, "data");
  mkdirSync(dir);
  writeFileSync(join(dir, "project.md"), "# Solar car\nWe built a solar car.");
  writeFileSync(join(dir, "results.csv"), "Run,Speed\nA,40\n");
  return dir;
}

function scriptAll(s: ReturnType<typeof slidesSetup>, plan = validPlan()) {
  scriptCopyAndRead(s);
  const built = plan.slides.map((_, i) => ({ objectId: `qol_s${String(i + 1).padStart(2, "0")}` }));
  s.script("build", [{ tool: `${S}update_presentation`, input: "FROM_PROMPT", response: textResponse({ replies: [] }) }]);
  s.script("readback", [{ tool: `${S}read_presentation`, input: { presentationId: C }, response: textResponse(presentation(built)) }]);
  s.script("notes", [{ tool: `${S}update_presentation`, input: "FROM_PROMPT", response: textResponse({ replies: [] }) }]);
  s.script("thumbs", built.map((b) => ({ tool: `${S}read_slide_page_thumbnail`, input: { presentationId: C, pageId: b.objectId }, response: textResponse({ contentUrl: `https://lh3.googleusercontent.com/${b.objectId}` }) })));
  // Plan (call 3), then the review (call 8) sees no problem.
  s.reply(3, { ...plan, slides: plan.slides.map((x) => ({ ...x, image: null })) });
  s.reply(8, { issues: [] });
}

test("AC-7.1 slides make prints the new deck's link last, writes a run record, and never touches the template", async () => {
  const s = slidesSetup();
  scriptAll(s);
  const io = captureIo(s.env, { fetch: fakeFetch });
  const rc = await main(["slides", "make", "--template", LINK, "--data", project(s.t.root), "--title", "Demo"], io);
  assert.equal(rc, 0, io.errors.join("\n"));
  assert.equal(io.lines.at(-1), `https://docs.google.com/presentation/d/${C}/edit`);
  const base = join(paths(s.env).stateDir, "slides");
  const [runDir] = readdirSync(base);
  const record = JSON.parse(readFileSync(join(base, runDir, "run.json"), "utf8"));
  assert.equal(record.template_id, T);
  assert.equal(record.copy_id, C);
  assert.equal(record.slide_count, validPlan().slides.length);
  assert.deepEqual(record.open_issues, []);
  const audit = readFileSync(record.guard_audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(audit.length > 0);
  for (const a of audit) {
    if (a.presentationId === T || a.fileId === T) assert.equal(a.tool, `${D}copy_file`, JSON.stringify(a));
  }
  assert.ok(s.calls().every((c) => c.decision === "allow"), JSON.stringify(s.calls().filter((c) => c.decision !== "allow")));
  assert.ok(s.calls().some((c) => c.phase === "notes"));
  const copy = s.calls().find((c) => c.tool === `${D}copy_file`)!;
  assert.deepEqual(copy.input, { fileId: T, title: "Demo" });
});

test("AC-7.2 --dry-run prints the plan and runs no write tool", async () => {
  const s = slidesSetup();
  s.script("dryread", [{ tool: `${S}read_presentation`, input: { presentationId: T }, response: textResponse(presentation()) }]);
  s.reply(2, { ...validPlan(), slides: validPlan().slides.map((x) => ({ ...x, image: null })) });
  const io = captureIo(s.env, { fetch: fakeFetch });
  const rc = await main(["slides", "make", "--template", LINK, "--data", project(s.t.root), "--dry-run"], io);
  assert.equal(rc, 0, io.errors.join("\n"));
  assert.ok(io.lines.join("\n").includes("Point 1"));
  assert.deepEqual(s.calls().map((c) => [c.tool, c.decision]), [[`${S}read_presentation`, "allow"]]);
  assert.equal(s.count(), 2);
});

test("AC-7.3 connectors missing: exit 1 with the sign-in and connect steps", async () => {
  const s = slidesSetup();
  scriptAll(s);
  const io = captureIo({ ...s.env, FAKE_CLAUDE_CONNECTORS: "missing" }, { fetch: fakeFetch });
  const rc = await main(["slides", "make", "--template", LINK, "--data", project(s.t.root)], io);
  assert.equal(rc, 1);
  const err = io.errors.join("\n");
  assert.match(err, /claude\.ai account/);
  assert.match(err, /claude\.ai\/customize\/connectors/);
  assert.match(err, /Google Drive and Google Slides/);
  assert.equal(s.calls().length, 0);
});

test("AC-7.4 a link that is not a Slides link exits 1 with a clear error and no claude run", async () => {
  const s = slidesSetup();
  const io = captureIo(s.env);
  const rc = await main(["slides", "make", "--template", "https://docs.google.com/document/d/abcdefghijklmnop/edit", "--data", project(s.t.root)], io);
  assert.equal(rc, 1);
  assert.match(io.errors.join("\n"), /Google Slides link/);
});

test("AC-7.4 usage: make without --template or --data exits 2", async () => {
  const s = slidesSetup();
  const io = captureIo(s.env);
  assert.equal(await main(["slides", "make", "--data", "x"], io), 2);
  assert.equal(await main(["slides", "make", "--template", LINK, "--data", "x", "--slides", "two"], io), 2);
});
