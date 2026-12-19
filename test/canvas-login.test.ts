import { test, after } from "node:test";
import assert from "node:assert/strict";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, setDevice } from "../src/common/device.ts";
import { listCanvasAccounts } from "../src/canvas/settings.ts";
import { startFakeCanvas } from "./helpers/fake-canvas.ts";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub.ts";
import { readerChannel } from "./helpers/browser.ts";
import { testEnv, captureIo } from "./helpers/env.ts";
import { join } from "node:path";

const fc = await startFakeCanvas({ cards: [], groups: {}, submissions: {} });
after(() => fc.close());
const hubs: FakeHub[] = [];
after(() => Promise.allSettled(hubs.map((h) => h.close())));

async function setup(canvasUrl: string) {
  const t = testEnv();
  await main(["device", "init"], captureIo(t.env));
  const hub = await startFakeHub({ id: "dev-1", publicKey: await publicKeyOf(loadPrivateKey(t.env)!) });
  hubs.push(hub);
  setDevice(t.env, "dev-1", hub.url);
  hub.route = (method, path) => (method === "POST" && /^\/d\/v1\/pc-agents\/runs\/[^/]+\/result$/.test(path) ? [200, { state: "done" }] : null);
  const env = { ...t.env, OPS_PC_CANVAS_URL: canvasUrl, OPS_PC_BROWSER_CHANNEL: readerChannel(), OPS_PC_CANVAS_PROFILE: join(t.root, "profile"), OPS_PC_LOGIN_HEADLESS: "1" };
  return { hub, env };
}

const login = async (env: Record<string, string | undefined>, ...args: string[]) => {
  const io = captureIo(env);
  const rc = await main(["canvas", "login", ...args], io);
  return { rc, out: io.lines.join("\n"), err: io.errors.join("\n") };
};
const results = (hub: FakeHub, id: string) => hub.requests.filter((r) => r.method === "POST" && r.path === `/d/v1/pc-agents/runs/${id}/result`).map((r) => r.body);
const connectionReports = (hub: FakeHub) => hub.reports.filter((r) => r.path === "/d/v1/connections");
const noSecrets = (hub: FakeHub) => {
  const sent = JSON.stringify([hub.requests, hub.reports]);
  assert.ok(!/fake-session|fake-log|_normandy_session|password/i.test(sent), sent);
};

test("v3.74: login --request that saves a session posts ok true signed in and one connections report", async () => {
  fc.mode = "signed-in";
  const { hub, env } = await setup(`${fc.url}/set-session`);
  const r = await login(env, "school2", "--request", "r1", "--timeout-min", "0.05");
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(results(hub, "r1"), [{ ok: true, note: "signed in" }]);
  assert.equal(connectionReports(hub).length, 1);
  assert.ok(listCanvasAccounts(env).includes("school2"));
  noSecrets(hub);
});

test("v3.74: login --request with nobody signing in closes at the timeout and posts ok false", async () => {
  fc.mode = "login";
  const { hub, env } = await setup(fc.url);
  const r = await login(env, "school", "--request", "r2", "--timeout-min", "0.05");
  fc.mode = "signed-in";
  assert.equal(r.rc, 1);
  assert.deepEqual(results(hub, "r2"), [{ ok: false, note: "nobody signed in within 0.05 minutes" }]);
  assert.equal(connectionReports(hub).length, 1);
  noSecrets(hub);
});

test("v3.74: a bad --timeout-min is a usage error and opens nothing", async () => {
  const { hub, env } = await setup(fc.url);
  const r = await login(env, "school", "--request", "r3", "--timeout-min", "0");
  assert.equal(r.rc, 2);
  assert.deepEqual(results(hub, "r3"), []);
});

test("v3.74: login --request whose Chrome cannot start posts ok false, so the request does not stay claimed", async () => {
  const { hub, env } = await setup(fc.url);
  const r = await login({ ...env, OPS_PC_BROWSER_CHANNEL: "no-such-channel" }, "school", "--request", "r4", "--timeout-min", "0.05");
  assert.equal(r.rc, 1);
  assert.deepEqual(results(hub, "r4"), [{ ok: false, note: "could not open Chrome on this PC" }]);
});

test("v3.74: login --request whose Canvas page does not load posts ok false and closes Chrome", async () => {
  const { hub, env } = await setup("http://127.0.0.1:1");
  const r = await login(env, "school", "--request", "r5", "--timeout-min", "0.05");
  assert.equal(r.rc, 1);
  assert.deepEqual(results(hub, "r5"), [{ ok: false, note: "could not load Canvas on this PC" }]);
});
