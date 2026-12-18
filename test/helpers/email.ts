// Two signed-in mailboxes (school, personal) against fake Google and a fake hub, for the email run tests.
import { after } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskInput } from "@ops-hub/client";
import { main } from "../../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../../src/common/device.ts";
import { openStore } from "../../src/common/store.ts";
import { secretStore } from "../../src/common/secrets.ts";
import { saveMailbox } from "../../src/email/mailboxes.ts";
import { startFakeHub, type FakeHub } from "./fake-hub.ts";
import { startFakeGoogle, CLIENT_ID, CLIENT_SECRET, type FakeGoogle } from "./fake-google.ts";
import { testEnv, captureIo } from "./env.ts";

const DAY = 86_400_000;
export const SUBJ = "SUBJ-SENTINEL question about homework";
export const SENDER = "Teacher One <sender-sentinel@example.test>";
export const LEAKS = ["SUBJ-SENTINEL", "sender-sentinel", "SNIPPET-SENTINEL"];

const REPLY = {
  threads: [
    { id: "t-msg", class: "reply_owed", important: true, due_at: null },
    { id: "t-inv", class: "invite", important: true, due_at: "2026-12-02T15:00:00Z", event: { start_at: "2026-12-02T15:00:00Z", end_at: "2026-12-02T16:00:00Z" } },
    { id: "t-p1", class: "deadline", important: false, due_at: "2026-12-05T05:00:00Z" },
  ],
};

const closers: (() => Promise<void>)[] = [];
after(() => Promise.allSettled(closers.map((c) => c())));

export interface Ctx {
  g: FakeGoogle;
  hub: FakeHub;
  env: Record<string, string | undefined>;
}

export async function setup(): Promise<Ctx> {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  let n = 0;
  hub.route = (m, p, b) => (m === "POST" && p === "/d/v1/proposals" ? [201, { id: `prop-${++n}`, state: "pending", ...(b as object) }] : null);
  setDevice(t.env, "dev-1", hub.url);
  const g = await startFakeGoogle();
  closers.push(hub.close, g.close);
  const now = Date.now();
  g.gmail = {
    school: [
      { id: "t-msg", messages: [{ id: "m1", at: now - DAY, from: SENDER, subject: SUBJ, snippet: "SNIPPET-SENTINEL by Friday" }] },
      { id: "t-inv", messages: [{ id: "m2", at: now - DAY, from: "Club <club@example.test>", subject: "Club meeting Wednesday 10am" }] },
    ],
    personal: [{ id: "t-p1", messages: [{ id: "m3", at: now - DAY, from: "Office <office@example.test>", subject: "Form due" }] }],
  };
  g.accounts.set("1//RT-school", "school");
  g.accounts.set("1//RT-personal", "personal");
  const claudeDir = join(t.root, "claude");
  mkdirSync(claudeDir);
  writeFileSync(join(claudeDir, "reply.json"), JSON.stringify(REPLY));
  const env = { ...t.env, ...g.env, OPS_PC_GMAIL_URL: g.gmailUrl, FAKE_CLAUDE_DIR: claudeDir, OPS_PC_EMAIL_RETRY_BASE_MS: "0" };
  const s = secretStore(env);
  s.set("google-client", JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET }));
  s.set("gmail:school", "1//RT-school");
  s.set("gmail:personal", "1//RT-personal");
  saveMailbox(env, { label: "school", address: "school@example.test" });
  saveMailbox(env, { label: "personal", address: "personal@example.test" });
  return { g, hub, env };
}

export async function run(env: Record<string, string | undefined>, ...args: string[]) {
  const io = captureIo(env);
  const rc = await main(["email", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
}

export function db<T>(c: Ctx, f: (s: ReturnType<typeof openStore>) => T): T {
  const s = openStore(join(c.env.OPS_PC_HOME!, "state", "state.db"));
  try {
    return f(s);
  } finally {
    s.close();
  }
}

/** Every feed-health upsert the hub received, in order. */
export const healthCalls = (c: Ctx): TaskInput[] => c.hub.calls.filter((t) => t.source_id.startsWith("feed-health:"));
/** The latest version of each feed-health task the hub holds. */
export const healthTasks = (c: Ctx): TaskInput[] => [...c.hub.tasks.values()].filter((t) => t.source_id.startsWith("feed-health:"));
export const proposals = (c: Ctx) => c.hub.requests.filter((r) => r.method === "POST" && r.path === "/d/v1/proposals");
