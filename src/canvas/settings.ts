// Canvas settings: the school's Canvas address, the Chrome profile and session of each account label, which browser.
// The label list is a 0600 JSON file in the config dir; `default` keeps the paths from before labels existed.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths, type Env } from "../common/paths.ts";
import { validLabel } from "../email/mailboxes.ts";

export const DEFAULT_CANVAS_URL = "https://champlain.instructure.com";
export const DEFAULT_LABEL = "default";
export const DEFAULT_GOTO_TIMEOUT_MS = 30_000;

function checkLabel(label: string): void {
  if (!validLabel(label)) throw new Error(`bad Canvas account label "${label}": use letters, digits, - and _ (at most 32)`);
}

/** `canvasUrl` comes from the agent settings (OPS_PC_CANVAS_URL, the hub, the cache or the default). */
export function canvasSettings(env: Env, label = DEFAULT_LABEL, canvasUrl = env.OPS_PC_CANVAS_URL || DEFAULT_CANVAS_URL) {
  checkLabel(label);
  const { stateDir } = paths(env);
  const gotoTimeout = Number(env.OPS_PC_CANVAS_GOTO_TIMEOUT_MS);
  const def = label === DEFAULT_LABEL;
  return {
    label,
    /** Feed health name: `canvas` for the default label, `canvas.<label>` for others (like `email.<label>`). */
    feed: def ? ("canvas" as const) : (`canvas.${label.toLowerCase()}` as const),
    canvasUrl: canvasUrl.replace(/\/+$/, ""),
    profileDir: def ? env.OPS_PC_CANVAS_PROFILE || join(stateDir, "chrome-canvas") : join(stateDir, `chrome-canvas.${label}`),
    /** Canvas session cookies (Chrome drops session cookies on close). Mode 0600, outside the repo. */
    sessionFile: join(stateDir, def ? "canvas-session.json" : `canvas-session.${label}.json`),
    channel: env.OPS_PC_BROWSER_CHANNEL || "chrome",
    gotoTimeoutMs: Number.isFinite(gotoTimeout) && gotoTimeout > 0 ? gotoTimeout : DEFAULT_GOTO_TIMEOUT_MS,
    /** For due dates that carry no zone. */
    timeZone: env.OPS_PC_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function canvasAccountsFile(env: Env): string {
  return join(paths(env).configDir, "canvas-accounts.json");
}

/** The account labels, in sign-in order; `default` alone when no other label was ever signed in. */
export function listCanvasAccounts(env: Env): string[] {
  const f = canvasAccountsFile(env);
  if (!existsSync(f)) return [DEFAULT_LABEL];
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(f, "utf8"));
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) throw new Error(`${f} is damaged: remove it and sign in again with ops-pc canvas login <label>`);
  return list.filter((l): l is string => typeof l === "string" && validLabel(l));
}

/** Adds the label (after `default`, which keeps running) when it is new. */
export function saveCanvasAccount(env: Env, label: string): void {
  checkLabel(label);
  const list = listCanvasAccounts(env);
  if (list.includes(label)) return;
  list.push(label);
  mkdirSync(paths(env).configDir, { recursive: true, mode: 0o700 });
  const f = canvasAccountsFile(env);
  const tmp = f + ".tmp";
  writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
}
