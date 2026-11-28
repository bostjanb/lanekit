import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hints, MAX_HINTS, tierFact } from "../src/hints.mjs";
import { readActive, readSessionTier, writeActive, writeSessionTier } from "../src/machine-state.mjs";
import { commitIn, git, homeEnv, lk, lkOk, lkOkIn, makeLane, projectRepo, setup, writeMachine } from "./helpers.mjs";

const MISSING = { key: "landBranch", branch: "release" };
const TIER = { tier: "deep", count: 2, lane: "b" };

test("hints come from fixed rules, in a fixed order, three at most", () => {
  assert.deepEqual(hints({}), []);
  assert.deepEqual(hints({ merged: 12, questions: 3, missing: [MISSING], tier: TIER }), [
    "12 in review are merged: lk reconcile --apply",
    "3 questions wait on you: lk ui",
    "landBranch release is not on origin: name a branch that exists in lanekit.json",
  ]);
  assert.equal(MAX_HINTS, 3);
  assert.deepEqual(hints({ merged: 1, questions: 1, tier: TIER }), [
    "1 in review is merged: lk reconcile --apply",
    "1 question waits on you: lk ui",
    "only deep tasks are eligible (2): start a deep session in lane b",
  ]);
  assert.deepEqual(hints({ tier: { ...TIER, lane: null } }), ["only deep tasks are eligible (2): start a deep session"]);
});

const task = (n, fm) => ({ stem: `DEMO-000${n}`, fm: { id: `DEMO-000${n}`, kind: "task", state: "open", title: `t${n}`, ...fm }, body: "" });
const stateOf = (...records) => ({ config: {}, records, byId: new Map(records.map((r) => [r.stem, r])) });
const MACHINE = { machine: "m", lanes: [{ name: "a", project: "demo" }, { name: "b", project: "demo" }, { name: "z", project: "other" }] };

test("the tier hint needs every eligible task to be above the last session's tier", () => {
  const above = stateOf(task(1, { tier: "deep" }), task(2, { tier: "deep" }), task(3, { tier: "standard", state: "claimed", claimed_by: "m:a" }));
  assert.deepEqual(tierFact(above, MACHINE, "demo", "standard", undefined), { tier: "deep", count: 2, lane: "b" });
  assert.deepEqual(tierFact(above, MACHINE, "demo", "fast", undefined), { tier: "deep", count: 2, lane: "b" });
  assert.equal(tierFact(above, MACHINE, "demo", "deep", undefined), null, "the last session could take them");
  assert.equal(tierFact(above, MACHINE, "demo", null, undefined), null, "no session has named its tier");
  assert.equal(tierFact(above, MACHINE, "demo", "huge", undefined), null, "an unknown tier says nothing");
  assert.equal(tierFact(stateOf(task(1, { tier: "deep" }), task(2, { tier: "fast" })), MACHINE, "demo", "fast", undefined), null, "one task fits");
  assert.equal(tierFact(stateOf(task(1, { tier: "deep" }), task(2, {})), MACHINE, "demo", "fast", undefined), null, "a task without a tier fits any session");
  assert.equal(tierFact(stateOf(task(1, { tier: "deep", waits_on: "sam" })), MACHINE, "demo", "fast", undefined), null, "nothing is eligible");
  const mixed = stateOf(task(1, { tier: "deep" }), task(2, { tier: "standard" }), task(3, { tier: "fast", state: "claimed", claimed_by: "m:a" }), task(4, { tier: "fast", state: "claimed", claimed_by: "m:b" }));
  assert.deepEqual(tierFact(mixed, MACHINE, "demo", "fast", undefined), { tier: "standard", count: 1, lane: null }, "the lowest tier that has work; no lane is free");
});

test("the session tier is kept per project beside the active project", () => {
  const env = setup();
  const home = path.join(env.root, "home-x");
  assert.equal(readSessionTier(home, "demo"), null);
  writeActive(home, "demo");
  writeSessionTier(home, "demo", "standard");
  writeSessionTier(home, "other", "deep");
  assert.deepEqual([readActive(home), readSessionTier(home, "demo"), readSessionTier(home, "other")], ["demo", "standard", "deep"]);
  writeActive(home, null);
  assert.equal(readSessionTier(home, "demo"), "standard");
});

function world() {
  const env = setup();
  projectRepo(env);
  writeMachine(env, { user: "sam" });
  return env;
}

const hintsOf = (env, cwd = env.proj) => JSON.parse(lkOkIn(env, cwd, ["--json"])).hints;

test("a claim with --tier is remembered: when only stronger tasks are left the dashboard names the tier and the free lane", () => {
  const env = world();
  const a = makeLane(env, "a");
  makeLane(env, "b");
  const first = lkOk(env, ["new", "task", "--title", "small", "--tier", "standard"]);
  lkOk(env, ["new", "task", "--title", "hard", "--tier", "deep"]);
  assert.deepEqual(hintsOf(env), [], "no session has claimed yet");
  lkOkIn(env, a, ["start", first, "--tier", "standard"]);
  assert.equal(readSessionTier(homeEnv(env, "a").LANEKIT_HOME, "demo"), "standard");
  assert.deepEqual(hintsOf(env), ["only deep tasks are eligible (1): start a deep session in lane b"]);
  assert.match(lkOk(env, []), /^hint: only deep tasks are eligible \(1\): start a deep session in lane b$/m);
  assert.match(lkOk(env, ["status", "--brief"]), /^hint: only deep tasks are eligible/m);
  assert.equal(lk(env, ["claim", "DEMO-0002", "--tier", "standard"]).status, 2);
  lkOk(env, ["claim", "DEMO-0002", "--tier", "deep", "--as", "m:b"]);
  assert.deepEqual(hintsOf(env), []);
});

test("questions for the owner, merged review work and a configured branch that origin lacks each give a hint", () => {
  const env = world();
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, integrationBranch: "main", landBranch: "release" }));
  const a = makeLane(env, "a");
  lkOk(env, ["ask", "--title", "Which colour?", "--who", "sam"]);
  lkOk(env, ["ask", "--title", "Not for the owner", "--who", "laptop"]);
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  lkOkIn(env, a, ["start", id]);
  commitIn(a, "a.txt");
  git(a, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOkIn(env, a, ["done", id]);
  assert.deepEqual(hintsOf(env), ["1 question waits on you: lk ui", "landBranch release is not on origin: name a branch that exists in lanekit.json"]);
  git(a, "push", "-q", "origin", "HEAD:refs/heads/main");
  assert.deepEqual(hintsOf(env), ["1 question waits on you: lk ui", "landBranch release is not on origin: name a branch that exists in lanekit.json"], "nothing is fetched to make a hint");
  git(env.proj, "fetch", "-q", "origin");
  assert.deepEqual(hintsOf(env), ["1 in review is merged: lk reconcile --apply", "1 question waits on you: lk ui", "landBranch release is not on origin: name a branch that exists in lanekit.json"]);
  assert.match(lkOk(env, ["reconcile", "--apply"]), /1 landed/);
  assert.deepEqual(hintsOf(env), ["1 question waits on you: lk ui", "landBranch release is not on origin: name a branch that exists in lanekit.json"]);
});
