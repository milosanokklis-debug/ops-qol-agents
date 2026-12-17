// The slides maker's tool-call guard: a Claude Code PreToolUse and PostToolUse hook for each connector run.
// PreToolUse allows a call only when it fits the phase's spec (docs/slides-connectors.md has the argument names);
// anything else, including input it cannot read, is denied. PostToolUse records each allowed call's response, so
// Node reads ids and page data from what the connector returned, not from what the model says.
// Usage (Claude Code runs it): node src/slides/guard.ts <spec.json>, hook JSON on stdin.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

export interface GuardSpec {
  phase: string;
  /** Full tool names, e.g. mcp__claude_ai_Google_Slides__update_presentation. */
  allow: string[];
  templateId: string;
  /** The only presentation the Slides tools may touch. */
  copyId?: string;
  /** requestsHash() of each update_presentation request list Node generated for this phase. */
  requestHashes?: string[];
  /** The create_file base64Content values (file references) Node allows. */
  uploads?: string[];
  /** Dry run: read_presentation may read the template. */
  readTemplate?: boolean;
  /** JSON lines: one per decision. */
  audit: string;
  /** JSON lines: {tool, input, response} for each allowed call that succeeded, shared by the run's phases. */
  results: string;
}

export interface ToolRecord {
  tool: string;
  input: Record<string, unknown>;
  response: unknown;
}

