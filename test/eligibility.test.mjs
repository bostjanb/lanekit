import assert from "node:assert/strict";
import test from "node:test";
import { eligibleTasks, heldTasks, ineligibility, lostBases, passedTip, stackOf, stackedTake, workerReview } from "../src/eligibility.mjs";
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
const mk = (records, gaps = [], config = {}) =>
  buildState({ config: { idPrefix: "DEMO", ...config }, counters: {}, gaps: new Map(gaps), problems: [] }, records);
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

// A task in review as the worker leaves it: its run record names the commit and the verdict.
const TIP = "a".repeat(40);
const runLine = (tip = TIP, verdict = "pass", state = "review") =>
  `- 2026-01-02T00:00:00.000Z m:s ${state} commits=${"0".repeat(40)}..${tip} result=lane=s model=m1 sessions=s1 turns=3 cost=$0.0100 verdict=${verdict} gate=pass`;
const reviewed = (id, extra = {}, lines = [runLine()]) => ({
  ...rec(id, { state: "review", claimed_by: "m:s", ...extra }),
  body: `text\n\n## Runs\n\n${lines.join("\n")}\n`,
});

test("passedTip: the commit of the last review record, only with the worker's verdict pass", () => {
  const tip = (r) => passedTip(r);
  assert.equal(tip(reviewed("DEMO-0001")), TIP);
  assert.equal(tip(reviewed("DEMO-0001", {}, [runLine(TIP, "skipped")])), null);
  assert.equal(tip(reviewed("DEMO-0001", {}, [runLine(TIP, "none")])), null);
  assert.equal(tip(reviewed("DEMO-0001", {}, [runLine(TIP, "fix")])), null);
  // the last review record counts, not an earlier one
  assert.equal(tip(reviewed("DEMO-0001", {}, [runLine("b".repeat(40), "skipped"), runLine()])), TIP);
  assert.equal(tip(reviewed("DEMO-0001", {}, [runLine(), runLine("b".repeat(40), "skipped")])), null);
  // a record of another kind after it does not hide it
  assert.equal(tip(reviewed("DEMO-0001", {}, [runLine(), "- 2026-01-03T00:00:00.000Z m:s precheck pass"])), TIP);
  // a red result, another state, a short commit name, no record at all
  assert.equal(tip(reviewed("DEMO-0001", { result_red: "true" })), null);
  assert.equal(tip(reviewed("DEMO-0001", { state: "claimed" })), null);
  assert.equal(tip(reviewed("DEMO-0001", { state: "landed" })), null);
  assert.equal(tip(reviewed("DEMO-0001", {}, [runLine("abc1234")])), null);
  assert.equal(tip(rec("DEMO-0001", { state: "review" })), null);
  assert.equal(tip(undefined), null);
  // a record written by hand: the words in a note or in a summary are not the worker's verdict
  const byHand = `- 2026-01-02T00:00:00.000Z m:a review commits=${"0".repeat(40)}..${TIP} result=built it`;
  assert.equal(tip(reviewed("DEMO-0001", {}, [`${byHand} \u2014 verdict=pass gate=pass`])), null);
  assert.equal(tip(reviewed("DEMO-0001", {}, [`${byHand} verdict=pass`])), null);
  // a verdict in the result document is a reviewer's by hand, and names no commit
  assert.equal(tip({ ...rec("DEMO-0001", { state: "review" }), body: "## Result\n\nverdict: pass\n" }), null);
});

