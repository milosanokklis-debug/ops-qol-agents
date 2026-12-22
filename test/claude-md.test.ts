// CLAUDE.md stays short, points to the hub docs and names only scripts and paths that exist.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PATH = /^([\w.\[\]-]+(\/[\w.\[\]-]*)+|[\w-]+\.(md|ts|mjs|json|sh|toml))$/;

test("CLAUDE.md is short and its pointers, scripts and paths exist", () => {
  const text = readFileSync(join(ROOT, "CLAUDE.md"), "utf8");
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  assert.ok(text.trimEnd().split("\n").length <= 60, "more than 60 lines");
  assert.equal(text.split("How the hub works: `opsctl docs guide`.").length, 2);
  for (const want of ["`opsctl docs opsctl`", "`opsctl docs api`", "scripts/verify.sh"]) assert.ok(text.includes(want), want);
  assert.deepEqual([...text.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]).filter((s) => !(s in scripts)), []);
  const paths = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((t) => PATH.test(t));
  assert.ok(paths.length > 0);
  assert.deepEqual(paths.filter((p) => !existsSync(join(ROOT, p))), []);
});
