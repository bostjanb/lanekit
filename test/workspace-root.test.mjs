import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commitIn, git, lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");
const newTask = (env, title = "work") => lkOk(env, ["new", "task", "--title", title]);

function twoLanes() {
  const env = setup();
  projectRepo(env);
  const a = makeLane(env, "a");
  const b = makeLane(env, "b");
  return { env, a, b };
}

test("lk start at the root takes the first free lane, prepares it, claims and prints its path", () => {
  const { env, a, b } = twoLanes();
  const first = newTask(env);
  const second = newTask(env, "more");
  assert.equal(lkOk(env, ["lane", "free"]), a);

  assert.equal(lkOk(env, ["start"]), a);
  assert.equal(git(a, "rev-parse", "--abbrev-ref", "HEAD").trim(), "lane/a");
  assert.match(item(env, first), /claimed_by: m:a/);

  assert.equal(lkOk(env, ["lane", "free"]), b);
  const json = JSON.parse(lkOk(env, ["start", second, "--json"]));
  assert.deepEqual(json, { id: second, lane: "b", path: b, branch: "lane/b" });
  assert.match(item(env, second), /claimed_by: m:b/);
  assert.equal(git(b, "rev-parse", "--abbrev-ref", "HEAD").trim(), "lane/b");
});

test("a root with no free lane says why: a claim, a dirty tree, an unpushed commit", () => {
  const { env, a, b } = twoLanes();
  const c = makeLane(env, "c");
  newTask(env);
  lkOkIn(env, a, ["start"]);
  fs.writeFileSync(path.join(b, "scratch.txt"), "x\n");
  commitIn(c, "local.txt");
  const free = lk(env, ["lane", "free"]);
  assert.equal(free.status, 2);
  assert.match(free.stderr, /no free lane: a: DEMO-0001 is claimed; b: the working tree is dirty; c: 1 commit\(s\) are not pushed/);

  newTask(env, "more");
  const start = lk(env, ["start"]);
  assert.equal(start.status, 2);
  assert.match(start.stderr, /no free lane/);
  assert.match(item(env, "DEMO-0002"), /state: open/);

  fs.rmSync(path.join(b, "scratch.txt"));
  assert.equal(lkOk(env, ["lane", "free"]), b);
  git(c, "push", "-q", "origin", "HEAD:refs/heads/review/keep");
  git(c, "fetch", "-q", "origin");
  assert.equal(lkOk(env, ["start"]), b);
  assert.equal(lkOk(env, ["lane", "free"]), c);
});

test("the start at the root leaves nothing claimed when no task is eligible", () => {
  const { env, a } = twoLanes();
  const r = lk(env, ["start"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no eligible tasks/);
  assert.equal(lkOk(env, ["lane", "free"]), a);
});

test("lane-only commands at the root name the free lane", () => {
  const { env, a, b } = twoLanes();
  for (const cmd of ["land", "accept", "precheck"]) {
    const r = lk(env, [cmd]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`lk ${cmd} runs inside a registered lane; the free lane is ${a}`));
  }
  newTask(env);
  newTask(env, "more");
  lkOkIn(env, a, ["start"]);
  lkOkIn(env, b, ["start"]);
  const busy = lk(env, ["land"]);
  assert.match(busy.stderr, /no lane is free/);
});

test("at the root with no lane registered, start is a usage error", () => {
  const env = setup();
  projectRepo(env);
  const r = lk(env, ["start"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no dev lane is registered/);
  assert.equal(lkIn(env, env.proj, ["lane", "free"]).status, 1);
});
