import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseSince, resultsModel } from "../src/commands/results.mjs";
import { needsAttention } from "../src/hygiene.mjs";
import { buildState } from "../src/items.mjs";
import { renderMarkdown, reportModel } from "../src/report.mjs";
import { NOW, hoursAgo, rec } from "./fixtures.mjs";
import { lk, lkOk, setup } from "./helpers.mjs";

const task = (n, fm, body = "") => ({ ...rec(`DEMO-${String(n).padStart(4, "0")}`, { kind: "task", title: `task ${n}`, ...fm }), body });
const green = "\n## Result\n\nbuilt: x\nchecks: unit: 2/2\nattack: y\n";
const state = (records) => buildState({ config: { idPrefix: "DEMO" }, counters: {}, gaps: new Map(), problems: [] }, records);

test("a result needs attention when it is red, has open questions, is unverified, is missing or its review is stale", () => {
  const q = rec("DEMO-0090", { kind: "question", title: "q", state: "open" });
  const s = state([
    q,
    task(1, { state: "review", review_at: hoursAgo(1) }, green),
    task(2, { state: "review", review_at: hoursAgo(1), result_red: "true" }, "\n## Result\n\nbuilt: x\nchecks: unit: 1/2\n"),
    task(3, { state: "review", review_at: hoursAgo(1) }, "\n## Result\n\nbuilt: x\nquestions: DEMO-0090 q\n"),
    task(4, { state: "review", review_at: hoursAgo(1) }, "\n## Result\n\nbuilt: x\nunverified: load\n"),
    task(5, { state: "review", review_at: hoursAgo(1) }),
    task(6, { state: "review", review_at: hoursAgo(60) }, green),
    task(7, { state: "review", review_at: hoursAgo(47) }, green),
  ]);
  const needs = (n) => needsAttention(s, s.byId.get(`DEMO-000${n}`), NOW).needs;
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(needs), [[], ["red"], ["open-questions"], ["unverified"], ["no-result"], ["stale-review"], []]);
  const landed = state([task(8, { state: "landed", landed_at: hoursAgo(1) }), task(9, { state: "landed", landed_at: hoursAgo(1), result_red: "true" }, "\n## Result\n\nbuilt: x\nchecks: unit: 1/2\n")]);
  assert.deepEqual(["DEMO-0008", "DEMO-0009"].map((id) => needsAttention(landed, landed.byId.get(id), NOW).needs), [[], ["red"]]);
  const answered = state([rec("DEMO-0090", { kind: "question", title: "q", state: "answered" }), task(3, { state: "review", review_at: hoursAgo(1) }, "\n## Result\n\nbuilt: x\nquestions: DEMO-0090 q\n")]);
  assert.deepEqual(needsAttention(answered, answered.byId.get("DEMO-0003"), NOW).needs, []);
});

test("the window holds tasks that reached review or landed since the date, once each", () => {
  const s = state([
    task(1, { state: "landed", review_at: hoursAgo(30), landed_at: hoursAgo(2) }, green),
    task(2, { state: "review", review_at: hoursAgo(3) }, green),
    task(3, { state: "landed", landed_at: hoursAgo(100) }, green),
    task(4, { state: "claimed", claimed_at: hoursAgo(1) }),
    task(5, { state: "landed", review_at: hoursAgo(100), landed_at: hoursAgo(50) }, green),
  ]);
  assert.deepEqual(resultsModel(s, new Date(NOW.getTime() - 24 * 3600000), NOW).map((t) => t.id), ["DEMO-0001", "DEMO-0002"]);
  const rows = resultsModel(s, new Date(NOW.getTime() - 24 * 3600000), NOW);
  assert.deepEqual(rows[0], { id: "DEMO-0001", title: "task 1", state: "landed", verdict: null, checks: { passed: 2, total: 2 }, questions: 0, gaps: 0, unverified: 0, needs: [], noResult: false });
});

test("--since takes dates, date-times and durations and refuses anything else", () => {
  assert.equal(parseSince("2d", NOW).toISOString(), "2026-06-13T12:00:00.000Z");
  assert.equal(parseSince("90m", NOW).toISOString(), "2026-06-15T10:30:00.000Z");
  assert.equal(parseSince("6h", NOW).toISOString(), "2026-06-15T06:00:00.000Z");
  assert.equal(parseSince("2026-06-01", NOW).toISOString(), "2026-06-01T00:00:00.000Z");
  assert.equal(parseSince("2026-06-01T10:00:00Z", NOW).toISOString(), "2026-06-01T10:00:00.000Z");
  for (const bad of ["yesterday", "2x", "", "2026-6-1"]) assert.throws(() => parseSince(bad, NOW), /--since must be a date/);
});

