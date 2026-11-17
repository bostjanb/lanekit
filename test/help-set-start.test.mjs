import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { usageText } from "../src/help.mjs";
import { lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const item = (env, id = "DEMO-0001") => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

test("help lists every command from the command modules", async () => {
  const env = setup();
  for (const args of [["help"], ["--help"]]) {
    const out = lkOk(env, args);
    for (const name of fs.readdirSync(new URL("../src/commands", import.meta.url)).map((n) => n.replace(/\.mjs$/, ""))) assert.ok(out.includes((await usageText(name)).split("\n")[0]), `${name} missing from help`);
  }
});

test("lk <command> --help prints only that command's usage", () => {
  const env = setup();
  for (const args of [["accept", "--help"], ["help", "accept"]]) {
    const out = lkOk(env, args);
    assert.match(out, /^lk accept <id>/);
    assert.doesNotMatch(out, /lk reject/);
  }
});

test("set accepts the bracketed and the comma-separated list forms", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "x"]);
  lkOk(env, ["set", "DEMO-0001", "paths=[src/a/, src/b]"]);
  assert.match(item(env), /^paths: \[src\/a\/, src\/b\]$/m);
  lkOk(env, ["set", "DEMO-0001", "paths="]);
  lkOk(env, ["set", "DEMO-0001", "paths=src/c/,src/d"]);
  assert.match(item(env), /^paths: \[src\/c\/, src\/d\]$/m);
  assert.equal(lk(env, ["set", "DEMO-0001", "paths=[src/a"]).status, 1);
});

test("start whose up fails leaves nothing claimed", () => {
  const env = setup();
  projectRepo(env, { services: { up: ["false"], down: [] } });
  const dir = makeLane(env, "a");
  lkOk(env, ["new", "task", "--title", "x"]);
  const r = lkIn(env, dir, ["start"]);
  assert.notEqual(r.status, 0);
  assert.match(item(env), /^state: open$/m);
  assert.doesNotMatch(item(env), /claimed_by/);
});
