// Plays scripted connector tool calls for the fake claude: each call goes through the run's real guard hook
// (the PreToolUse and PostToolUse command from --settings), as Claude Code would run it.
// Script: $FAKE_CLAUDE_DIR/script-<phase>.json, else script-<n>.json: [{tool, input, response}]. The phase is read from
// the guard spec's file name (guard-<phase>-<k>.json). An input of "FROM_PROMPT" takes the next
// <<<tool-input>>> ... <<<end-tool-input>>> block of the prompt. Each call is logged to calls.jsonl.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const [dir, n, settingsJson, stdinFile] = process.argv.slice(2);
const command: string = JSON.parse(settingsJson).hooks.PreToolUse[0].hooks[0].command;
const phase = /guard-([a-z]+)-\d+\.json/.exec(command)?.[1] ?? "";
const file = [join(dir, `script-${phase}.json`), join(dir, `script-${n}.json`)].find(existsSync);
if (file) {
  const stdin = readFileSync(stdinFile, "utf8");
  let prompt = stdin;
  try {
    prompt = JSON.parse(stdin.trim().split("\n")[0]).message.content[0].text;
  } catch {
    // plain-text prompt
  }
  const blocks = [...prompt.matchAll(/<<<tool-input>>>\n([\s\S]*?)\n<<<end-tool-input>>>/g)].map((m) => JSON.parse(m[1]));
  const hook = (event: object) => {
    const r = spawnSync("bash", ["-c", command], { input: JSON.stringify(event), encoding: "utf8" });
    const out = r.stdout.trim() ? JSON.parse(r.stdout) : {};
    return r.status === 2 || out?.hookSpecificOutput?.permissionDecision === "deny" ? "deny" : r.status === 0 ? "allow" : `error ${r.status}`;
  };
  for (const step of JSON.parse(readFileSync(file, "utf8")) as { tool: string; input: unknown; response: unknown }[]) {
    const input = step.input === "FROM_PROMPT" ? blocks.shift() : step.input;
    const decision = hook({ hook_event_name: "PreToolUse", tool_name: step.tool, tool_input: input });
    if (decision === "allow") hook({ hook_event_name: "PostToolUse", tool_name: step.tool, tool_input: input, tool_response: step.response });
    appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({ n: Number(n), phase, tool: step.tool, input, decision }) + "\n");
  }
}
