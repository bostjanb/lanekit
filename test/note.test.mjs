import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { appendLog, lastLogLine } from "../src/items.mjs";
import { lk, lkOk, remoteLog, setup, storeDir } from "./helpers.mjs";

const read = (env, id, dir = "items") => fs.readFileSync(path.join(storeDir(env), dir, `${id}.md`), "utf8");
const today = new Date().toISOString().slice(0, 10);

test("lk note creates ## Log before ## Runs and appends later lines in order", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "work", "--body", "Intro"]);
  lkOk(env, ["claim", id]);
  lkOk(env, ["done", id, "--commits", "a..b"]);
  assert.equal(lkOk(env, ["note", id, "first", "step"]), `noted ${id}`);
  lkOk(env, ["note", id, "second step"]);
  const body = read(env, id);
  assert.match(body, new RegExp(`Intro\\n\\n## Log\\n\\n- ${today} tester: first step\\n- ${today} tester: second step\\n\\n## Runs\\n`));
  assert.equal(remoteLog(env)[0], `note(${id}): second step`);
});

test("lk note writes one commit, works on a plan and on a question, and refuses an empty text or unknown id", () => {
  const env = setup();
  const q = lkOk(env, ["new", "question", "--title", "which?"]);
  lkOk(env, ["note", q, "asked"]);
  assert.match(read(env, q), /## Log\n\n- .* tester: asked\n/);
  assert.equal(lk(env, ["note", q]).status, 1);
  assert.equal(lk(env, ["note", q, "  "]).status, 1);
  assert.equal(lk(env, ["note", "DEMO-9999", "x"]).status, 1);
});

test("lastLogLine reads the last line of ## Log only", () => {
  assert.equal(lastLogLine("Text\n"), null);
  assert.equal(lastLogLine("## Log\n\n"), null);
  const body = appendLog(appendLog("Text\n\n## Runs\n\n- run\n", "- a"), "- b");
  assert.equal(lastLogLine(body), "b");
  assert.match(body, /## Log\n\n- a\n- b\n\n## Runs\n\n- run\n$/);
});

test("lk check warns about a summary over 300 characters and names the item", () => {
  const env = setup();
  const short = lkOk(env, ["new", "task", "--title", "short", "--summary", "x".repeat(300)]);
  const long = lkOk(env, ["new", "task", "--title", "long", "--summary", "y".repeat(301)]);
  const out = lkOk(env, ["check"]);
  assert.match(out, new RegExp(`warning: ${long} has a summary of 301 characters \\(over 300\\)`));
  assert.doesNotMatch(out, new RegExp(`${short} has a summary`));
});

test("lk show and the dashboard show the last log line", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "visible work"]);
  lkOk(env, ["claim", id, "--as", "alpha"]);
  assert.doesNotMatch(lkOk(env, ["show", id]), /Last log/);
  lkOk(env, ["note", id, "gate is green"]);
  lkOk(env, ["note", id, "waiting for the owner's review"]);
  assert.match(lkOk(env, ["show", id]), /\n\nLast log: .* tester: waiting for the owner's review$/);
  assert.match(JSON.parse(lkOk(env, ["show", id, "--json"])).lastLog, /waiting for the owner's review$/);
  const dash = lkOk(env, []);
  const lines = dash.split("\n");
  const row = lines.findIndex((l) => l.includes(id) && l.includes("visible work"));
  assert.ok(row >= 0, dash);
  assert.match(lines[row + 1], /tester: waiting for the owner's review/);
});
