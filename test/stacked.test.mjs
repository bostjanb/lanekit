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

test("lk accept refuses a task stacked on one that has not landed, before it touches the lane; --force lands it all", () => {
  const env = setup();
  const origin = projectRepo(env);
  const [laneA, laneB] = [makeLane(env, "a"), makeLane(env, "b")];
  // Two stacks by hand: `top` on `base`, each with its review branch.
  const stack = (n) => {
    const base = lkOk(env, ["new", "task", "--title", `base ${n}`, "--paths", `src${n}/`]);
    const top = lkOk(env, ["new", "task", "--title", `on top ${n}`, "--paths", `src${n}/`]);
    lkOkIn(env, laneA, ["start", base]);
    commitIn(laneA, `base${n}.txt`);
    lkOkIn(env, laneA, ["done", base]);
    git(laneA, "push", "-q", "origin", `HEAD:refs/heads/review/${base}`);
    lkOkIn(env, laneB, ["start", top, "--stacked"]);
    commitIn(laneB, `top${n}.txt`);
    lkOkIn(env, laneB, ["done", top]);
    git(laneB, "push", "-q", "origin", `HEAD:refs/heads/review/${top}`);
    for (const lane of [laneA, laneB]) git(lane, "checkout", "-q", "-B", `lane/${path.basename(lane).slice(-1)}`, "origin/main");
    return [base, top];
  };
  const [base, top] = stack(1);
  const main = git(origin, "rev-parse", "main").trim();
  const refused = lkIn(env, laneA, ["accept", top]);
  assert.equal(refused.status, 2);
  assert.equal(refused.stderr.trim(), `lk: ${top} is stacked on ${base}, which is review: its review branch holds that work too; land ${base} first, or use --force to land it all with ${top}`);
  assert.equal(git(origin, "rev-parse", "main").trim(), main);
  assert.equal(git(laneA, "rev-parse", "HEAD").trim(), main);
  for (const id of [base, top]) assert.match(read(env, id), /^state: review$/m);
  // Once the base has landed, the task on top lands as any other.
  assert.match(lkOkIn(env, laneA, ["accept", base]), /^landed /);
  assert.match(lkOkIn(env, laneA, ["accept", top]), /^landed /);
  assert.equal(git(origin, "show", "main:top1.txt"), "x\n");
  // A base that was sent back is named with its state; --force lands the branch as it is.
  const [base2, top2] = stack(2);
  lkOk(env, ["set", base2, "state=open"]);
  assert.match(lkIn(env, laneA, ["accept", top2]).stderr, new RegExp(`${top2} is stacked on ${base2}, which is open: `));
  assert.match(lkOkIn(env, laneA, ["accept", top2, "--force"]), /^landed /);
  assert.equal(git(origin, "show", "main:base2.txt"), "x\n");
  assert.equal(git(origin, "show", "main:top2.txt"), "x\n");
  assert.match(read(env, top2), /^state: landed$/m);
  assert.match(read(env, base2), /^state: open$/m);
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

test("lk next lists below the eligible tasks the first five held ones with their reasons; the JSON is unchanged", () => {
  const env = setup();
  const free = lkOk(env, ["new", "task", "--title", "free", "--paths", "docs/"]);
  assert.equal(lkOk(env, ["next"]), `${free}  p50  stamp=-  paths=docs/  free`);
  const a = lkOk(env, ["new", "task", "--title", "base", "--paths", "src/"]);
  const b = lkOk(env, ["new", "task", "--title", "second base", "--paths", "lib/"]);
  for (const id of [a, b]) {
    lkOk(env, ["claim", id]);
    lkOk(env, ["done", id]);
  }
  const over = lkOk(env, ["new", "task", "--title", "over both", "--paths", "src/a.ts,lib/b.ts", "--priority", "5"]);
  const dep = lkOk(env, ["new", "task", "--title", "needs the base", "--depends", a, "--waits-on", "user"]);
  const dev = lkOk(env, ["new", "task", "--title", "dev work", "--lane", "dev", "--paths", "src/x/"]);
  const held = [
    `${over}  p5  paths overlap ${a}; paths overlap ${b}  over both`,
    `${dep}  p50  depends on unresolved ${a}; waits on user  needs the base`,
    `${dev}  p50  paths overlap ${a}  dev work`,
  ];
  assert.equal(lkOk(env, ["next"]), `${free}  p50  stamp=-  paths=docs/  free\n\nheld: 3\n${held.join("\n")}`);
  // A task of the other lane kind and a task held by its plan are not what this lane waits for.
  lkOk(env, ["new", "plan", "--title", "Later", "--id", "later"]);
  lkOk(env, ["new", "task", "--title", "planned", "--plan", "later", "--paths", "src/p/"]);
  lkOk(env, ["plan", "pause", "later"]);
  assert.equal(lkOk(env, ["next", "--lane", "server"]), `${free}  p50  stamp=-  paths=docs/  free\n\nheld: 2\n${held.slice(0, 2).join("\n")}`);
  // Over five, the heading says so; with nothing eligible the first line stays as it was.
  const more = [0, 1, 2].map((i) => lkOk(env, ["new", "task", "--title", `more ${i}`, "--paths", "src/m/"]));
  lkOk(env, ["claim", free]);
  const text = lkOk(env, ["next"]);
  assert.equal(text, `no eligible tasks\n\nheld: 6, the first 5\n${[...held, ...more.slice(0, 2).map((id, i) => `${id}  p50  paths overlap ${a}  more ${i}`)].join("\n")}`);
  assert.deepEqual(JSON.parse(lkOk(env, ["next", "--json"])), []);
  lkOk(env, ["release", free]);
  assert.deepEqual(JSON.parse(lkOk(env, ["next", "--json"])).map((t) => t.id), [free]);
});

test("the brief of a task stacked on two tasks names the branch the lane was cut from and both tasks", () => {
  const env = setup();
  const a = lkOk(env, ["new", "task", "--title", "base", "--paths", "src/"]);
  const b = lkOk(env, ["new", "task", "--title", "second base", "--paths", "lib/"]);
  for (const id of [a, b]) {
    lkOk(env, ["claim", id]);
    lkOk(env, ["done", id]);
  }
  const over = lkOk(env, ["new", "task", "--title", "over both", "--paths", "src/a.ts,lib/b.ts"]);
  lkOk(env, ["claim", over, "--stacked"]);
  assert.match(read(env, over), new RegExp(`^stacked_on: \\[${a}, ${b}\\]$`, "m"));
  assert.match(lkOk(env, ["brief", over]), new RegExp(`^Cut from: origin/review/${a} \\(stacked on ${a}, ${b}\\)$`, "m"));
});