test("stackedTake: only a task held by nothing but path overlap with tasks in review that passed", () => {
  const take = (records, id = "DEMO-0009", { lane = "server", max = 2, config = {} } = {}) => {
    const state = mk(records, [], config);
    return stackedTake(state, state.byId.get(id), lane, max);
  };
  const base = reviewed("DEMO-0001", { paths: ["src/a/"] });
  const second = reviewed("DEMO-0002", { paths: ["src/b/"] });
  const task = (extra = {}) => rec("DEMO-0009", { paths: ["src/a/x.mjs", "src/b/y.mjs"], ...extra });
  assert.deepEqual(take([base, task()]), ["DEMO-0001"]);
  assert.deepEqual(take([base, second, task()]), ["DEMO-0001", "DEMO-0002"]);
  // an eligible task is not a stacked take, and neither is one that is not open
  assert.equal(take([task()]), null);
  assert.equal(take([base, task({ state: "needs-input" })]), null);
  // a reason that names a claimed task
  assert.equal(take([base, rec("DEMO-0003", { state: "claimed", claimed_by: "m:b", paths: ["src/b/"] }), task()]), null);
  // a review without the worker's pass, or with a red result
  assert.equal(take([base, reviewed("DEMO-0002", { paths: ["src/b/"] }, [runLine(TIP, "skipped")]), task()]), null);
  assert.equal(take([reviewed("DEMO-0001", { paths: ["src/a/"], result_red: "true" }), task()]), null);
  assert.equal(take([rec("DEMO-0001", { state: "review", paths: ["src/a/"] }), task()]), null);
  // a serial path, also when the task in review passed
  const serial = { config: { serialPaths: ["db/migrations/"] } };
  assert.equal(take([reviewed("DEMO-0001", { paths: ["db/migrations/1.sql"] }), rec("DEMO-0009", { paths: ["db/migrations/2.sql"] })], "DEMO-0009", serial), null);
  assert.equal(take([base, reviewed("DEMO-0002", { paths: ["db/migrations/1.sql"] }), task({ paths: ["src/a/x.mjs", "db/migrations/2.sql"] })], "DEMO-0009", serial), null);
  // any other reason next to the overlap: a dependency (also one in review), waits_on, the lane, the plan
  assert.equal(take([base, second, task({ paths: ["src/a/x.mjs"], depends_on: ["DEMO-0002"] })]), null);
  assert.equal(take([base, rec("DEMO-0003"), task({ depends_on: ["DEMO-0003"] })]), null);
  assert.equal(take([base, task({ waits_on: "an answer" })]), null);
  assert.equal(take([base, task({ lane: "dev" })]), null);
  assert.deepEqual(take([base, task({ lane: "dev" })], "DEMO-0009", { lane: "dev" }), ["DEMO-0001"]);
  assert.equal(take([rec("p", { state: "waiting" }, "plan"), base, task({ plan: "p" })]), null);
  assert.equal(take([rec("p", { state: "draft" }, "plan"), base, task({ plan: "p" })]), null);
  // the number of tasks: bundle.maxStack, and 0 is never
  const third = reviewed("DEMO-0003", { paths: ["src/c/"] });
  const wide = task({ paths: ["src/a/x.mjs", "src/b/y.mjs", "src/c/z.mjs"] });
  assert.equal(take([base, second, third, wide]), null);
  assert.deepEqual(take([base, second, third, wide], "DEMO-0009", { max: 3 }), ["DEMO-0001", "DEMO-0002", "DEMO-0003"]);
  assert.equal(take([base, second, task()], "DEMO-0009", { max: 1 }), null);
  assert.equal(take([base, task()], "DEMO-0009", { max: 0 }), null);
  assert.equal(take([base, task()], "DEMO-0009", { max: null }), null);
  assert.equal(stackedTake(mk([base, task()]), task(), "server", undefined), null);
});

test("workerReview: a task in review whose last review record is the worker's, whatever its verdict", () => {
  const byHand = "- 2026-01-03T00:00:00.000Z m:b review";
  for (const verdict of ["pass", "skipped", "none"]) assert.equal(workerReview(reviewed("DEMO-0001", {}, [runLine(TIP, verdict)])), true, verdict);
  assert.equal(workerReview(reviewed("DEMO-0001", { stacked_on: ["DEMO-0002"], result_red: "true" })), true);
  // the last record counts: a task the worker built and somebody finished by hand is theirs, and the other way round
  assert.equal(workerReview(reviewed("DEMO-0001", {}, [runLine(), byHand])), false);
  assert.equal(workerReview(reviewed("DEMO-0001", {}, [byHand, runLine()])), true);
  assert.equal(workerReview(reviewed("DEMO-0001", {}, [byHand])), false);
  assert.equal(workerReview(reviewed("DEMO-0001", {}, [`${byHand} \u2014 result=lane=s model=m1 sessions=s1 turns=3 cost=$0.0100 verdict=pass gate=pass`])), false);
  assert.equal(workerReview(rec("DEMO-0001", { state: "review" })), false);
  // only while the task is in review, and only a task
  assert.equal(workerReview(reviewed("DEMO-0001", { state: "open" })), false);
  assert.equal(workerReview(reviewed("DEMO-0001", { state: "claimed" })), false);
  assert.equal(workerReview({ ...reviewed("DEMO-0001"), fm: { ...reviewed("DEMO-0001").fm, kind: "question" } }), false);
  assert.equal(workerReview(undefined), false);
});