function world() {
  const env = setup();
  for (const t of ["clean", "red", "plain"]) lkOk(env, ["new", "task", "--title", t]);
  const file = path.join(env.proj, "r.txt");
  for (const [id, text] of [["DEMO-0001", "built: ok\nchecks: unit: 2/2\nattack: x\n"], ["DEMO-0002", "built: ok\nchecks: unit: 1/2\nquestions: Why?\nunverified: load\n"]]) {
    lkOk(env, ["claim", id]);
    fs.writeFileSync(file, text);
    lkOk(env, ["done", id, "--result-file", "r.txt"]);
  }
  lkOk(env, ["claim", "DEMO-0003"]);
  lkOk(env, ["done", "DEMO-0003", "--result", "text only"]);
  return env;
}

test("lk results prints the tasks that need attention in full and folds the clean ones", () => {
  const env = world();
  const out = lkOk(env, ["results", "--since", "1d"]);
  const lines = out.split("\n");
  assert.match(lines[0], /^since \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
  assert.equal(lines[1], "DEMO-0002  review  red  checks 1/2  questions 1  gaps 0  unverified 1  needs: red result, open questions, unverified");
  assert.equal(lines[2], "DEMO-0003  review  plain  checks -  questions 0  gaps 0  unverified 0  needs: no structured result");
  assert.equal(lines[3], "1 more finished cleanly");
  assert.equal(lines.length, 4);
});

test("--all lists every finished task, clean ones without needs", () => {
  const env = world();
  const lines = lkOk(env, ["results", "--since", "1d", "--all"]).split("\n");
  assert.equal(lines[1], "DEMO-0001  review  clean  checks 2/2  questions 0  gaps 0  unverified 0");
  assert.equal(lines.length, 4);
  assert.doesNotMatch(lines.join("\n"), /more finished cleanly/);
});

test("--json carries the rows, the counts and the window", () => {
  const env = world();
  const json = JSON.parse(lkOk(env, ["results", "--since", "1d", "--json"]));
  assert.equal(json.needsAttention, 2);
  assert.equal(json.clean, 1);
  assert.deepEqual(json.tasks.map((t) => t.id), ["DEMO-0002", "DEMO-0003"]);
  assert.deepEqual(json.tasks[0].needs, ["red", "open-questions", "unverified"]);
  assert.equal(JSON.parse(lkOk(env, ["results", "--since", "1d", "--all", "--json"])).tasks.length, 3);
});

test("without --since the window starts at the last lk results of this machine, kept outside the store", () => {
  const env = world();
  const first = lkOk(env, ["results"]);
  assert.match(first.split("\n")[0], /\(no earlier lk results: last 7 days\)$/);
  assert.match(first, /DEMO-0002/);
  const home = path.join(env.root, "home-a");
  const saved = JSON.parse(fs.readFileSync(path.join(home, "results", "demo.json"), "utf8"));
  assert.ok(Math.abs(Date.parse(saved.lastSeen) - Date.now()) < 60000);
  const second = lkOk(env, ["results"]);
  assert.match(second.split("\n")[0], /\(your last lk results\)$/);
  assert.match(second, /nothing reached review or landed in this window/);
  assert.doesNotMatch(second, /DEMO-0002/);
  assert.match(lkOk(env, ["results", "--since", "1d"]), /DEMO-0002/);
  assert.equal(fs.existsSync(path.join(home, "stores", "demo", "results")), false);
  assert.equal(lk(env, ["results", "--since", "soon"]).status, 1);
  assert.equal(lkOk(env, ["results", "--offline", "--since", "1d"]).split("\n")[0].startsWith("since"), true);
});

test("an explicit --since does not move the last-seen mark", () => {
  const env = world();
  lkOk(env, ["results"]);
  const file = path.join(env.root, "home-a", "results", "demo.json");
  const before = fs.readFileSync(file, "utf8");
  lkOk(env, ["results", "--since", "3d"]);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("the dashboard counts the reviews that need a look and gives them no row each", () => {
  const env = world();
  assert.match(lkOk(env, []), /^\S+ {2}3 in review, oldest \d+m, 2 need a look: lk results$/m);
  assert.doesNotMatch(lkOk(env, []), /DEMO-000[123]\s+(plain|red|clean)/);
});

test("a landed task without a structured result is folded into the clean line with a marker, a review one is not", () => {
  const env = world();
  lkOk(env, ["new", "task", "--title", "landed plain"]);
  lkOk(env, ["claim", "DEMO-0005"]);
  lkOk(env, ["done", "DEMO-0005", "--landed", "--result", "text only"]);
  const lines = lkOk(env, ["results", "--since", "1d"]).split("\n");
  assert.equal(lines[2], "DEMO-0003  review  plain  checks -  questions 0  gaps 0  unverified 0  needs: no structured result");
  assert.equal(lines[3], "2 more finished cleanly (1 with no result recorded)");
  assert.equal(lines.length, 4);
  const all = lkOk(env, ["results", "--since", "1d", "--all"]).split("\n");
  assert.equal(all[4], "DEMO-0005  landed  landed plain  checks -  questions 0  gaps 0  unverified 0  (no result recorded)");
  const json = JSON.parse(lkOk(env, ["results", "--since", "1d", "--json"]));
  assert.deepEqual([json.needsAttention, json.clean, json.cleanWithoutResult], [2, 2, 1]);
  const only = setup();
  lkOk(only, ["new", "task", "--title", "bare"]);
  lkOk(only, ["claim", "DEMO-0001"]);
  lkOk(only, ["done", "DEMO-0001", "--landed"]);
  assert.deepEqual(lkOk(only, ["results", "--since", "1d"]).split("\n").slice(1), ["1 more finished cleanly (no result recorded)"]);
});

test("skipped tests show in the checks column and are not a need; a shortfall beyond them is red", () => {
  const env = setup();
  const file = path.join(env.proj, "r.txt");
  for (const [id, text] of [["DEMO-0001", "built: ok\nchecks: node --test: 740/743, 3 skipped\nattack: x\n"], ["DEMO-0002", "built: ok\nchecks: node --test: 739/743, 3 skipped\nattack: x\n"]]) {
    lkOk(env, ["new", "task", "--title", "t"]);
    lkOk(env, ["claim", id]);
    fs.writeFileSync(file, text);
    lkOk(env, ["done", id, "--result-file", "r.txt"]);
  }
  const lines = lkOk(env, ["results", "--since", "1d", "--all"]).split("\n");
  assert.equal(lines[1], "DEMO-0001  review  t  checks 740/743 (3 skipped)  questions 0  gaps 0  unverified 0");
  assert.equal(lines[2], "DEMO-0002  review  t  checks 739/743 (3 skipped)  questions 0  gaps 0  unverified 0  needs: red result");
  const json = JSON.parse(lkOk(env, ["results", "--since", "1d", "--all", "--json"]));
  assert.deepEqual(json.tasks[0].checks, { passed: 740, total: 743, skipped: 3 });
  assert.deepEqual(json.tasks[0].needs, []);
});

test("a row holds the verdict of its result before the checks; a result without one prints as before", () => {
  const s = state([
    task(1, { state: "review", review_at: hoursAgo(2) }, "\n## Result\n\nverdict: fix\nbuilt: x\nchecks: node --test: 740/743, 3 skipped\nfindings: a.txt:3 off by one\nnotes: Some prose.\n"),
    task(2, { state: "review", review_at: hoursAgo(2) }, "\n## Result\n\nbuilt: x\nchecks: node --test: 740/743, 3 skipped\n"),
    task(3, { state: "review", review_at: hoursAgo(2) }, "\n## Result\n\nverdict: perhaps\nbuilt: x\n"),
  ]);
  const rows = resultsModel(s, new Date(NOW.getTime() - 24 * 3600000), NOW);
  assert.deepEqual(rows.map((t) => [t.verdict, t.checks, t.needs]), [["fix", { passed: 740, total: 743, skipped: 3 }, []], [null, { passed: 740, total: 743, skipped: 3 }, []], [null, null, []]]);
  const env = setup();
  const file = path.join(env.proj, "r.txt");
  for (const [id, text] of [["DEMO-0001", "verdict: pass\nbuilt: ok\nchecks: unit: 2/2\n"], ["DEMO-0002", "built: ok\nchecks: unit: 2/2\n"]]) {
    lkOk(env, ["new", "task", "--title", "t"]);
    lkOk(env, ["claim", id]);
    fs.writeFileSync(file, text);
    lkOk(env, ["done", id, "--result-file", "r.txt"]);
  }
  const lines = lkOk(env, ["results", "--since", "1d", "--all"]).split("\n");
  assert.equal(lines[1], "DEMO-0001  review  t  verdict pass  checks 2/2  questions 0  gaps 0  unverified 0");
  assert.equal(lines[2], "DEMO-0002  review  t  checks 2/2  questions 0  gaps 0  unverified 0");
  assert.deepEqual(JSON.parse(lkOk(env, ["results", "--since", "1d", "--all", "--json"])).tasks.map((t) => t.verdict), ["pass", null]);
});

test("the team report line of a landed task shows the skipped tests of its result", () => {
  const plan = rec("alpha", { kind: "plan", title: "alpha", state: "active" }, "plans");
  const s = state([plan, task(1, { plan: "alpha", state: "landed", landed_at: hoursAgo(1) }, "\n## Result\n\nbuilt: x\nchecks: node --test: 740/743, 3 skipped\n")]);
  const md = renderMarkdown(reportModel(s, { audience: "team", since: "2026-06-14", now: NOW }), "demo");
  assert.match(md, /^- task 1 \(DEMO-0001\) - built: x - checks 740\/743 \(3 skipped\)$/m);
});
