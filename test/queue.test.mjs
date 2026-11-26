import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, homeEnv, lkOk, makeLane, projectRepo, remoteLog, setup, storeDir } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-claude.mjs");
const BIN = path.join(HERE, "..", "bin", "lk.mjs");
const models = { fast: "m-fast", standard: "m-std", deep: "m-deep" };

// The reference loop is the ```sh block under "## Reference loop" in docs/queue.md.
function referenceLoop(root) {
  const doc = fs.readFileSync(path.join(HERE, "..", "docs", "queue.md"), "utf8");
  const block = /^## Reference loop\n[\s\S]*?^```sh\n([\s\S]*?)^```$/m.exec(doc)?.[1];
  assert.ok(block, "docs/queue.md has a Reference loop sh block");
  const file = path.join(root, "queue.sh");
  fs.writeFileSync(file, block);
  return file;
}

function runQueue(env, lane, steps) {
  const bin = path.join(env.root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "lk"), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  const scenario = path.join(env.root, "scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ steps }));
  const runs = path.join(env.root, "runs");
  const r = spawnSync("bash", [referenceLoop(env.root), lane, "m:a", "standard"], {
    env: { ...homeEnv(env, "a"), PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`, QUEUE_AGENT: FAKE, QUEUE_RUNS: runs, FAKE_SCENARIO: scenario },
    encoding: "utf8",
    timeout: 120000,
  });
  const calls = fs.existsSync(`${scenario}.calls`) ? fs.readFileSync(`${scenario}.calls`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { ...r, calls, runs };
}

const flag = (call, name) => (call.argv.includes(name) ? call.argv[call.argv.indexOf(name) + 1] : undefined);
const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

test("the reference queue resumes a turn-limit stop once, parks a failure and a second stop, and takes the next task", () => {
  const env = setup();
  projectRepo(env, { agent: { models } });
  const lane = makeLane(env, "a");
  const [t1, t2, t3] = ["one", "two", "three"].map((p, i) => lkOk(env, ["new", "task", "--title", p, "--tier", "standard", "--priority", String(10 + i), "--paths", `src/${p}/`]));
  const start = git(lane, "rev-parse", "HEAD").trim();
  const q = runQueue(env, lane, [
    { dirty: "wip1.txt", subtype: "error_max_turns" },
    { commit: [{ file: "one.txt" }] },
    { dirty: "wip2.txt", exit: 1, error: "boom" },
    { dirty: "wip3.txt", subtype: "error_max_turns" },
    { dirty: "wip3b.txt", subtype: "error_max_turns", exit: 1 },
  ]);
  assert.equal(q.status, 0, `${q.stderr}\n${q.stdout}`);
  assert.match(q.stdout, /queue: nothing to take for tier standard; stopping/);

  assert.equal(q.calls.length, 5);
  const sessions = q.calls.map((c) => flag(c, "--session-id") ?? flag(c, "--resume"));
  assert.deepEqual(q.calls.map((c) => (c.argv.includes("--resume") ? "resume" : "start")), ["start", "resume", "start", "start", "resume"]);
  assert.equal(sessions[1], sessions[0]);
  assert.equal(sessions[4], sessions[3]);
  assert.equal(new Set([sessions[0], sessions[2], sessions[3]]).size, 3);
  assert.ok(q.calls.every((c) => flag(c, "--model") === "m-std" && c.cwd === lane));
  assert.match(q.calls[0].prompt, new RegExp(`task ${t1}`));
  assert.match(q.calls[2].prompt, new RegExp(`task ${t2}`));
  assert.match(q.calls[3].prompt, new RegExp(`task ${t3}`));

  assert.match(item(env, t1), /^state: review$/m);
  const head = git(lane, "rev-parse", "HEAD").trim();
  assert.match(item(env, t1), new RegExp(`commits=${start}\\.\\.${head}`));
  for (const [id, why, files] of [
    [t2, /The agent run failed/, ["wip2.txt"]],
    [t3, /The agent stopped at the turn limit again after one resume/, ["wip3.txt", "wip3b.txt"]],
  ]) {
    const text = item(env, id);
    assert.match(text, /^state: open$/m);
    assert.doesNotMatch(text, /^claimed_by:/m);
    assert.match(text, why);
    const patch = path.join(q.runs, `${id}.patch`);
    assert.match(text, new RegExp(`^Patch: ${patch}$`, "m"));
    assert.ok(fs.existsSync(path.join(q.runs, `${id}.json`)));
    const diff = fs.readFileSync(patch, "utf8");
    for (const f of files) assert.match(diff, new RegExp(`b/${f}`));
    assert.match(text, new RegExp(`on base ${head}`));
  }

  assert.equal(git(lane, "status", "--porcelain"), "");
  assert.equal(git(lane, "rev-list", "--count", `${start}..HEAD`).trim(), "1");
  const log = remoteLog(env);
  const at = (re) => log.findIndex((s) => re.test(s));
  assert.ok(at(new RegExp(`^park\\(${t2}\\)`)) > at(new RegExp(`^claim\\(${t3}\\)`)), "t2 is parked before t3 is claimed");
  assert.ok(at(new RegExp(`^park\\(${t3}\\)`)) < at(new RegExp(`^claim\\(${t3}\\)`)));
  assert.equal(log.filter((s) => /^claim\(/.test(s)).length, 3);
});

test("the reference queue stops when its actor already holds a claim", () => {
  const env = setup();
  projectRepo(env, { agent: { models } });
  const lane = makeLane(env, "a");
  const held = lkOk(env, ["new", "task", "--title", "held", "--tier", "standard", "--paths", "src/h/"]);
  lkOk(env, ["new", "task", "--title", "next", "--tier", "standard", "--paths", "src/n/"]);
  lkOk(env, ["claim", held, "--as", "m:a"]);
  const q = runQueue(env, lane, []);
  assert.equal(q.status, 2);
  assert.match(q.stderr, new RegExp(`m:a still holds ${held}`));
  assert.equal(q.calls.length, 0);
});

test("the reference queue stops and leaves the lane as it is when lk park fails", () => {
  const env = setup();
  projectRepo(env, { agent: { models } });
  const lane = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "one", "--tier", "standard", "--paths", "src/one/"]);
  lkOk(env, ["new", "task", "--title", "two", "--tier", "standard", "--priority", "60", "--paths", "src/two/"]);
  const q = runQueue(env, lane, [{ dirty: "wip.txt", exit: 1, shell: `lk release ${id}` }]);
  assert.equal(q.status, 1, q.stdout);
  assert.match(q.stderr, new RegExp(`queue: lk park ${id} failed; lane left as it is`));
  assert.ok(fs.existsSync(path.join(lane, "wip.txt")));
  assert.ok(fs.existsSync(path.join(q.runs, `${id}.patch`)));
  assert.equal(q.calls.length, 1);
});
