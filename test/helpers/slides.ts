// Fake claude set-up for the slides maker: scripted connector calls per phase and the presentations they return.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { testEnv } from "./env.ts";

export const D = "mcp__claude_ai_Google_Drive__";
export const S = "mcp__claude_ai_Google_Slides__";
export const T = "TEMPLATEid_0123456789abcdef";
export const C = "COPYid_0123456789abcdef";
export const LINK = `https://docs.google.com/presentation/d/${T}/edit#slide=id.p`;

const ph = (objectId: string, type: string, index = 0) => ({
  objectId,
  size: { width: { magnitude: 8000000, unit: "EMU" }, height: { magnitude: 3000000, unit: "EMU" } },
  transform: { scaleX: 1, scaleY: 1, translateX: 500000, translateY: 1500000, unit: "EMU" },
  shape: { shapeType: "TEXT_BOX", placeholder: { type, index } },
});

/** A template copy with 3 layouts and 2 sample slides, as read_presentation returns it (JSON in a text block). */
export function presentation(slides: { objectId: string; notesId?: string }[] = [{ objectId: "sample1" }, { objectId: "sample2" }]) {
  return {
    presentationId: C,
    layouts: [
      { objectId: "L_TITLE", layoutProperties: { name: "TITLE", displayName: "Title slide" }, pageElements: [ph("lt_t", "CENTERED_TITLE"), ph("lt_s", "SUBTITLE")] },
      { objectId: "L_BODY", layoutProperties: { name: "TITLE_AND_BODY", displayName: "Title and body" }, pageElements: [ph("lb_t", "TITLE"), ph("lb_b", "BODY")] },
      { objectId: "L_PIC", layoutProperties: { name: "CAPTION", displayName: "Picture with caption" }, pageElements: [ph("lp_t", "TITLE"), ph("lp_p", "PICTURE"), ph("lp_b", "BODY", 1)] },
    ],
    slides: slides.map((s) => ({ objectId: s.objectId, slideProperties: { notesPage: { notesProperties: { speakerNotesObjectId: s.notesId ?? `${s.objectId}_notes` } } } })),
  };
}

export const textResponse = (o: unknown) => [{ type: "text", text: JSON.stringify(o) }];

export function slidesSetup() {
  const t = testEnv();
  const dir = join(t.root, "claude");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "reply.json"), JSON.stringify({ done: true }));
  const env = { ...t.env, FAKE_CLAUDE_DIR: dir, FAKE_NODE: process.execPath };
  return {
    t,
    dir,
    env,
    script: (key: string | number, steps: { tool: string; input: unknown; response?: unknown }[]) => writeFileSync(join(dir, `script-${key}.json`), JSON.stringify(steps)),
    reply: (key: string | number, o: unknown) => writeFileSync(join(dir, `reply-${key}.json`), JSON.stringify(o)),
    calls: (): { n: number; phase: string; tool: string; input: Record<string, unknown>; decision: string }[] =>
      existsSync(join(dir, "calls.jsonl")) ? readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [],
    argv: (n: number) => readFileSync(join(dir, `argv-${n}`), "utf8").trim().split("\n"),
    stdin: (n: number) => readFileSync(join(dir, `stdin-${n}`), "utf8"),
    count: () => Number(readFileSync(join(dir, "count"), "utf8")),
  };
}

/** The usual copy and read scripts: copy_file returns C, read_presentation returns `presentation()`. */
export function scriptCopyAndRead(s: ReturnType<typeof slidesSetup>, copyId = C) {
  s.script("copy", [{ tool: `${D}copy_file`, input: { fileId: T, title: "Demo" }, response: textResponse({ id: copyId, name: "Demo" }) }]);
  s.script("read", [{ tool: `${S}read_presentation`, input: { presentationId: copyId }, response: textResponse(presentation()) }]);
}
