import assert from "node:assert/strict";
import test from "node:test";
import { usageChange } from "../src/commands/done.mjs";
import { claudeCode } from "../src/agents/claude-code.mjs";
import { findDefects, buildState } from "../src/items.mjs";
import { costTable } from "../src/report.mjs";
import { renderHtml, renderMarkdown, reportModel } from "../src/report.mjs";
import { NOW, daysAgo, rec } from "./fixtures.mjs";

const out = (obj, code = 0) => ({ code, stdout: JSON.stringify(obj), stderr: "" });

test("the claude-code adapter names its cost unit and says whether the agent reported a cost", () => {
  assert.equal(claudeCode.costUnit, "usd");
  const some = claudeCode.classify(out({ type: "result", result: "ok", num_turns: 4, total_cost_usd: 0.5 }));
  assert.deepEqual([some.turns, some.cost, some.costReported], [4, 0.5, true]);
  const alt = claudeCode.classify(out({ type: "result", result: "ok", num_turns: 1, cost_usd: 0.25 }));
  assert.deepEqual([alt.cost, alt.costReported], [0.25, true]);
  const none = claudeCode.classify(out({ type: "result", result: "ok", num_turns: 2 }));
  assert.deepEqual([none.turns, none.cost, none.costReported], [2, 0, false]);
  assert.equal(claudeCode.classify({ code: 1, stdout: "garbage", stderr: "x" }).costReported, false);
});

const task = (n, fm) => rec(`DEMO-${String(n).padStart(4, "0")}`, { kind: "task", title: `task ${n}`, state: "landed", landed_at: daysAgo(1), plan: "p", ...fm });
const base = (extra) => [rec("p", { kind: "plan", title: "P", state: "active" }, "plans"), ...extra];
const world = (extra) => buildState({ config: { idPrefix: "DEMO", project: "demo" }, counters: { DEMO: 99 }, gaps: new Map(), problems: [] }, base(extra));
const since = "2026-06-08";

test("the cost table groups delivered work by tier and by role with medians and the unit", () => {
  const s = world([
    task(1, { tier: "deep", role: "build", agent_runs: "1", agent_turns: "10", agent_cost: "1", agent_cost_unit: "usd" }),
    task(2, { tier: "deep", role: "build", agent_runs: "2", agent_turns: "30", agent_cost: "3", agent_cost_unit: "usd" }),
    task(3, { tier: "deep", role: "review", agent_runs: "1", agent_turns: "20", agent_cost: "2", agent_cost_unit: "usd" }),
    task(4, { tier: "fast", agent_runs: "1", agent_turns: "5" }),
    task(5, { tier: "fast", role: "build", agent_runs: "1", agent_turns: "7", agent_cost: "0.5", agent_cost_unit: "usd" }),
    task(6, { tier: "deep", state: "landed", landed_at: daysAgo(40), agent_runs: "1", agent_turns: "999", agent_cost: "999", agent_cost_unit: "usd" }),
    task(7, { tier: "deep", state: "review", agent_runs: "1", agent_turns: "999", agent_cost: "999", agent_cost_unit: "usd" }),
    task(8, { tier: "deep" }),
  ]);
  const table = costTable(s, Date.parse(since));
  assert.deepEqual(table.byTier, [
    { key: "deep", items: 3, medianTurns: 20, medianCost: 2, unit: "usd", reported: 3 },
    { key: "fast", items: 2, medianTurns: 6, medianCost: 0.5, unit: "usd", reported: 1 },
  ]);
  assert.deepEqual(table.byRole, [
    { key: "build", items: 3, medianTurns: 10, medianCost: 1, unit: "usd", reported: 3 },
    { key: "review", items: 1, medianTurns: 20, medianCost: 2, unit: "usd", reported: 1 },
    { key: "(none)", items: 1, medianTurns: 5, medianCost: null, unit: null, reported: 0 },
  ]);
});

