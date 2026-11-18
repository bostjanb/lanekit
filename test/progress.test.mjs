import assert from "node:assert/strict";
import test from "node:test";
import { buildState } from "../src/items.mjs";
import { bar, forecast, forecastText, planProgress, roughNote, summarise, velocity, weights } from "../src/progress.mjs";

const NOW = new Date("2026-06-15T12:00:00.000Z");
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000).toISOString();

function rec(id, fm, dir = "items") {
  return { file: `${dir}/${id}.md`, stem: id, dir, fm: { id, created: "2026-06-01", ...fm }, body: "" };
}

const task = (n, fm) => rec(`DEMO-${String(n).padStart(4, "0")}`, { kind: "task", title: `task ${n}`, state: "open", ...fm });
const question = (n, fm) => rec(`DEMO-${String(n).padStart(4, "0")}`, { kind: "question", title: `question ${n}`, state: "open", ...fm });
const plan = (key, fm) => rec(key, { kind: "plan", title: key, state: "active", ...fm }, "plans");
const world = (records) => buildState({ config: { idPrefix: "DEMO" }, counters: {}, gaps: new Map(), problems: [] }, records);

test("bar is exact at 0 and 100 percent and never full before done equals total", () => {
  assert.equal(bar(0, 0, 10, 10), "░".repeat(10));
  assert.equal(bar(10, 0, 10, 10), "█".repeat(10));
  assert.equal(bar(0, 0, 0, 6), "░".repeat(6));
  assert.equal(bar(5, 0, 10, 10), "█████░░░░░");
  assert.equal(bar(3, 2, 10, 10), "███▓▓░░░░░");
  assert.equal(bar(0, 4, 10, 10), "▓▓▓▓░░░░░░");
  assert.equal(bar(0, 10, 10, 10), "▓".repeat(10));
  assert.equal(bar(999, 0, 1000, 10), "█".repeat(9) + "░");
  assert.equal(bar(1, 0, 1000, 10), "█" + "░".repeat(9));
  for (const [d, f, t] of [[0, 0, 7], [1, 1, 7], [6, 0, 7], [6, 1, 7], [7, 0, 7], [2.5, 0.5, 9]]) {
    for (const w of [1, 5, 20]) {
      const b = bar(d, f, t, w);
      assert.equal([...b].length, w);
      assert.equal(b === "█".repeat(w), d === t);
    }
  }
});

test("weights use the estimate, default 1, and count unestimated tasks", () => {
  const state = world([
    task(1, { state: "landed", estimate: "3" }),
    task(2, { state: "claimed", claimed_by: "m:a", estimate: "2" }),
    task(3, {}),
    task(4, { state: "dropped" }),
  ]);
  const g = summarise(state, state.records);
  assert.deepEqual([g.done.weight, g.inFlight.weight, g.todo.weight, g.total.weight], [3, 2, 1, 6]);
  assert.deepEqual([g.done.count, g.inFlight.count, g.todo.count, g.total.count], [1, 1, 1, 3]);
  assert.equal(g.unestimated, 1);
  assert.equal(g.percent, 50);
});

test("blocked counts open tasks behind an open dependency or waits_on; questions are not counted", () => {
  const state = world([
    plan("p", {}),
    question(1, { plan: "p", waits_on: "user" }),
    question(2, { plan: "p", waits_on: "client" }),
    task(3, { plan: "p", depends_on: ["DEMO-0001"] }),
    task(4, { plan: "p", depends_on: ["DEMO-0003"], estimate: "4" }),
    task(5, { plan: "p", waits_on: "vendor" }),
    task(6, { plan: "p", state: "needs-input", waits_on: "user" }),
    task(7, { plan: "p" }),
  ]);
  const g = planProgress(state, NOW).plans[0];
  assert.deepEqual([g.todo.count, g.blocked.count, g.inFlight.count, g.total.count], [1, 3, 1, 5]);
  assert.equal(g.blocked.weight, 6);
  assert.equal(g.blockedOnAnswers.weight, 6);
  assert.deepEqual(
    g.waiting.map((w) => [w.who, w.count]),
    [["user", 2], ["client", 1], ["vendor", 1]],
  );
});

test("a question reached through another unresolved task still counts as waiting", () => {
  const state = world([question(1, { waits_on: "user" }), task(2, { depends_on: ["DEMO-0001"] }), task(3, { depends_on: ["DEMO-0002"] })]);
  const g = summarise(state, state.records.filter((r) => r.fm.kind === "task"));
  assert.equal(g.waiting.length, 1);
  assert.equal(g.waiting[0].items[0].id, "DEMO-0001");
  assert.equal(g.blockedOnAnswers.count, 2);
});

test("percent is 0 with nothing planned and 100 only when everything is landed", () => {
  const none = summarise(world([]), []);
  assert.equal(none.percent, 0);
  assert.equal(none.nothingPlanned, true);
  const state = world([task(1, { state: "landed" }), task(2, { state: "review" })]);
  assert.equal(summarise(state, state.records).percent, 50);
  const all = world([task(1, { state: "landed", estimate: "0.1" }), task(2, { state: "landed", estimate: "0.2" })]);
  assert.equal(summarise(all, all.records).percent, 100);
  const nearly = world([task(1, { state: "landed", estimate: "999" }), task(2, { estimate: "1" })]);
  assert.equal(summarise(nearly, nearly.records).percent, 99);
});

function landed(n, ago, estimate) {
  return task(n, { state: "landed", landed_at: daysAgo(ago), ...(estimate ? { estimate } : {}) });
}

