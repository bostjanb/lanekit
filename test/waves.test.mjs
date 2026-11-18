import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildState } from "../src/items.mjs";
import { computeWaves, itemWaves, wavesLines } from "../src/waves.mjs";
import { rec } from "./fixtures.mjs";
import { lk, lkOk, setup } from "./helpers.mjs";

const FENCE = "```";
const task = (key, deps = [], paths = []) => ({ key, kind: "task", deps, paths, ref: key });
const question = (key, deps = []) => ({ key, kind: "question", deps, paths: [], ref: key });
const none = () => null;
const shape = (r) => r.waves.map((w) => ({ independent: w.independent, chains: w.chains, gates: w.gates }));

test("wave 1 holds the tasks without an unresolved dependency, each later wave those that depend only on earlier ones", () => {
  assert.deepEqual(computeWaves([], none), { waves: [], cycle: [] });
  const diamond = computeWaves([task("d", ["b", "c"]), task("b", ["a"]), task("c", ["a"]), task("a")], none);
  assert.deepEqual(shape(diamond), [
    { independent: ["a"], chains: [], gates: [] },
    { independent: ["b", "c"], chains: [], gates: [] },
    { independent: ["d"], chains: [], gates: [] },
  ]);
  assert.deepEqual(diamond.waves.map((w) => w.wave), [1, 2, 3]);
  const uneven = computeWaves([task("a"), task("b", ["a"]), task("c", ["b"]), task("e", ["a", "c"])], none);
  assert.deepEqual(uneven.waves.map((w) => w.independent), [["a"], ["b"], ["c"], ["e"]]);
});

test("inside a wave, tasks whose paths overlap, also through a third task, form one chain in input order", () => {
  const r = computeWaves(
    [task("x", [], ["src/a/"]), task("free"), task("w", [], ["src/b/two.js"]), task("z", [], ["src/c/"]), task("y", [], ["src/a/one.js", "src/b/"]), task("later", ["z"], ["src/a/"])],
    none,
  );
  assert.deepEqual(shape(r), [
    { independent: ["free", "z"], chains: [["x", "w", "y"]], gates: [] },
    { independent: ["later"], chains: [], gates: [] },
  ]);
});

test("questions take no wave of their own but gate the waves whose tasks depend on them, after what they depend on", () => {
  const r = computeWaves([question("q"), task("t1", ["q"]), task("t2", ["q"]), question("q2", ["t1"]), task("t3", ["q2"]), task("t4", ["q2", "t2"]), task("t5", ["t1"])], none);
  assert.deepEqual(shape(r), [
    { independent: ["t1", "t2"], chains: [], gates: ["q"] },
    { independent: ["t3", "t4", "t5"], chains: [], gates: ["q2"] },
  ]);
  const chained = computeWaves([question("q1"), question("q2", ["q1"]), task("t", ["q2"])], none);
  assert.deepEqual(shape(chained), [{ independent: ["t"], chains: [], gates: ["q2"] }]);
});

test("a dependency outside the plan gates the wave unless it is resolved", () => {
  const outside = (key) => (key === "EXT-1" ? `ext ${key}` : null);
  const r = computeWaves([task("a", ["EXT-1", "DONE-1"]), task("b", ["DONE-1"]), task("c", ["EXT-1", "a"])], outside);
  assert.deepEqual(shape(r), [
    { independent: ["a", "b"], chains: [], gates: ["ext EXT-1"] },
    { independent: ["c"], chains: [], gates: ["ext EXT-1"] },
  ]);
});

test("tasks in a dependency cycle are left out of the waves and named, the rest are placed", () => {
  const r = computeWaves([task("a", ["b"]), task("b", ["a"]), task("c", ["a"]), task("d")], none);
  assert.deepEqual(r.waves.map((w) => w.independent), [["d"]]);
  assert.deepEqual(r.cycle, ["a", "b", "c"]);
  assert.deepEqual(wavesLines(r, (x) => x).at(-1), "not placed, in a dependency cycle: a, b, c");
});

test("wavesLines prints a legend, one line per wave with its gates and one line per task or chain", () => {
  const r = computeWaves([question("q"), task("a", ["q"], ["src/"]), task("b", [], ["src/x.js"]), task("c"), task("d", ["c"])], none);
  assert.deepEqual(wavesLines(r, (x) => x.toUpperCase()), [
    "waves: the tasks of one wave can run in parallel; a -> b share paths and run one after another",
    "wave 1, gated by Q",
    "  C",
    "  A -> B",
    "wave 2",
    "  D",
  ]);
  assert.deepEqual(wavesLines({ waves: [], cycle: [] }, String), ["waves: no task left to run"]);
});

