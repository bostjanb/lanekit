import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { brokenLinks, commandWords } from "./docs-links.mjs";

const file = fileURLToPath(new URL("../README.md", import.meta.url));
const readme = fs.readFileSync(file, "utf8");

test("every relative link and anchor of the README resolves", () => {
  assert.deepEqual(brokenLinks(file), []);
});

test("the README points at the docs", () => {
  assert.match(readme, /\]\(docs\/index\.md\)/);
  assert.match(readme, /\]\(docs\/commands\.md\)/);
});

test("a command named in the README exists", async () => {
  const known = await commandWords();
  for (const m of readme.matchAll(/`lk ([a-z][a-z-]*)/g)) assert.ok(known.has(m[1]), `the README names lk ${m[1]}, which is no command`);
});

test("the README stays a front page", () => {
  assert.ok(Buffer.byteLength(readme) < 10000, `${Buffer.byteLength(readme)} bytes`);
  assert.match(readme, /<!-- sample:overview -->/);
});
