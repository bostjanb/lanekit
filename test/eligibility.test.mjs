import assert from "node:assert/strict";
import test from "node:test";
import { eligibleTasks, ineligibility } from "../src/eligibility.mjs";
import { buildState, overlaps } from "../src/items.mjs";

const rec = (id, extra = {}, kind = "task") => {
  const dir = kind === "plan" ? "plans" : "items";
  return {
    file: `${dir}/${id}.md`,
    stem: id,
    dir,
    fm: { id, kind, title: `t ${id}`, state: kind === "plan" ? "active" : "open", created: "2026-01-01", ...extra },
    body: "",
  };
};
const mk = (records, gaps = []) =>
  buildState({ config: { idPrefix: "DEMO" }, counters: {}, gaps: new Map(gaps), problems: [] }, records);
const ids = (state, lane) => eligibleTasks(state, lane).map((r) => r.stem);

test("path overlap truth table", () => {
  const table = [
    ["src/a/", "src/a/b.ts", true],
    ["src/a/b.ts", "src/a/", true],
    ["src/a", "src/a/b.ts", true],
    ["src/a", "src/ab", false],
    ["src/a/", "src/ab", false],
    ["src/a", "src/a", true],
    ["src/a", "src/a/", true],
    ["src/a/b", "src/a/c", false],
    ["src", "src/a/b/c.ts", true],
    ["lib/x.ts", "src/x.ts", false],
  ];
  for (const [a, b, want] of table) {
    assert.equal(overlaps(a, b), want, `${a} vs ${b}`);
    assert.equal(overlaps(b, a), want, `${b} vs ${a}`);
  }
});

test("eligible: a plain open task is eligible", () => {
  assert.deepEqual(ids(mk([rec("DEMO-0001")])), ["DEMO-0001"]);
});

test("eligible condition 1: state must be open", () => {
  const states = ["claimed", "needs-input", "review", "landed", "dropped"];
  const state = mk(states.map((s, i) => rec(`DEMO-000${i + 1}`, { state: s })));
  assert.deepEqual(ids(state), []);
});

test("eligible condition 2: every dependency must be resolved, unknown ids are not", () => {
  const state = mk(
    [
      rec("DEMO-0001", { state: "landed" }),
      rec("DEMO-0002", { state: "dropped" }),
      rec("DEMO-0003", { state: "review" }),
      rec("DEMO-0004", { depends_on: ["DEMO-0001"] }),
      rec("DEMO-0005", { depends_on: ["DEMO-0001", "DEMO-0002"] }),
      rec("DEMO-0006", { depends_on: ["DEMO-0003"] }),
      rec("DEMO-0007", { depends_on: ["NOPE-1"] }),
      rec("DEMO-0008", { depends_on: ["GAP-0001"] }),
      rec("DEMO-0009", { depends_on: ["GAP-0002"] }),
      rec("DEMO-0010", { depends_on: ["a-plan"] }),
      rec("a-plan", {}, "plan"),
      rec("DEMO-0011", { depends_on: ["q-done"] }),
      rec("q-done", {}, "plan"),
    ],
    [
      ["GAP-0001", "closed"],
      ["GAP-0002", "open"],
    ],
  );
  assert.deepEqual(ids(state), ["DEMO-0004", "DEMO-0008"]);
  state.byId.get("q-done").fm.state = "done";
  state.byId.get("a-plan").fm.state = "done";
  assert.deepEqual(ids(state), ["DEMO-0004", "DEMO-0008", "DEMO-0010", "DEMO-0011"]);
});

test("eligible condition 3: waits_on must be empty", () => {
  const state = mk([rec("DEMO-0001", { waits_on: "user" }), rec("DEMO-0002", { waits_on: "" }), rec("DEMO-0003")]);
  assert.deepEqual(ids(state), ["DEMO-0002", "DEMO-0003"]);
});

test("eligible condition 4: lane must be any or the requested lane", () => {
  const state = mk([
    rec("DEMO-0001", { lane: "dev" }),
    rec("DEMO-0002", { lane: "server" }),
    rec("DEMO-0003", { lane: "any" }),
    rec("DEMO-0004"),
  ]);
  assert.deepEqual(ids(state, "dev"), ["DEMO-0001", "DEMO-0003", "DEMO-0004"]);
  assert.deepEqual(ids(state, "server"), ["DEMO-0002", "DEMO-0003", "DEMO-0004"]);
  assert.deepEqual(ids(state), ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004"]);
});

test("eligible condition 5: paths must not overlap a claimed or review task", () => {
  const state = mk([
    rec("DEMO-0001", { state: "claimed", claimed_by: "x", paths: ["src/a/"] }),
    rec("DEMO-0002", { state: "review", paths: ["lib/"] }),
    rec("DEMO-0003", { state: "needs-input", paths: ["docs/"] }),
    rec("DEMO-0004", { paths: ["src/a/b.ts"] }),
    rec("DEMO-0005", { paths: ["lib"] }),
    rec("DEMO-0006", { paths: ["docs/x.md"] }),
    rec("DEMO-0007", { paths: ["src/ab"] }),
    rec("DEMO-0008"),
  ]);
  assert.deepEqual(ids(state), ["DEMO-0006", "DEMO-0007", "DEMO-0008"]);
  assert.match(ineligibility(state, state.byId.get("DEMO-0004")).join(), /paths overlap DEMO-0001/);
});

test("order: priority, then plan phase order within a plan, then id number", () => {
  const state = mk([
    rec("p", { phases: ["one", "two"] }, "plan"),
    rec("DEMO-0001", { plan: "p", phase: "two" }),
    rec("DEMO-0002", { plan: "p", phase: "one" }),
    rec("DEMO-0003", { priority: "10" }),
    rec("DEMO-0004", { plan: "p", phase: "one" }),
    rec("DEMO-0005", { priority: "90" }),
  ]);
  assert.deepEqual(ids(state), ["DEMO-0003", "DEMO-0002", "DEMO-0004", "DEMO-0001", "DEMO-0005"]);
});
