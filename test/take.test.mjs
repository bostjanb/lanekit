import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { takeableTasks } from "../src/eligibility.mjs";
import { buildState } from "../src/items.mjs";
import { rec } from "./fixtures.mjs";
import { git, lk, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const agent = { tiers: ["fast", "standard", "deep"], efforts: ["low", "medium", "high"], models: { fast: "m-fast", standard: "m-std", deep: "m-deep" }, rules: null, configured: true };
const world = (records, config = { idPrefix: "DEMO", agent }) => buildState({ config, counters: {}, gaps: new Map(), problems: [] }, records);
const t = (n, fm) => rec(`DEMO-000${n}`, { kind: "task", title: `t${n}`, state: "open", tier: "standard", ...fm });
const ids = (state, tier, lane) => takeableTasks(state, lane, tier).map((r) => r.stem);

const read = (env, id, name) => fs.readFileSync(path.join(storeDir(env, name), "items", `${id}.md`), "utf8");
const commitCount = (env) => Number(git(env.remote, "rev-list", "--count", "main").trim());
const withAgent = (env) => fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, agent: { models: agent.models } }));
const take = (env, tier = "standard", extra = [], name = "a") => lk(env, ["next", "--take", "--max-tier", tier, "--as", "m:q", ...extra], name);

test("take skips a task that waits on someone or on an unanswered question", () => {
  const state = world([
    t(1, { priority: 10, waits_on: "user" }),
    rec("DEMO-0002", { kind: "question", title: "q", state: "open", waits_on: "user" }),
    t(3, { priority: 10, depends_on: ["DEMO-0002"] }),
    t(4, { priority: 20 }),
  ]);
  assert.deepEqual(ids(state, "standard"), ["DEMO-0004"]);
});