test("from the store: resolved and dropped items are left out, gaps and other items gate, new items have no id", () => {
  const s = buildState({ config: { idPrefix: "DEMO" }, counters: {}, gaps: new Map([["GAP-0001", "open"], ["GAP-0002", "closed"]]), problems: [] }, [
    rec("DEMO-0001", { kind: "task", title: "landed", state: "landed" }),
    rec("DEMO-0002", { kind: "task", title: "two", state: "claimed", depends_on: ["DEMO-0001", "GAP-0002"] }),
    rec("DEMO-0003", { kind: "task", title: "three", state: "open", depends_on: ["GAP-0001", "DEMO-0009"] }),
    rec("DEMO-0004", { kind: "task", title: "gone", state: "dropped" }),
    rec("DEMO-0005", { kind: "question", title: "answered", state: "answered" }),
    rec("DEMO-0006", { kind: "task", title: "six", state: "open", depends_on: ["DEMO-0005", "DEMO-0002"], handle: "six" }),
    rec("DEMO-0009", { kind: "question", title: "Elsewhere?", state: "open" }),
  ]);
  const ids = ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004", "DEMO-0005", "DEMO-0006"];
  const r = itemWaves(s, ids, { fresh: new Set(["DEMO-0003"]), handles: new Map([["DEMO-0003", "three"]]) });
  assert.deepEqual(r.waves.map((w) => w.independent.map((t) => [t.id, t.handle])), [[["DEMO-0002", null], [null, "three"]], [["DEMO-0006", "six"]]]);
  assert.deepEqual(r.waves[0].gates, [
    { id: "GAP-0001", handle: null, kind: "gap", title: null },
    { id: "DEMO-0009", handle: null, kind: "question", title: "Elsewhere?" },
  ]);
  assert.deepEqual(r.waves[1].gates, []);
});

const PLAN = `---
key: launch
title: Launch
---

${FENCE}lanekit
task: reader
title: Read CSV
paths: [src/reader/]
exit: x

task: parse-head
title: Parse head
paths: [src/parse/]
exit: x

task: parse-body
title: Parse body
paths: [src/parse/body.js]
exit: x

question: vendor
title: Which vendor?
waits_on: sam

task: report
title: Report
depends: [reader, vendor]
exit: x
${FENCE}
`;

test("lk plan check prints the waves after the checks and --json carries them; a failing check prints none", () => {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "plan.md"), PLAN);
  const lines = lkOk(env, ["plan", "check", "plan.md"]).split("\n");
  assert.deepEqual(lines.slice(1), ["ok: 5 entries, 1 warning(s)", lines[2], "wave 1", "  reader", "  parse-head -> parse-body", "wave 2, gated by vendor", "  report"]);
  const json = JSON.parse(lkOk(env, ["plan", "check", "plan.md", "--json"]));
  assert.deepEqual(json.waves.waves[0].chains.map((c) => c.map((t) => t.handle)), [["parse-head", "parse-body"]]);
  assert.deepEqual(json.waves.waves[1].gates, [{ id: null, handle: "vendor", kind: "question", title: "Which vendor?" }]);
  fs.writeFileSync(path.join(env.proj, "plan.md"), PLAN.replace("depends: [reader, vendor]", "depends: [reader, nowhere]"));
  const bad = lk(env, ["plan", "check", "plan.md"]);
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stdout, /wave/);
  assert.equal(JSON.parse(lk(env, ["plan", "check", "plan.md", "--json"]).stdout).waves, null);
});

test("lk plan show prints the waves of what is left, by id, with a question asked from outside the plan as a gate", () => {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "plan.md"), PLAN);
  lkOk(env, ["plan", "apply", "plan.md"]);
  lkOk(env, ["claim", "DEMO-0001"]);
  lkOk(env, ["done", "DEMO-0001", "--landed"]);
  lkOk(env, ["ask", "--title", "Which header?", "--who", "sam", "--blocks", "DEMO-0002"]);
  const text = lkOk(env, ["plan", "show", "launch"]).split("\n");
  assert.deepEqual(text.slice(text.findIndex((l) => l.startsWith("waves:")) + 1), ["wave 1, gated by DEMO-0006, DEMO-0004", "  DEMO-0005", "  DEMO-0002 -> DEMO-0003"]);
  assert.match(lkOk(env, ["plan", "check", "plan.md"]), /wave 1, gated by DEMO-0006, vendor\n  report\n  parse-head -> parse-body/);
  const json = JSON.parse(lkOk(env, ["plan", "show", "launch", "--json"]));
  assert.deepEqual(json.waves.waves.map((w) => w.independent.map((t) => t.id)), [["DEMO-0005"]]);
  assert.match(lkOk(env, ["plan", "show", "launch", "--format", "md"]), /## Waves\n\n- Wave 1 \(gated by DEMO-0006, DEMO-0004\): DEMO-0005; DEMO-0002 -> DEMO-0003\n/);
});
