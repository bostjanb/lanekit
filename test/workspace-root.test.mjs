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

function claimedIn(lane) {
  const { env, a, b } = twoLanes();
  const id = newTask(env);
  lkOkIn(env, lane === "a" ? a : b, ["start", id]);
  return { env, a, b, id, dir: lane === "a" ? a : b };
}

test("at the root a command that names a claimed task runs in the lane that holds it", () => {
  const { env, b, id } = claimedIn("b");
  lkOk(env, ["note", id, "from the root"]);
  assert.match(item(env, id), /m:b: from the root/);
  assert.match(lkOk(env, ["brief", id]), /Lane branch: lane\/b/);
  commitIn(b, "work.txt");
  const before = git(path.join(env.root, "project.git"), "rev-parse", "main").trim();
  const head = git(b, "rev-parse", "HEAD").trim();
  assert.equal(lkOk(env, ["land", id]), `landed ${before}..${head} on main`);
  assert.match(item(env, id), new RegExp(`m:b landed commits=${before}\\.\\.${head}`));
});

test("at the root done of a claimed task checks the lane for work to merge and records the lane", () => {
  const { env, id } = claimedIn("b");
  lkOk(env, ["set", id, "paths="]);
  assert.equal(lkOk(env, ["done", id]), `${id} -> landed`);
  assert.match(item(env, id), /m:b landed result=no commits past origin\/main and no review branch/);
});

test("at the root precheck, up and down with an id run in the lane that holds the claim", () => {
  const env = setup();
  const log = path.join(env.root, "log");
  projectRepo(env, { precheck: [`pwd >> ${log}`], services: { up: [`echo up {lane} >> ${log}`], down: [`echo down {lane} >> ${log}`] } });
  makeLane(env, "a");
  const b = makeLane(env, "b");
  const id = newTask(env);
  lkOkIn(env, b, ["start", id]);
  fs.rmSync(log);
  assert.match(lkOk(env, ["precheck", id]), new RegExp(`recorded on ${id}`));
  lkOk(env, ["up", id]);
  lkOk(env, ["down", id]);
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), [b, "up b", "down b"]);
  assert.match(item(env, id), /precheck: passed/);
});

test("inside a lane that does not hold the claim a command naming the task refuses and names the lane", () => {
  const { env, a, b, id } = claimedIn("b");
  for (const args of [["note", id, "x"], ["done", id], ["brief", id], ["land", id], ["precheck", id], ["up", id], ["down", id]]) {
    const r = lkIn(env, a, args);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`${id} is claimed in lane b, not in lane a: run this in ${b} or at the workspace root`));
  }
  assert.match(item(env, id), /state: claimed/);
  assert.doesNotMatch(item(env, id), /: x$/m);
  lkOkIn(env, b, ["note", id, "in its lane"]);
  assert.match(item(env, id), /m:b: in its lane/);
});

test("a lane command that names a task no lane of this machine holds is refused", () => {
  const { env, a, id } = claimedIn("a");
  const open = newTask(env, "open");
  for (const [cmd, task, why] of [["land", open, `${open} is open, not by a lane of this machine: lk land runs in the lane that holds the claim`], ["precheck", open, `${open} is open, not by a lane of this machine`], ["up", open, `${open} is open, not by a lane`]]) {
    const r = lk(env, [cmd, task]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, new RegExp(why));
  }
  lkOk(env, ["release", id]);
  lkOk(env, ["claim", id, "--as", "other:a"]);
  const r = lk(env, ["land", id]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`${id} is claimed by other:a, not by a lane of this machine`));
  const inLane = lkIn(env, a, ["land", id]);
  assert.equal(inLane.status, 2);
  assert.match(inLane.stderr, new RegExp(`${id} is claimed by other:a, not in lane a`));
  lkOk(env, ["note", id, "still works"]);
  assert.match(item(env, id), /tester: still works/);
});

test("accept at the root lands the review work in the first free lane", () => {
  const { env, a, id } = claimedIn("a");
  commitIn(a, "work.txt");
  git(a, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOkIn(env, a, ["done", id]);
  git(a, "checkout", "-q", "--detach", "origin/main");
  git(a, "branch", "-q", "-D", "lane/a");
  assert.match(lkOk(env, ["accept", id]), /^landed .* on main$/m);
  assert.match(item(env, id), /m:a landed commits=/);
  assert.equal(git(a, "rev-parse", "--abbrev-ref", "HEAD").trim(), "lane/a");
});