test("take skips a task stronger than the session, and an untiered one below the strongest tier", () => {
  const records = [t(1, { priority: 10, tier: "deep" }), t(2, { priority: 20, tier: undefined, stamp: "[build @ high]" }), t(3, { priority: 30 }), t(4, { priority: 40, tier: "fast" })];
  const state = world(records, { idPrefix: "DEMO", agent: { ...agent, models: { ...agent.models, default: "m-def" } } });
  assert.deepEqual(ids(state, "standard"), ["DEMO-0003", "DEMO-0004"]);
  assert.deepEqual(ids(state, "fast"), ["DEMO-0004"]);
  assert.deepEqual(ids(state, "deep"), ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004"]);
  assert.deepEqual(ids(state, "huge"), []);
  assert.deepEqual(ids(world(records), "deep"), ["DEMO-0001", "DEMO-0003", "DEMO-0004"]);
});

test("take skips a task whose paths collide with a claimed or review task", () => {
  const state = world([
    t(1, { state: "claimed", claimed_by: "m:a", paths: ["src/a/"] }),
    t(2, { state: "review", claimed_by: "m:b", paths: ["src/b/"] }),
    t(3, { priority: 10, paths: ["src/a/x.ts"] }),
    t(4, { priority: 10, paths: ["src/b/"] }),
    t(5, { priority: 20, paths: ["src/c/"] }),
  ]);
  assert.deepEqual(ids(state, "standard"), ["DEMO-0005"]);
});

test("take skips a task with an unmet dependency", () => {
  const state = world([t(1, { priority: 30 }), t(2, { priority: 10, depends_on: ["DEMO-0001"] }), t(3, { priority: 20, depends_on: ["DEMO-0009"] })]);
  assert.deepEqual(ids(state, "standard"), ["DEMO-0001"]);
});

test("take skips a task with no model to run on, and honours --lane", () => {
  const state = world([t(1, { priority: 10 }), t(2, { priority: 20, lane: "server" })], { idPrefix: "DEMO", agent: { ...agent, models: { deep: "m-deep" } } });
  assert.deepEqual(ids(state, "standard"), []);
  const lanes = world([t(1, { priority: 10, lane: "server" }), t(2, { priority: 20, lane: "dev" })]);
  assert.deepEqual(ids(lanes, "standard", "dev"), ["DEMO-0002"]);
});

test("lk next --take claims the highest-priority eligible task for the actor and prints id:plan:model", () => {
  const env = setup();
  withAgent(env);
  lkOk(env, ["new", "plan", "--id", "flow", "--title", "Flow"]);
  lkOk(env, ["new", "task", "--title", "low", "--tier", "standard", "--priority", "30"]);
  const top = lkOk(env, ["new", "task", "--title", "top", "--tier", "standard", "--priority", "10", "--plan", "flow"]);
  lkOk(env, ["new", "task", "--title", "mid", "--tier", "fast", "--priority", "20"]);
  const before = commitCount(env);
  const r = take(env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `${top}:flow:m-std`);
  assert.equal(commitCount(env), before + 1);
  const file = read(env, top);
  assert.match(file, /^state: claimed$/m);
  assert.match(file, /^claimed_by: m:q$/m);
  lkOk(env, ["done", top]);
  const j = JSON.parse(take(env, "standard", ["--json"]).stdout);
  assert.deepEqual([j.id, j.plan, j.model, j.tier, j.claimed_by], ["DEMO-0003", null, "m-fast", "fast", "m:q"]);
});

test("lk next --take exits 3 and writes nothing when no task fits", () => {
  const env = setup();
  withAgent(env);
  lkOk(env, ["new", "task", "--title", "too strong", "--tier", "deep"]);
  lkOk(env, ["new", "task", "--title", "waits", "--tier", "standard", "--waits-on", "user"]);
  const before = commitCount(env);
  const r = take(env);
  assert.equal(r.status, 3);
  assert.equal(r.stdout.trim(), "nothing to take for tier standard");
  assert.equal(take(env, "standard", ["--json"]).stdout.trim(), "null");
  assert.equal(commitCount(env), before);
});

test("three --take calls in a row, each after the last task is done, take three different tasks, then exit 3", () => {
  const env = setup();
  withAgent(env);
  const made = ["a", "b", "c"].map((p, i) => lkOk(env, ["new", "task", "--title", p, "--tier", "standard", "--priority", String(10 + i), "--paths", `src/${p}/`]));
  const got = made.map(() => {
    const r = take(env);
    assert.equal(r.status, 0, r.stderr);
    const id = r.stdout.trim().split(":")[0];
    lkOk(env, ["done", id]);
    return id;
  });
  assert.deepEqual(got, made);
  assert.equal(take(env).status, 3);
});

test("two machines taking at once never get the same task", async () => {
  const env = setup();
  withAgent(env);
  for (const p of ["a", "b"]) lkOk(env, ["new", "task", "--title", p, "--tier", "standard", "--paths", `src/${p}/`]);
  lkOk(env, ["sync"], "b");
  const args = ["next", "--take", "--max-tier", "standard"];
  const runs = await Promise.all([lkSpawn(env, env.proj, [...args, "--as", "m:a"], "a").done, lkSpawn(env, env.proj, [...args, "--as", "n:b"], "b").done]);
  for (const r of runs) assert.equal(r.status, 0, r.stderr);
  const got = runs.map((r) => r.stdout.trim().split(":")[0]);
  assert.notEqual(got[0], got[1]);
  assert.deepEqual([...got].sort(), ["DEMO-0001", "DEMO-0002"]);
});

test("inside a lane, --take claims as the lane and records building <id>", () => {
  const env = setup();
  projectRepo(env, { agent: { models: agent.models } });
  const lane = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "t", "--tier", "standard"]);
  assert.equal(lkOkIn(env, lane, ["next", "--take", "--max-tier", "standard"]), `${id}:-:m-std`);
  assert.match(read(env, id), /^claimed_by: m:a$/m);
  assert.equal(JSON.parse(git(env.remote, "show", "main:activity/m/a.json")).activity, `building ${id}`);
});

test("take reads only the project's own store", () => {
  const env = setup();
  withAgent(env);
  const remote = path.join(env.root, "other.git");
  git(env.root, "init", "--bare", "-q", "-b", "main", remote);
  const other = path.join(env.root, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "lanekit.json"), JSON.stringify({ project: "other", idPrefix: "OTHER", store: { remote }, agent: { models: agent.models } }));
  lkOk(env, ["store", "init", "--project", other]);
  lkOk(env, ["new", "task", "--title", "theirs", "--tier", "standard", "--project", other]);
  assert.equal(take(env).status, 3);
  assert.equal(lkOk(env, ["next", "--take", "--max-tier", "standard", "--as", "m:q", "--project", other]), "OTHER-0001:-:m-std");
});

test("--take needs a known --max-tier; its other options need --take", () => {
  const env = setup();
  withAgent(env);
  assert.equal(lk(env, ["next", "--take"]).status, 1);
  assert.match(lk(env, ["next", "--take", "--max-tier", "huge"]).stderr, /--max-tier huge is not one of fast, standard, deep/);
  assert.equal(lk(env, ["next", "--max-tier", "fast"]).status, 1);
  assert.equal(lk(env, ["next", "--as", "m:q"]).status, 1);
  assert.equal(lk(env, ["next", "--skip", "DEMO-0001"]).status, 1);
  assert.equal(lk(env, ["next", "--allow-held"]).status, 1);
  assert.equal(take(env, "standard", ["-n", "2"]).status, 1);
  assert.equal(take(env, "standard", ["--offline"]).status, 1);
});
