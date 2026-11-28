import assert from "node:assert/strict";
import test from "node:test";
import { dashboardModel, renderBrief, renderDashboard } from "../src/commands/overview.mjs";
import { NOW, fixture } from "./fixtures.mjs";
import { lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, writeMachine } from "./helpers.mjs";

test("dashboard renders as plain text on a fixture store", () => {
  const model = dashboardModel(fixture(), NOW);
  model.landAhead = 12;
  model.syncAgeMs = 180000;
  model.hints = ["1 question waits on you: lk ui"];
  const text = renderDashboard(model, { width: 100, color: false });
  assert.equal(text, SNAPSHOT);
  assert.ok(!text.includes("\u001b"));
  for (const line of text.split("\n")) assert.ok([...line].length <= 100, line);
});

test("Now lists claimed tasks and counts review per actor; landed work, review rows and ETAs never show", () => {
  const ctx = fixture();
  const model = dashboardModel(ctx, NOW);
  assert.deepEqual(model.working.map((h) => h.id), ["DEMO-0004", "DEMO-0005"]);
  assert.deepEqual(model.review, [{ actor: "srv:a", count: 1, attention: 1, oldestAgeMs: 5 * 3600000, oldestSince: "2026-06-15T07:00:00.000Z" }]);
  assert.equal(model.landed, 3);
  const text = renderDashboard(model);
  const now = text.slice(text.indexOf("\nNow\n"), text.indexOf("\nPlans\n"));
  for (const landed of ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0012"]) assert.ok(!text.includes(landed), landed);
  assert.doesNotMatch(now, /^\S+ +DEMO-0010/m, "a task in review has no row of its own");
  assert.doesNotMatch(text, /ETA|no forecast|delta {2}/);
  assert.match(text, /^plans not listed: 1 done \(lk plans\)$/m);
});

test("review is one line per actor, the actor with the oldest task first", () => {
  const ctx = fixture();
  const review = (n, actor, hours) => ({ file: `items/DEMO-01${n}.md`, stem: `DEMO-01${n}`, dir: "items", body: "", fm: { id: `DEMO-01${n}`, kind: "task", title: `r${n}`, state: "review", claimed_by: actor, claimed_at: new Date(NOW.getTime() - hours * 3600000).toISOString() } });
  ctx.state.records.push(review(1, "srv:b", 80), review(2, "srv:b", 2), review(3, "srv:c", 9));
  const model = dashboardModel(ctx, NOW);
  assert.deepEqual(model.review.map((g) => [g.actor, g.count]), [["srv:b", 2], ["srv:c", 1], ["srv:a", 1]]);
  assert.match(renderDashboard(model), /^srv:b {2}2 in review, oldest 3d, 2 need a look: lk results\nsrv:c {2}1 in review, oldest 9h, 1 needs a look: lk results\nsrv:a {2}1 in review, oldest 5h, 1 needs a look: lk results$/m);
});

test("the brief is a few lines under 2 KB, however many tasks are claimed", () => {
  const ctx = fixture();
  for (let n = 100; n < 160; n++) ctx.state.records.push({ file: `items/DEMO-0${n}.md`, stem: `DEMO-0${n}`, dir: "items", body: "", fm: { id: `DEMO-0${n}`, kind: "task", title: "x".repeat(400), state: "claimed", claimed_by: `srv:l${n}`, claimed_at: NOW.toISOString(), paths: [`p${n}/`] } });
  const model = dashboardModel(ctx, NOW);
  model.hints = ["h".repeat(400), "h", "h"];
  const text = renderBrief({ ...model, lane: { name: "a", kind: "dev", item: "DEMO-0004", title: "t".repeat(400) } });
  assert.ok(Buffer.byteLength(text) < 2048, `${Buffer.byteLength(text)} bytes`);
  assert.ok(text.split("\n").length <= 12);
  assert.match(text, /^demo {2}· {2}srv {2}· {2}2026-06-15 12:00 UTC {2}· {2}not synced\nlane a \(dev\): holding DEMO-0004 t+…\nnow: 62 claimed, 1 in review; needs you: 1; landed in 7 days: 3\nclaimed: .*; and 57 more\nnext: DEMO-0006 task 6\n/);
});

test("lk status is the dashboard; --brief is short; --brief --lane prints nothing outside a lane", () => {
  const env = setup();
  projectRepo(env);
  writeMachine(env);
  const dir = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  lkOk(env, ["new", "task", "--title", "later", "--tier", "deep"]);
  lkOkIn(env, dir, ["start", id]);
  const strip = (t) => t.replace(/^.*\n/, "");
  assert.equal(strip(lkOk(env, ["status"])), strip(lkOk(env, [])));
  assert.match(lkOk(env, ["status"]), /^demo {2}· {2}m {2}· {2}\d{4}-\d\d-\d\d \d\d:\d\d UTC {2}· {2}synced 0m ago\n/);
  assert.deepEqual(Object.keys(JSON.parse(lkOk(env, ["status", "--json"]))), Object.keys(JSON.parse(lkOk(env, ["--json"]))));
  const brief = lkOkIn(env, dir, ["status", "--brief", "--lane"]);
  assert.match(brief, new RegExp(`^demo .*\\nlane a \\(dev\\): holding ${id} work\\nnow: 1 claimed, 0 in review; needs you: 0; landed in 7 days: 0\\nclaimed: m:a ${id} 0m\\nnext: DEMO-0002 \\[deep\\] later$`));
  assert.doesNotMatch(lkOk(env, ["status", "--brief"]), /^lane /m);
  const outside = lkIn(env, env.proj, ["status", "--brief", "--lane"]);
  assert.deepEqual([outside.status, outside.stdout, outside.stderr], [0, "", ""]);
  assert.equal(lk(env, ["status", "--lane"]).status, 1);
  assert.match(lkOk(env, ["plans"]), /^\(no plan\)/);
});

test("dashboard colour adds escape codes and fitting truncates titles with an ellipsis", () => {
  const model = dashboardModel(fixture(), NOW);
  const coloured = renderDashboard(model, { width: 60, color: true });
  assert.match(coloured, /\u001b\[31mstale\?\u001b\[0m/);
  const plain = renderDashboard(model, { width: 60, color: false });
  assert.match(plain, /Parse the instrument file and report…/);
  for (const line of plain.split("\n")) assert.ok([...line].length <= 60, line);
});

test("dashboard json keeps the old keys and adds progress data", () => {
  const env = setup();
  const plan = lkOk(env, ["new", "plan", "--title", "Alpha", "--id", "alpha"]);
  lkOk(env, ["new", "task", "--title", "one", "--plan", plan, "--estimate", "2"]);
  const out = JSON.parse(lkOk(env, ["--json"]));
  for (const key of ["paused", "landAhead", "runs", "lane", "plans", "inbox"]) assert.ok(key in out, key);
  assert.deepEqual(Object.keys(out.plans[0]).slice(0, 5), ["plan", "state", "open", "claimed", "review"]);
  assert.equal(out.plans[0].progress.total.weight, 2);
  assert.ok(Array.isArray(out.working) && Array.isArray(out.nextUp) && out.overall);
  assert.ok(Array.isArray(out.review) && Array.isArray(out.hints) && out.landed === 0 && out.machine);
  const text = lkOk(env, []);
  assert.ok(!text.includes("\u001b"));
  assert.match(text, /^demo/);
});

const SNAPSHOT = [
  "demo  ·  srv  ·  2026-06-15 12:00 UTC  ·  synced 3m ago",
  "12 commits waiting to be merged into main",
  "hint: 1 question waits on you: lk ui",
  "",
  "Now",
  "srv:a  DEMO-0004  Parse the instrument file and report every row that fails the checksum  3h",
  "srv:b  DEMO-0005  task 5  stacked on DEMO-0010  30h  stale?",
  "srv:a  1 in review, oldest 5h, 1 needs a look: lk results",
  "",
  "Plans",
  "alpha    ███████▓▓▓▓▓░░░░░░░░   33%  5/15 pts  2 in flight  waiting on user (1)",
  "gamma    ▓▓▓▓▓▓▓▓▓▓░░░░░░░░░░    0%  0/2  1 in flight",
  "beta     ░░░░░░░░░░░░░░░░░░░░    0%  0/2  waiting on client (1), user (1)",
  "overall  █████▓▓▓▓▓▓░░░░░░░░░   26%  landed in 7 days: 3",
  "estimates are rough: 7 of 11 items have no size yet",
  "plans not listed: 1 done (lk plans)",
  "",
  "Needs you (1)",
  "Which vendor do we pick?                                                         DEMO-0020  blocks 2",
  "",
  "Next up",
  "task 6                                                                                     DEMO-0006",
  "task 11                                                                                    DEMO-0011",
  "",
  "Lanes and hosts",
  "srv      2 working  no history yet",
  "  srv:a  DEMO-0004 3h  no history yet",
  "  srv:b  DEMO-0005 30h  no history yet",
].join("\n");
