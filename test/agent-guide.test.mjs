import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { isCommand, loadMeta } from "../src/help.mjs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const guide = fs.readFileSync(path.join(root, "docs", "agent-guide.md"), "utf8");
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;

test("lk agent-guide prints the guide file verbatim after one header line with the kit version", () => {
  const r = spawnSync(process.execPath, [path.join(root, "bin", "lk.mjs"), "agent-guide"], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `lanekit ${version} agent guide\n\n${guide}`);
  const json = spawnSync(process.execPath, [path.join(root, "bin", "lk.mjs"), "agent-guide", "--json"], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.deepEqual(Object.keys(JSON.parse(json.stdout)), ["version", "text"]);
  const bad = spawnSync(process.execPath, [path.join(root, "bin", "lk.mjs"), "agent-guide", "--format", "html"], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--format must be md/);
});

test("lk agent-guide --hook prints a SessionStart hook that runs the brief status for the lane and never fails", () => {
  const r = spawnSync(process.execPath, [path.join(root, "bin", "lk.mjs"), "agent-guide", "--hook"], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const hook = JSON.parse(r.stdout);
  assert.deepEqual(hook, { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "lk status --brief --lane 2>/dev/null || true" }] }] } });
  const json = spawnSync(process.execPath, [path.join(root, "bin", "lk.mjs"), "agent-guide", "--hook", "--json"], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.deepEqual(JSON.parse(json.stdout), hook);
});

test("the guide has at most 70 lines", () => {
  assert.ok(guide.trimEnd().split("\n").length <= 70);
});

test("every command and flag the guide names exists", async () => {
  const globals = new Set(["--json", "--project", "--offline", "--help"]);
  let checked = 0;
  for (const m of guide.matchAll(/`(lk [^`]+)`/g)) {
    const words = m[1].split(/\s+/);
    const name = ["store", "lane", "plan", "gap"].includes(words[1]) ? `${words[1]}-${words[2]}` : words[1];
    assert.ok(isCommand(name), `the guide names a command that does not exist: ${m[1]}`);
    const meta = await loadMeta(name);
    const own = words.includes("--") ? words.slice(0, words.indexOf("--")) : words;
    for (const w of own.filter((x) => x.startsWith("-"))) {
      const flag = w.replace(/^-+/, "");
      assert.ok(globals.has(w) || Object.hasOwn(meta.options, flag) || Object.values(meta.options).some((o) => o.short === flag), `${m[1]}: ${w} is not an option of ${name}`);
    }
    checked += 1;
  }
  assert.ok(checked >= 10);
});
