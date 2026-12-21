// `ops-pc connections [--json] [--report]`: the Canvas and email personal agents of this OS user, one row per
// account label, with a local state (session file or refresh token, open incident). Never a token or cookie.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { paths } from "../src/common/paths.ts";
import { openStore } from "../src/common/store.ts";
import { secretStore } from "../src/common/secrets.ts";
import { canvasAccountsFile, canvasSettings, saveCanvasAccount } from "../src/canvas/settings.ts";
import { saveMailbox } from "../src/email/mailboxes.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));
const COOKIE = "cookie-value-zz9";
const REFRESH = "1//refresh-token-yy8";

async function setup() {
  const t = testEnv();
  const env = { ...t.env, OPS_PC_SECRET_STORE: "file" };
  await main(["device", "init"], captureIo(env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(env)!) });
  hubs.push(hub);
  setDevice(env, "dev-1", hub.url);
  saveCanvasAccount(env, "uni");
  const f = canvasSettings(env, "default").sessionFile;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify([{ name: "_normandy_session", value: COOKIE, domain: "canvas.example", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }]));
  saveMailbox(env, { label: "home", address: "h@z.example" });
  saveMailbox(env, { label: "work", address: "w@z.example" });
  secretStore(env).set("gmail:home", REFRESH);
  secretStore(env).set("gmail:work", REFRESH);
  const store = openStore(paths(env).dbFile);
  const at = new Date(Date.now() - 3600_000).toISOString();
  store.setState("canvas", "health:last_success_at", at);
  store.setState("email", "health:incident:home", JSON.stringify({ mailbox: "home", since: at, runs_failed: 1, error: "sign in again", error_class: "revoked_token", last_failed_at: at }));
  store.setState("email.work", "health:last_success_at", at);
  store.close();
  return { env, hub };
}

const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["connections", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};

test("--json lists each Canvas and email account with its state and account, and no secret", async () => {
  const { env } = await setup();
  const r = await run(env, "--json");
  assert.equal(r.rc, 0, r.err);
  const items = JSON.parse(r.out) as { name: string; kind: string; state: string; account: string | null }[];
  assert.deepEqual(items.map((i) => [i.name, i.kind, i.state, i.account]), [
    ["canvas:default", "personal_agent", "connected", "default"],
    ["canvas:uni", "personal_agent", "expired", "uni"],
    ["email:home", "personal_agent", "expired", "h@z.example"],
    ["email:work", "personal_agent", "connected", "w@z.example"],
  ]);
  for (const bad of [COOKIE, REFRESH, "_normandy_session"]) assert.ok(!r.out.includes(bad), bad);
});

test("--report sends one signed POST /d/v1/connections with source ops-pc; a hub error keeps exit 0 with one stderr line", async () => {
  const { env, hub } = await setup();
  const r = await run(env, "--report");
  assert.equal(r.rc, 0, r.err);
  const posts = hub.reports.filter((x) => x.path === "/d/v1/connections");
  assert.equal(posts.length, 1);
  const body = posts[0].body as { source: string; connections: { name: string }[] };
  assert.equal(body.source, "ops-pc");
  assert.deepEqual(body.connections.map((c) => c.name), ["canvas:default", "canvas:uni", "email:home", "email:work"]);
  assert.ok(!JSON.stringify(body).includes(COOKIE) && !JSON.stringify(body).includes(REFRESH));

  hub.reportStatus = 500;
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((s: string) => (lines.push(String(s)), true)) as typeof process.stderr.write;
  try {
    const r2 = await run(env, "--report");
    assert.equal(r2.rc, 0);
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(lines.filter((l) => /connections/.test(l)).length, 1);
});

test("--report with a damaged canvas-accounts.json still exits 0 with one stderr line and sends nothing", async () => {
  const { env, hub } = await setup();
  writeFileSync(canvasAccountsFile(env), "{not json");
  const r = await run(env, "--report");
  assert.equal(r.rc, 0);
  assert.match(r.err, /canvas-accounts\.json/);
  assert.equal(hub.reports.filter((x) => x.path === "/d/v1/connections").length, 0);
});

test("lane hub: --json prints [] and --report posts an empty list (clearing this device's ops-pc rows)", async () => {
  const { env, hub } = await setup();
  const cfg = join(paths(env).configDir, "config.json");
  writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), lane: "hub" }));
  const r = await run(env, "--json");
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), []);
  assert.equal((await run(env, "--report")).rc, 0);
  const posts = hub.reports.filter((x) => x.path === "/d/v1/connections");
  assert.deepEqual(posts.map((p) => p.body), [{ source: "ops-pc", connections: [] }]);
});
