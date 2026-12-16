import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURE = join(import.meta.dirname, "fixtures", "slides-connector-tools.json");
const D = "mcp__claude_ai_Google_Drive__";
const S = "mcp__claude_ai_Google_Slides__";

type Schema = { properties: Record<string, unknown>; required?: string[] };

test("AC-1.1 the fixture has an input schema for each allowed tool, with the id, requests and share argument names", () => {
  const { tools } = JSON.parse(readFileSync(FIXTURE, "utf8")) as { tools: Record<string, Schema> };
  const want: Record<string, string[]> = {
    [`${D}copy_file`]: ["fileId", "title"],
    [`${D}get_file_metadata`]: ["fileId"],
    [`${D}create_file`]: ["title", "base64Content", "contentMimeType"],
    [`${D}share_file`]: ["fileId", "role", "permissionId"],
    [`${D}trash_file`]: ["fileId"],
    [`${S}read_presentation`]: ["presentationId"],
    [`${S}read_slide_page`]: ["presentationId", "pageId"],
    [`${S}read_slide_page_thumbnail`]: ["presentationId", "pageId"],
    [`${S}update_presentation`]: ["presentationId", "requests"],
  };
  assert.deepEqual(Object.keys(tools).sort(), Object.keys(want).sort());
  for (const [name, args] of Object.entries(want)) {
    for (const a of args) assert.ok(a in tools[name].properties, `${name} has ${a}`);
  }
  assert.equal((tools[`${S}update_presentation`].properties.requests as { type: string }).type, "array");
});