test("the team report prints the cost of delivered work, says when no cost was reported, and the client report never does", () => {
  const s = world([
    task(1, { tier: "deep", role: "build", agent_runs: "1", agent_turns: "10", agent_cost: "1.5", agent_cost_unit: "usd" }),
    task(2, { tier: "fast", agent_runs: "1", agent_turns: "4" }),
  ]);
  const model = reportModel(s, { audience: "team", since, now: NOW });
  const md = renderMarkdown(model, "demo");
  assert.match(md, /## Cost of delivered work\n\nCost is what the agent reported; it may be absent\.\n\n\| Tier \| Items \| Median turns \| Median cost \|\n\| --- \| --- \| --- \| --- \|\n\| deep \| 1 \| 10 \| 1\.5 usd \|\n\| fast \| 1 \| 4 \| not reported by the agent \|/);
  assert.match(md, /\| Role \| Items \| Median turns \| Median cost \|\n\| --- \| --- \| --- \| --- \|\n\| build \| 1 \| 10 \| 1\.5 usd \|\n\| \(none\) \| 1 \| 4 \| not reported by the agent \|/);
  assert.match(renderHtml(model, "demo"), /Cost of delivered work.*not reported by the agent/s);
  assert.equal(model.cost.byTier.length, 2);
  const client = reportModel(s, { audience: "client", since, now: NOW });
  assert.equal("cost" in client, false);
  assert.doesNotMatch(renderMarkdown(client, "demo") + renderHtml(client, "demo"), /Cost of delivered|usd|Median/);
  const empty = reportModel(world([task(1, {})]), { audience: "team", since, now: NOW });
  assert.doesNotMatch(renderMarkdown(empty, "demo"), /Cost of delivered work/);
});

test("check validates the recorded usage keys", () => {
  const defects = (fm) => findDefects(world([task(1, fm)])).map((d) => d.msg);
  assert.deepEqual(defects({ agent_runs: "2", agent_turns: "30", agent_cost: "1.25", agent_cost_unit: "usd", agent_tier: "deep" }), []);
  assert.deepEqual(defects({ agent_runs: "0" }), ["items/DEMO-0001.md: agent_runs 0 is not a positive integer"]);
  assert.deepEqual(defects({ agent_turns: "-1" }), ["items/DEMO-0001.md: agent_turns -1 is not a non-negative integer"]);
  assert.deepEqual(defects({ agent_cost: "free" }), ["items/DEMO-0001.md: agent_cost free is not a non-negative number"]);
  assert.deepEqual(defects({ agent_cost_unit: "two words" }), ["items/DEMO-0001.md: agent_cost_unit two words is not a single word"]);
});

test("usage is summed across runs, the unit is kept, a different unit becomes mixed and an unreported cost adds nothing", () => {
  const rec = (fm) => ({ fm });
  assert.deepEqual(usageChange(rec({}), { turns: 3, cost: 0.1, unit: "usd", tier: "deep" }), { agent_runs: "1", agent_turns: "3", agent_cost: "0.1", agent_cost_unit: "usd", agent_tier: "deep" });
  const second = usageChange(rec({ agent_runs: "1", agent_turns: "3", agent_cost: "0.1", agent_cost_unit: "usd" }), { turns: 4, cost: 0.2, unit: "usd", tier: null });
  assert.deepEqual(second, { agent_runs: "2", agent_turns: "7", agent_cost: "0.3", agent_cost_unit: "usd" });
  assert.equal(usageChange(rec({ agent_cost: "1", agent_cost_unit: "usd" }), { turns: 1, cost: 1, unit: "credits", tier: null }).agent_cost_unit, "mixed");
  assert.deepEqual(usageChange(rec({ agent_runs: "1", agent_turns: "3" }), { turns: 2, cost: null, unit: "usd", tier: null }), { agent_runs: "2", agent_turns: "5" });
});