test("velocity counts landed weight in the last 14 days and ignores undated or old landings", () => {
  const state = world([landed(1, 1), landed(2, 5, "2"), landed(3, 13), landed(4, 15), task(5, { state: "landed" })]);
  const v = velocity(state, NOW);
  assert.equal(v.landings, 3);
  assert.equal(v.weight, 4);
  assert.equal(v.perDay, 4 / 14);
});

test("forecast gives a range from velocity x1.3 to x0.7 and calls out the blocked weight", () => {
  const records = [landed(1, 1), landed(2, 2), landed(3, 3), landed(4, 4), landed(5, 5), landed(6, 6), landed(7, 7), task(8, { estimate: "7" }), task(9, { waits_on: "user", estimate: "7" })];
  const state = world(records);
  const g = summarise(state, state.records);
  const v = velocity(state, NOW);
  assert.equal(v.perDay, 0.5);
  const f = forecast(g, v, NOW);
  assert.equal(f.ok, true);
  assert.equal(f.from, "2026-07-07");
  assert.equal(f.to, "2026-07-25");
  assert.equal(f.waitingWeight, 7);
  assert.equal(f.remainingWeight, 14);
  assert.equal(forecastText(f), "ETA 2026-07-07 to 2026-07-25 (7 of the remaining 14 wait on answers)");
});

test("forecast never invents a date: too few dated landings, zero velocity, nothing remaining", () => {
  const two = world([landed(1, 1), landed(2, 2), task(3, {})]);
  assert.deepEqual(forecast(summarise(two, two.records), velocity(two, NOW), NOW), { ok: false, reason: "no forecast yet" });
  const undated = world([task(1, { state: "landed" }), task(2, { state: "landed" }), task(3, { state: "landed" }), task(4, {})]);
  assert.equal(forecast(summarise(undated, undated.records), velocity(undated, NOW), NOW).ok, false);
  const stale = world([landed(1, 20), landed(2, 21), landed(3, 22), task(4, {})]);
  const g = summarise(stale, stale.records);
  assert.equal(velocity(stale, NOW).perDay, 0);
  assert.equal(forecastText(forecast(g, velocity(stale, NOW), NOW)), "no forecast yet");
  const finished = world([landed(1, 1), landed(2, 2), landed(3, 3)]);
  assert.equal(forecast(summarise(finished, finished.records), velocity(finished, NOW), NOW).reason, "nothing remaining");
});

test("plans carry phases in plan order with their own progress", () => {
  const state = world([
    plan("p", { phases: ["a", "b"], priority: "3" }),
    task(1, { plan: "p", phase: "a", state: "landed" }),
    task(2, { plan: "p", phase: "b" }),
    task(3, { plan: "p" }),
  ]);
  const [p] = planProgress(state, NOW).plans;
  assert.equal(p.priority, 3);
  assert.deepEqual(p.phases.map((x) => [x.phase, x.percent]), [["a", 100], ["b", 0], [null, 0]]);
});

function timed(n, hours, fm = {}) {
  const landedAt = new Date(NOW.getTime() - n * 3600000).toISOString();
  const claimedAt = new Date(NOW.getTime() - n * 3600000 - hours * 3600000).toISOString();
  return task(100 + n, { state: "landed", claimed_at: claimedAt, landed_at: landedAt, ...fm });
}

test("weights are calibrated by size class once three tasks share it, normalised to the project median", () => {
  const records = [
    timed(1, 1, { stamp: "small" }),
    timed(2, 1, { stamp: "small" }),
    timed(3, 1, { stamp: "small" }),
    timed(4, 4, { stamp: "big" }),
    timed(5, 4, { stamp: "big" }),
    timed(6, 4, { stamp: "big" }),
    timed(7, 2),
    task(1, { stamp: "small" }),
    task(2, { stamp: "big" }),
    task(3, { stamp: "rare" }),
    task(4, { stamp: "big", estimate: "9" }),
  ];
  const state = world(records);
  const w = weights(state);
  assert.deepEqual(w.get("DEMO-0001"), { weight: 0.5, source: "calibrated" });
  assert.deepEqual(w.get("DEMO-0002"), { weight: 2, source: "calibrated" });
  assert.deepEqual(w.get("DEMO-0003"), { weight: 1, source: "default" });
  assert.deepEqual(w.get("DEMO-0004"), { weight: 9, source: "explicit" });
  const g = summarise(state, state.records.filter((r) => r.fm.kind === "task" && r.fm.state === "open"));
  assert.deepEqual(g.sources, { explicit: 1, calibrated: 2, default: 1 });
  assert.equal(g.todo.weight, 12.5);
});

test("calibration caps parked durations at 48 hours and ignores undated landings", () => {
  const records = [
    timed(1, 500, { stamp: "x" }),
    timed(2, 500, { stamp: "x" }),
    timed(3, 500, { stamp: "x" }),
    timed(4, 24),
    timed(5, 24),
    timed(6, 24),
    task(50, { stamp: "x", state: "landed" }),
    task(1, { stamp: "x" }),
  ];
  const state = world(records);
  assert.ok(Math.abs(weights(state).get("DEMO-0001").weight - 48 / 36) < 1e-9);
});

test("with fewer than three samples every unestimated weight is 1 and the rough note appears past half", () => {
  const state = world([timed(1, 3, { stamp: "a" }), timed(2, 3, { stamp: "a" }), task(1, { stamp: "a" }), task(2, { estimate: "2" })]);
  assert.equal(weights(state).get("DEMO-0001").source, "default");
  const g = summarise(state, state.records);
  assert.equal(g.sources.default, 3);
  assert.equal(roughNote(g), "estimates are rough: 3 of 4 items have no size yet");
  const sized = world([task(1, { estimate: "1" }), task(2, { estimate: "2" })]);
  assert.equal(roughNote(summarise(sized, sized.records)), null);
});
