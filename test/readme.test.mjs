import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { commandNames, loadMeta } from "../src/help.mjs";

const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
const section = readme.slice(readme.indexOf("## Command reference"), readme.indexOf("Notes on a few commands"));

async function usages() {
  const out = new Map();
  for (const name of commandNames()) {
    const meta = await loadMeta(name);
    for (const line of meta.usage.split("\n")) out.set(line.trim(), meta.summary);
  }
  return out;
}

test("every command usage line is in the README command table, with its summary", async () => {
  for (const [usage, summary] of await usages()) {
    const cell = `\`${usage.replaceAll("|", "\\|")}\``;
    const row = section.split("\n").find((l) => l.includes(cell));
    assert.ok(row, `README command table lacks: ${usage}`);
    assert.ok(row.trimEnd().endsWith(`| ${summary} |`), `README summary differs for: ${usage}`);
  }
});

test("every command in the README command table exists in lk help", async () => {
  const known = await usages();
  const rows = section.split("\n").filter((l) => l.startsWith("| `lk"));
  assert.ok(rows.length > 40);
  for (const row of rows) {
    for (const m of row.matchAll(/`(lk [^`]*)`/g)) {
      const usage = m[1].replaceAll("\\|", "|");
      assert.ok(known.has(usage), `README lists a command that lk help does not: ${usage}`);
    }
  }
});
