import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPrivateKey, publicKeyOf, hubSettings, DEFAULT_HUB_URL, deviceLane, personalAgentsHere } from "../src/common/device.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

test("AC-3.1 device init stores the key under ops-qol-agents and prints public key, lane and name", async () => {
  const t = testEnv();
  const io = captureIo(t.env);
  assert.equal(await main(["device", "init"], io), 0);
  const text = io.lines.join("\n");
  const pub = /public key: ([A-Za-z0-9+/=]+)/.exec(text)?.[1];
  assert.ok(pub, text);
  assert.equal(Buffer.from(pub, "base64").length, 32);
  assert.match(text, /lane: personal/);
  assert.match(text, /name: ops-qol-agents:\S+@\S+/);
  const priv = loadPrivateKey(t.env);
  assert.ok(priv);
  assert.equal(await publicKeyOf(priv), pub);
  assert.ok(!text.includes(priv), "private key printed");
  const calls = t.secretCalls();
  assert.ok(calls.some((c) => /^store service ops-qol-agents account device-key$/.test(c)), calls.join("\n"));
  assert.ok(calls.every((c) => !/service ops-hub\b/.test(c)), "touched the ops-hub entry: " + calls.join("\n"));
});

test("AC-3.2 device init refuses to replace an existing key without --force", async () => {
  const t = testEnv();
  assert.equal(await main(["device", "init"], captureIo(t.env)), 0);
  const before = loadPrivateKey(t.env);
  const io = captureIo(t.env);
  assert.notEqual(await main(["device", "init"], io), 0);
  assert.match(io.errors.join("\n"), /already/);
  assert.equal(loadPrivateKey(t.env), before);
  assert.equal(await main(["device", "init", "--force"], captureIo(t.env)), 0);
  assert.notEqual(loadPrivateKey(t.env), before);
});

test("AC-3.3 without secret-tool the key goes to a 0600 file that the output names", async () => {
  const t = testEnv({ secretTool: false });
  const io = captureIo(t.env);
  assert.equal(await main(["device", "init"], io), 0);
  const file = join(t.env.OPS_PC_HOME!, "config", "secrets", "device-key");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = io.lines.join("\n");
  assert.ok(text.includes(file), text);
  const priv = readFileSync(file, "utf8").trim();
  assert.ok(priv.length > 40);
  assert.ok(!text.includes(priv), "private key printed");
  assert.equal(loadPrivateKey(t.env), priv);
});

test("AC-3.4 device set stores the id and url; show prints them and the public key", async () => {
  const t = testEnv();
  assert.deepEqual(hubSettings(t.env), { url: DEFAULT_HUB_URL, deviceId: null });
  await main(["device", "init"], captureIo(t.env));
  assert.equal(await main(["device", "set", "dev-123", "--url", "http://127.0.0.1:9"], captureIo(t.env)), 0);
  assert.deepEqual(hubSettings(t.env), { url: "http://127.0.0.1:9", deviceId: "dev-123" });
  assert.deepEqual(hubSettings({ ...t.env, OPS_PC_HUB_URL: "http://x.test" }).url, "http://x.test");
  const io = captureIo(t.env);
  assert.equal(await main(["device", "show"], io), 0);
  const text = io.lines.join("\n");
  assert.match(text, /device id: dev-123/);
  assert.match(text, /hub: http:\/\/127\.0\.0\.1:9/);
  assert.equal(/public key: (\S+)/.exec(text)?.[1], await publicKeyOf(loadPrivateKey(t.env)!));
});

test("AC-3.2 --force never leaves the old keychain key shadowing a new file key", async () => {
  const t = testEnv();
  assert.equal(await main(["device", "init"], captureIo(t.env)), 0);
  const before = loadPrivateKey(t.env);
  const io = captureIo({ ...t.env, FAKE_SECRET_STORE_FAIL: "1" });
  assert.notEqual(await main(["device", "init", "--force"], io), 0);
  assert.match(io.errors.join("\n"), /secret-tool/);
  assert.equal(loadPrivateKey(t.env), before);
  assert.ok(!existsSync(join(t.env.OPS_PC_HOME!, "config", "secrets", "device-key")));
});

test("AC-3.4 device set refuses a missing --url value and plain http to a non-loopback host", async () => {
  const t = testEnv();
  assert.equal(await main(["device", "set", "dev-1", "--url"], captureIo(t.env)), 2);
  assert.equal(await main(["device", "set", "dev-1", "--url", "http://hub.example.test"], captureIo(t.env)), 2);
  assert.equal(hubSettings(t.env).deviceId, null);
  assert.equal(await main(["device", "set", "dev-1", "--url", "https://hub.example.test"], captureIo(t.env)), 0);
});

const writeLane = (t: ReturnType<typeof testEnv>, lane?: string) => {
  mkdirSync(join(t.env.OPS_PC_HOME!, "config"), { recursive: true });
  writeFileSync(join(t.env.OPS_PC_HOME!, "config", "config.json"), JSON.stringify(lane === undefined ? {} : { lane }));
};

test("lane hub: deviceLane is hub and Canvas and email agents are off; personal or unset keeps them", () => {
  const t = testEnv();
  writeLane(t, "hub");
  assert.equal(deviceLane(t.env), "hub");
  assert.equal(personalAgentsHere(t.env), false);
  writeLane(t, "work");
  assert.equal(personalAgentsHere(t.env), false);
  writeLane(t, "personal");
  assert.equal(personalAgentsHere(t.env), true);
  writeLane(t);
  assert.equal(personalAgentsHere(t.env), true);
  writeLane(t, "x");
  assert.throws(() => deviceLane(t.env), /personal, work or hub/);
});

test("device init --lane hub and setup --lane hub --dry-run parse; lane x names personal, work or hub", async () => {
  const t = testEnv();
  const io = captureIo(t.env);
  assert.equal(await main(["device", "init", "--lane", "hub"], io), 0, io.errors.join("\n"));
  assert.match(io.lines.join("\n"), /^lane: hub$/m);
  assert.equal(deviceLane(t.env), "hub");

  const s = captureIo(testEnv().env);
  assert.equal(await main(["setup", "--lane", "hub", "--dry-run"], s), 0, s.lines.join("\n") + s.errors.join("\n"));
  assert.match(s.lines.join("\n"), /lane hub/);

  const bad = captureIo(testEnv().env);
  assert.equal(await main(["device", "init", "--lane", "x"], bad), 2);
  assert.match(bad.errors.join("\n"), /personal, work or hub/);
  const badSetup = captureIo(testEnv().env);
  assert.equal(await main(["setup", "--lane", "x", "--dry-run"], badSetup), 2);
  assert.match(badSetup.errors.join("\n"), /personal\|work\|hub/);
});