test("stackedTake counts the tasks under a base: what its branch was cut from has not landed either", () => {
  const under = reviewed("DEMO-0001", { paths: ["src/a/"] });
  const base = reviewed("DEMO-0002", { paths: ["src/b/"], stacked_on: ["DEMO-0001"] });
  const task = rec("DEMO-0009", { paths: ["src/b/y.mjs"] });
  const take = (records, max = 2) => {
    const state = mk(records);
    return stackedTake(state, state.byId.get("DEMO-0009"), "server", max);
  };
  assert.deepEqual(stackOf(mk([under, base, task]), ["DEMO-0002"]), ["DEMO-0002", "DEMO-0001"]);
  // the task is recorded on the one it overlaps, and both count
  assert.deepEqual(take([under, base, task]), ["DEMO-0002"]);
  assert.equal(take([under, base, task], 1), null);
  // a landed task under the base is in the work branch and does not count
  assert.deepEqual(take([rec("DEMO-0001", { state: "landed" }), base, task], 1), ["DEMO-0002"]);
  // the task under the base must have passed too, and must still be there
  assert.equal(take([reviewed("DEMO-0001", { paths: ["src/a/"] }, [runLine(TIP, "none")]), base, task]), null);
  assert.equal(take([rec("DEMO-0001", { state: "claimed", claimed_by: "m:b" }), base, task]), null);
  assert.equal(take([base, task]), null);
});

test("lostBases: the tasks of stacked_on that left review without landing", () => {
  const state = mk([
    rec("DEMO-0001", { state: "review" }),
    rec("DEMO-0002", { state: "landed" }),
    rec("DEMO-0003"),
    rec("DEMO-0004", { state: "claimed", claimed_by: "m:b" }),
    rec("DEMO-0005", { state: "dropped" }),
    rec("DEMO-0006", { state: "needs-input" }),
  ]);
  const lost = (on) => lostBases(state, rec("DEMO-0009", { state: "claimed", stacked_on: on }));
  assert.deepEqual(lost(["DEMO-0001", "DEMO-0002"]), []);
  assert.deepEqual(lost(["DEMO-0001", "DEMO-0003"]), ["DEMO-0003"]);
  assert.deepEqual(lost(["DEMO-0004", "DEMO-0005", "DEMO-0006", "DEMO-0007"]), ["DEMO-0004", "DEMO-0005", "DEMO-0006", "DEMO-0007"]);
  assert.deepEqual(lostBases(state, rec("DEMO-0009")), []);
});

test("heldTasks: the open tasks a lane waits for, by priority, each with its reasons", () => {
  const state = mk([
    rec("p", { state: "waiting" }, "plan"),
    rec("DEMO-0001", { state: "review", paths: ["src/a/"] }),
    rec("DEMO-0002", { state: "claimed", claimed_by: "m:b", paths: ["src/b/"] }),
    rec("DEMO-0003", { priority: "20", paths: ["src/a/x.mjs", "src/b/y.mjs"] }),
    rec("DEMO-0004", { priority: "5", depends_on: ["DEMO-0002"] }),
    rec("DEMO-0005", { priority: "5", waits_on: "an answer" }),
    rec("DEMO-0006"),
    rec("DEMO-0007", { lane: "dev", paths: ["src/a/"] }),
    rec("DEMO-0008", { plan: "p", paths: ["src/a/"] }),
    rec("DEMO-0009", { state: "needs-input", paths: ["src/a/"] }),
  ]);
  const held = (lane) => heldTasks(state, lane).map((h) => [h.rec.stem, h.reasons]);
  assert.deepEqual(held("server"), [
    ["DEMO-0004", ["depends on unresolved DEMO-0002"]],
    ["DEMO-0005", ["waits on an answer"]],
    ["DEMO-0003", ["paths overlap DEMO-0001", "paths overlap DEMO-0002"]],
  ]);
  // without a lane kind, and in a dev lane, the dev task is held too; the plan's task never
  assert.deepEqual(held(undefined).at(-1), ["DEMO-0007", ["paths overlap DEMO-0001"]]);
  assert.equal(held("dev").length, 4);
  assert.equal(heldTasks(mk([rec("DEMO-0001")]), "server").length, 0);
});
