import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { render } from "../scripts/docs-commands.mjs";
import { apply, renderSamples, sampleFiles } from "../scripts/docs-samples.mjs";
import { brokenLinks, commandWords } from "./docs-links.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(ROOT, "docs");
const pages = fs.readdirSync(DOCS).filter((f) => f.endsWith(".md")).map((f) => path.join(DOCS, f));
const read = (file) => fs.readFileSync(file, "utf8");
test("every relative link and anchor of the docs pages resolves", () => {
  assert.ok(pages.length >= 10);
  for (const file of pages) assert.deepEqual(brokenLinks(file), [], `${path.basename(file)} has links that lead nowhere`);
});

test("the index names every page", () => {
  const index = read(path.join(DOCS, "index.md"));
  for (const file of pages) {
    const name = path.basename(file);
    if (name !== "index.md") assert.ok(index.includes(`(${name})`), `docs/index.md does not link ${name}`);
  }
});

test("docs/commands.md is what the commands say about themselves", async () => {
  const text = read(path.join(DOCS, "commands.md"));
  assert.equal(text, await render(), "docs/commands.md is stale: run npm run docs:commands");
  for (const word of await commandWords()) assert.ok(text.includes(`\`lk ${word}`), `docs/commands.md lacks lk ${word}`);
});

test("a command named in the docs exists", async () => {
  const known = await commandWords();
  for (const file of pages) {
    for (const m of read(file).matchAll(/`lk ([a-z][a-z-]*)/g)) assert.ok(known.has(m[1]), `${path.basename(file)} names lk ${m[1]}, which is no command`);
  }
});

test("the docs hold at most five diagrams, each of a kind the git host renders", () => {
  const kinds = pages.flatMap((file) => [...read(file).matchAll(/^```mermaid\n(\S+)/gm)].map((m) => m[1]));
  assert.ok(kinds.length >= 1 && kinds.length <= 5, `${kinds.length} diagrams`);
  for (const kind of kinds) assert.ok(["flowchart", "stateDiagram-v2", "sequenceDiagram"].includes(kind), kind);
});

test("the sample outputs of the README and docs match a fresh demo", () => {
  const samples = renderSamples();
  const files = sampleFiles();
  assert.ok(files.some((f) => f.startsWith(DOCS)));
  for (const file of files) {
    const text = read(file);
    assert.equal(apply(text, samples), text, `${path.basename(file)} shows stale sample output: run npm run docs:samples`);
  }
});
