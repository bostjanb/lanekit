import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { eligibleTasks, ineligibility, overlapBases } from "../src/eligibility.mjs";
import { buildState } from "../src/items.mjs";
import { commitIn, git, lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const read = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

function rec(id, fm) {
  return { file: `items/${id}.md`, stem: id, dir: "items", fm: { id, created: "2026-06-01", ...fm }, body: "" };
}
const world = (records) => buildState({ config: { idPrefix: "DEMO" }, counters: {}, gaps: new Map(), problems: [] }, records);
const t = (n, fm) => rec(`DEMO-000${n}`, { kind: "task", title: `t${n}`, state: "open", ...fm });

test("a stacked claim passes only when every unresolved dependency is a task in review", () => {
  const state = world([
    t(1, { state: "review", claimed_by: "m:a", paths: ["src/"] }),
    t(2, { depends_on: ["DEMO-0001"], paths: ["src/"] }),
    t(3, { state: "claimed", claimed_by: "m:b" }),
    t(4, { depends_on: ["DEMO-0003"] }),
    rec("DEMO-0005", { kind: "question", title: "q", state: "open" }),
    t(6, { depends_on: ["DEMO-0001", "DEMO-0005"] }),
  ]);
  const by = (n, opts) => ineligibility(state, state.byId.get(`DEMO-000${n}`), undefined, opts);
  assert.ok(by(2).some((r) => /depends on unresolved DEMO-0001/.test(r)));
  assert.deepEqual(by(2, { stacked: true }), []);
  assert.ok(by(4, { stacked: true }).some((r) => /DEMO-0003/.test(r)));
  assert.ok(by(6, { stacked: true }).some((r) => /DEMO-0005|DEMO-0001/.test(r)));
  assert.equal(eligibleTasks(state).some((r) => r.stem === "DEMO-0002"), false);
});

test("a stacked claim never overlaps with its own base but still conflicts with other work", () => {
  const state = world([
    t(1, { state: "review", claimed_by: "m:a", paths: ["src/"] }),
    t(2, { state: "claimed", claimed_by: "m:b", paths: ["src/x/"] }),
    t(3, { depends_on: ["DEMO-0001"], paths: ["src/"] }),
  ]);
  const reasons = ineligibility(state, state.byId.get("DEMO-0003"), undefined, { stacked: true });
  assert.deepEqual(reasons, ["paths overlap DEMO-0002"]);
});

test("lk claim --stacked records stacked_on and the dashboard shows it; plain claim is still refused", () => {
  const env = setup();
  const a = lkOk(env, ["new", "task", "--title", "base", "--paths", "src/"]);
  const b = lkOk(env, ["new", "task", "--title", "on top", "--paths", "src/", "--depends", a]);
  lkOk(env, ["claim", a]);
  assert.equal(lk(env, ["claim", b, "--stacked"]).status, 2);
  lkOk(env, ["done", a]);
  assert.equal(lk(env, ["claim", b]).status, 2);
  lkOk(env, ["claim", b, "--stacked"]);
  assert.match(read(env, b), new RegExp(`^stacked_on: \\[${a}\\]$`, "m"));
  assert.match(lkOk(env, []), new RegExp(`${b}  on top  stacked on ${a}`));
  assert.deepEqual(JSON.parse(lkOk(env, ["--json"])).working.find((w) => w.id === b).stackedOn, [a]);
  assert.deepEqual(JSON.parse(lkOk(env, ["check", "--json"])).warnings, []);
  lkOk(env, ["reject", a, "--note", "redo"]);
  const warned = JSON.parse(lkOk(env, ["check", "--json"])).warnings;
  assert.deepEqual(warned, [`${b} is stacked on ${a}, which was rejected or released`]);
  lkOk(env, ["release", b]);
  assert.doesNotMatch(read(env, b), /stacked_on/);
});

test("check warns about old claims and reviews, resolved dependencies that still wait, and stays at exit 0", () => {
  const env = setup();
  const a = lkOk(env, ["new", "task", "--title", "old claim"]);
  const r = lkOk(env, ["new", "task", "--title", "old review"]);
  const d = lkOk(env, ["new", "task", "--title", "dep"]);
  const w = lkOk(env, ["new", "task", "--title", "waits", "--depends", d, "--waits-on", "user"]);
  lkOk(env, ["claim", a]);
  lkOk(env, ["claim", r]);
  lkOk(env, ["done", r]);
  lkOk(env, ["set", a, `claimed_at=${new Date(Date.now() - 25 * 3600000).toISOString()}`]);
  lkOk(env, ["set", r, `claimed_at=${new Date(Date.now() - 49 * 3600000).toISOString()}`]);
  lkOk(env, ["claim", d]);
  lkOk(env, ["done", d, "--landed"]);
  const res = lk(env, ["check", "--json"]);
  assert.equal(res.status, 0);
  const { warnings, ok } = JSON.parse(res.stdout);
  assert.equal(ok, true);
  assert.deepEqual(warnings, [
    `claim older than 24h: ${a} (tester)`,
    `review older than 48h: ${r} (tester)`,
    `${w} has all dependencies resolved but still waits on user`,
  ]);
  assert.match(lkOk(env, ["check"]), /^ok\nwarning: claim older than 24h/);
});

test("lk start --stacked cuts the lane from the base's review branch and refuses without it", () => {
  const env = setup();
  const origin = projectRepo(env);
  const a = lkOk(env, ["new", "task", "--title", "base", "--paths", "src/"]);
  const b = lkOk(env, ["new", "task", "--title", "on top", "--paths", "src/", "--depends", a]);
  const laneA = makeLane(env, "a");
  const laneB = makeLane(env, "b");
  lkOkIn(env, laneA, ["start", a]);
  commitIn(laneA, "base.txt");
  lkOkIn(env, laneA, ["done", a]);
  const refused = lkIn(env, laneB, ["start", b, "--stacked"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /origin\/review\/.* does not exist/);
  git(laneA, "push", "-q", "origin", `HEAD:refs/heads/review/${a}`);
  lkOkIn(env, laneB, ["start", b, "--stacked"]);
  assert.equal(git(laneB, "rev-parse", "HEAD").trim(), git(origin, "rev-parse", `refs/heads/review/${a}`).trim());
  assert.match(read(env, b), new RegExp(`^stacked_on: \\[${a}\\]$`, "m"));
  assert.equal(lkIn(env, laneB, ["start", "--stacked"]).status, 2);
});

test("a stacked claim may overlap items in review, records them, and still refuses a claimed collision", () => {
  const state = world([
    t(1, { state: "review", claimed_by: "m:a", paths: ["src/a/"] }),
    t(2, { state: "review", claimed_by: "m:a", paths: ["src/b/"] }),
    t(3, { state: "open", paths: ["src/a/"] }),
    t(4, { paths: ["src/a/x.ts", "src/b/"] }),
    t(5, { state: "claimed", claimed_by: "m:b", paths: ["src/b/y.ts"] }),
    t(6, { paths: ["src/a/"] }),
  ]);
  const by = (n, opts) => ineligibility(state, state.byId.get(`DEMO-000${n}`), undefined, opts);
  assert.deepEqual(by(4, { stacked: true }), ["paths overlap DEMO-0005"]);
  assert.ok(by(4).some((r) => /overlap DEMO-0001/.test(r)));
  assert.deepEqual(by(6, { stacked: true }), []);
  assert.deepEqual(by(6), ["paths overlap DEMO-0001"]);
  assert.deepEqual(overlapBases(state, state.byId.get("DEMO-0004")), ["DEMO-0001", "DEMO-0002"]);
  assert.equal(eligibleTasks(state).some((r) => r.stem === "DEMO-0003"), false);
});

test("lk claim --stacked over review overlap records stacked_on and then locks its paths", () => {
  const env = setup();
  const a = lkOk(env, ["new", "task", "--title", "base", "--paths", "src/"]);
  const b = lkOk(env, ["new", "task", "--title", "on top", "--paths", "src/x/"]);
  const c = lkOk(env, ["new", "task", "--title", "other", "--paths", "src/x/y.ts"]);
  lkOk(env, ["claim", a]);
  lkOk(env, ["done", a]);
  assert.equal(lk(env, ["claim", b]).status, 2);
  lkOk(env, ["claim", b, "--stacked"]);
  assert.match(read(env, b), new RegExp(`stacked_on:.*${a}`));
  assert.match(lkOk(env, ["show", b]), new RegExp(a));
  assert.equal(lk(env, ["claim", c, "--stacked"]).status, 2);
});