const canon = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`
  : JSON.stringify(v);

/** SHA-256 of the requests' canonical JSON (object keys sorted at every level). */
export const requestsHash = (requests: unknown): string => createHash("sha256").update(canon(requests)).digest("hex");

const short = (tool: string) => tool.slice(tool.lastIndexOf("__") + 2);

/** The first JSON object in an MCP tool response: the object itself, a JSON string, or text content blocks. */
export function responseObject(v: unknown): Record<string, unknown> | null {
  if (typeof v === "string") {
    try {
      return responseObject(JSON.parse(v));
    } catch {
      return null;
    }
  }
  if (Array.isArray(v)) {
    for (const item of v) {
      const o = responseObject(item);
      if (o) return o;
    }
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.type === "text" && typeof o.text === "string") return responseObject(o.text);
  if ("structuredContent" in o) return responseObject(o.structuredContent);
  if ("content" in o && Object.keys(o).every((k) => k === "content" || k === "isError")) return responseObject(o.content);
  return o;
}

export function readResults(file: string): ToolRecord[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as ToolRecord);
}

/** Ids of the files a tool (copy_file or create_file) created in this run, from the recorded responses. */
export function createdIds(results: ToolRecord[], tool: "copy_file" | "create_file"): string[] {
  return results.filter((r) => r.tool === tool).map((r) => responseObject(r.response)?.id).filter((id): id is string => typeof id === "string" && !!id);
}

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The arguments each tool may get; any other argument (another folder, a deprecated alias) is denied. */
const ARGS: Record<string, string[]> = {
  copy_file: ["fileId", "title"],
  get_file_metadata: ["fileId", "excludeContentSnippets"],
  read_presentation: ["presentationId", "fields"],
  read_slide_page: ["presentationId", "pageId", "fields"],
  read_slide_page_thumbnail: ["presentationId", "pageId", "thumbnailProperties"],
  update_presentation: ["presentationId", "requests"],
  create_file: ["title", "base64Content", "contentMimeType", "disableConversionToGoogleType"],
  share_file: ["fileId", "role", "permissionId"],
  trash_file: ["fileId"],
};

/** null = allow; else the reason to deny. */
export function decide(spec: GuardSpec, tool: string, input: unknown): string | null {
  // Claude Code answers a --json-schema call through this built-in tool; it only returns the answer.
  if (tool === "StructuredOutput") return null;
  if (!spec.allow.includes(tool)) return "tool not allowed in this phase";
  if (!input || typeof input !== "object" || Array.isArray(input)) return "input is not an object";
  const a = input as Record<string, unknown>;
  const name = short(tool);
  if (!ARGS[name]) return "tool has no guard rule";
  const extra = Object.keys(a).filter((k) => !ARGS[name].includes(k));
  if (extra.length) return `unexpected arguments: ${extra.join(", ")}`;
  const copy = spec.copyId && spec.copyId !== spec.templateId ? spec.copyId : null;
  const uploads = () => createdIds(readResults(spec.results), "create_file");
  switch (name) {
    case "copy_file":
      return a.fileId === spec.templateId ? null : "copy_file source is not the template";
    case "get_file_metadata":
      return str(a.fileId) && createdIds(readResults(spec.results), "copy_file").includes(a.fileId) ? null : "file not copied in this run";
    case "read_presentation":
      if (spec.readTemplate && a.presentationId === spec.templateId) return null;
      return copy && a.presentationId === copy ? null : "presentation is not the copy";
    case "read_slide_page":
    case "read_slide_page_thumbnail":
      return copy && a.presentationId === copy && str(a.pageId) ? null : "presentation is not the copy";
    case "update_presentation":
      if (!copy || a.presentationId !== copy) return "presentation is not the copy";
      if (!Array.isArray(a.requests)) return "requests missing";
      return spec.requestHashes?.includes(requestsHash(a.requests)) ? null : "requests differ from the generated ones";
    case "create_file":
      if (a.contentMimeType !== "image/png" && a.contentMimeType !== "image/jpeg") return "not a PNG or JPEG upload";
      return str(a.base64Content) && spec.uploads?.includes(a.base64Content) ? null : "upload is not one of the run's images";
    case "share_file":
      if (!str(a.fileId) || !uploads().includes(a.fileId)) return "file not uploaded in this run";
      return a.role === "reader" && a.permissionId === "anyoneWithLink" ? null : "share is not anyone-with-link reader";
    case "trash_file":
      return str(a.fileId) && uploads().includes(a.fileId) ? null : "file not uploaded in this run";
    default:
      return "tool has no guard rule";
  }
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The hook command for runModel's connector mode. `|| exit 2`: a guard that cannot even start blocks the call too. */
export const guardHook = (specFile: string) =>
  `${quote(process.execPath)} --no-warnings ${quote(import.meta.filename)} ${quote(specFile)} || exit 2`;

interface HookInput {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
}

/** Runs one hook event; returns what to print on stdout (PreToolUse deny JSON, or nothing). */
export function handle(spec: GuardSpec, h: HookInput): string {
  const tool = typeof h.tool_name === "string" ? h.tool_name : "";
  const a = (h.tool_input && typeof h.tool_input === "object" ? h.tool_input : {}) as Record<string, unknown>;
  const ids = { presentationId: a.presentationId, fileId: a.fileId };
  const log = (o: object) => appendFileSync(spec.audit, JSON.stringify({ at: new Date().toISOString(), phase: spec.phase, tool, ...ids, ...o }) + "\n", { mode: 0o600 });
  if (h.hook_event_name === "PostToolUse") {
    if (!spec.allow.includes(tool)) return "";
    appendFileSync(spec.results, JSON.stringify({ tool: short(tool), input: a, response: h.tool_response ?? null }) + "\n", { mode: 0o600 });
    log({ event: "PostToolUse" });
    return "";
  }
  if (h.hook_event_name !== "PreToolUse") throw new Error("unexpected hook event");
  const reason = decide(spec, tool, h.tool_input);
  const hash = Array.isArray(a.requests) ? { requestsHash: requestsHash(a.requests) } : {};
  const denied = reason ? { reason, input: h.tool_input ?? null } : {};
  log({ event: "PreToolUse", decision: reason ? "deny" : "allow", ...denied, ...hash });
  if (!reason) return "";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `slides guard: ${reason}` } });
}

if (import.meta.main) {
  try {
    const spec = JSON.parse(readFileSync(process.argv[2], "utf8")) as GuardSpec;
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    const out = handle(spec, JSON.parse(Buffer.concat(chunks).toString("utf8")) as HookInput);
    if (out) process.stdout.write(out + "\n");
  } catch (e) {
    // Exit 2 blocks the call; any other failure exit would let it through.
    process.stderr.write(`slides guard: ${(e as Error).message}\n`);
    process.exit(2);
  }
}
