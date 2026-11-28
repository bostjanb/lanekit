import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { eligibleTasks, ineligibility } from "../src/eligibility.mjs";
import { buildState } from "../src/items.mjs";
import { lk, lkOk, setup } from "./helpers.mjs";

const rec = (n, fm) => ({ file: `items/DEMO-000${n}.md`, stem: `DEMO-000${n}`, dir: "items", fm: { id: `DEMO-000${n}`, kind: "task", title: `t${n}`, state: "open", created: "2026-06-01", ...fm }, body: "" });
const world = (records, serialPaths = ["db/migrations/"]) => buildState({ config: { idPrefix: "DEMO", serialPaths }, counters: {}, gaps: new Map(), problems: [] }, records);

test("two open tasks on one chain: one is eligible while the other waits for it", () => {
  const state = world([rec(1, { paths: ["db/migrations/a/"] }), rec(2, { paths: ["db/migrations/b/"] }), rec(3, { paths: ["src/"] })]);
  assert.deepEqual(eligibleTasks(state).map((r) => r.stem), ["DEMO-0001", "DEMO-0002", "DEMO-0003"]);
  const claimed = world([rec(1, { state: "claimed", claimed_by: "m:a", paths: ["db/migrations/a/"] }), rec(2, { paths: ["db/migrations/b/"] }), rec(3, { paths: ["src/"] })]);
  assert.deepEqual(eligibleTasks(claimed).map((r) => r.stem), ["DEMO-0003"]);
  assert.deepEqual(ineligibility(claimed, claimed.byId.get("DEMO-0002")), ["serial path db/migrations/ is held by DEMO-0001"]);
});

test("without serialPaths the same two tasks are both eligible", () => {
  const state = world([rec(1, { state: "claimed", claimed_by: "m:a", paths: ["db/migrations/a/"] }), rec(2, { paths: ["db/migrations/b/"] })], []);
  assert.deepEqual(eligibleTasks(state).map((r) => r.stem), ["DEMO-0002"]);
});

test("a task in review holds the chain until it lands, and a stacked claim does not skip it", () => {
  const state = world([rec(1, { state: "review", claimed_by: "m:a", paths: ["db/migrations/a/"] }), rec(2, { depends_on: ["DEMO-0001"], paths: ["db/migrations/a/"] }), rec(3, { paths: ["db/"] })]);
  assert.deepEqual(ineligibility(state, state.byId.get("DEMO-0002"), undefined, { stacked: true }), ["serial path db/migrations/ is held by DEMO-0001"]);
  assert.deepEqual(ineligibility(state, state.byId.get("DEMO-0003"), undefined, { stacked: true }), ["serial path db/migrations/ is held by DEMO-0001"]);
  const landed = world([rec(1, { state: "landed", paths: ["db/migrations/a/"] }), rec(2, { depends_on: ["DEMO-0001"], paths: ["db/migrations/a/"] })]);
  assert.deepEqual(ineligibility(landed, landed.byId.get("DEMO-0002")), []);
});

test("lk claim --stacked is refused on a serial path", () => {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, serialPaths: ["db/migrations/"] }));
  const a = lkOk(env, ["new", "task", "--title", "base", "--paths", "db/migrations/a/"]);
  const b = lkOk(env, ["new", "task", "--title", "next", "--paths", "db/migrations/a/", "--depends", a]);
  lkOk(env, ["claim", a]);
  lkOk(env, ["done", a]);
  const r = lk(env, ["claim", b, "--stacked"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /serial path db\/migrations\/ is held by/);
});

const FENCE = "```";
const doc = (env, second) => {
  const text = `---
key: demo
title: Demo
---

${FENCE}lanekit
task: first
title: First
paths: [db/migrations/a/]
exit: x

task: second
title: Second
paths: [db/migrations/b/]
${second}exit: x
${FENCE}
`;
  fs.writeFileSync(path.join(env.proj, "plan.md"), text);
  return text;
};

test("lk plan check reports two unchained tasks on a serial path as an error", () => {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, serialPaths: ["db/migrations/"] }));
  doc(env, "");
  const file = path.join(env.proj, "plan.md");
  const r = lk(env, ["plan", "check", file]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /tasks first and second are both on the serial path db\/migrations\/ and have no dependency between them/);
  doc(env, "depends: [first]\n");
  assert.equal(lk(env, ["plan", "check", file]).status, 0);
});

test("without serialPaths the plan check of disjoint paths stays quiet", () => {
  const env = setup();
  doc(env, "");
  assert.equal(lk(env, ["plan", "check", path.join(env.proj, "plan.md")]).status, 0);
});

test("serialPaths must be a list of paths inside the project", () => {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, serialPaths: ["../x"] }));
  assert.notEqual(lk(env, ["check"]).status, 0);
});
