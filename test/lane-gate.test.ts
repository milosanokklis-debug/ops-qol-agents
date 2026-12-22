// Canvas and email run only on personal-lane devices: outside it their commands refuse before touching anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { paths } from "../src/common/paths.ts";
import { testEnv, captureIo } from "./helpers/env.ts";

function laneEnv(lane: string) {
  const t = testEnv();
  mkdirSync(join(t.env.OPS_PC_HOME!, "config"), { recursive: true });
  writeFileSync(join(t.env.OPS_PC_HOME!, "config", "config.json"), JSON.stringify({ lane }));
  return t.env;
}

for (const lane of ["hub", "work"]) {
  for (const [agent, name, cmd] of [["canvas", "Canvas", "status"], ["canvas", "Canvas", "login"], ["email", "Email", "run"], ["email", "Email", "status"]]) {
    test(`lane ${lane}: ops-pc ${agent} ${cmd} refuses with exit 2 and touches no store or browser`, async () => {
      const env = laneEnv(lane);
      const io = captureIo(env);
      assert.equal(await main([agent, cmd], io), 2);
      assert.deepEqual(io.errors, [`ops-pc ${agent}: ${name} runs only on personal-lane devices; this user is lane ${lane}`]);
      assert.ok(!existsSync(paths(env).dbFile), "the store was opened");
      assert.deepEqual(readdirSync(env.OPS_PC_HOME!, { recursive: true }).sort(), ["config", join("config", "config.json")], "a file was written");
    });
  }
}

test("lane personal: canvas and email commands are not refused", async () => {
  const env = laneEnv("personal");
  for (const [agent, cmd] of [["canvas", "status"], ["email", "status"]]) {
    const io = captureIo(env);
    await main([agent, cmd], io);
    assert.doesNotMatch(io.errors.join("\n"), /runs only on personal-lane devices/);
  }
});
