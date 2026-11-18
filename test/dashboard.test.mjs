import assert from "node:assert/strict";
import test from "node:test";
import { dashboardModel, renderDashboard } from "../src/commands/overview.mjs";
import { NOW, fixture } from "./fixtures.mjs";
import { lkOk, setup } from "./helpers.mjs";

test("dashboard renders as plain text on a fixture store", () => {
  const model = dashboardModel(fixture(), NOW);
  model.landAhead = 12;
  const text = renderDashboard(model, { width: 100, color: false });
  assert.equal(text, SNAPSHOT);
  assert.ok(!text.includes("\u001b"));
  for (const line of text.split("\n")) assert.ok([...line].length <= 100, line);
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
  const text = lkOk(env, []);
  assert.ok(!text.includes("\u001b"));
  assert.match(text, /^demo/);
});

const SNAPSHOT = [
  "demo  ·  12 commits waiting to be merged into main",
  "",
  "Now",
  "srv:a  DEMO-0004  Parse the instrument file and report every row that fails the checksum  3h",
  "srv:a  DEMO-0010  task 10  no result  review 5h",
  "srv:b  DEMO-0005  task 5  stacked on DEMO-0010  30h  stale?",
  "",
  "Plans",
  "alpha    ███████▓▓▓▓▓░░░░░░░░   33%  5/15 pts  2 in flight  ETA 2026-07-07 to 2026-07-25",
  "         waiting on user (1); 1 of the remaining 10 wait on answers",
  "gamma    ▓▓▓▓▓▓▓▓▓▓░░░░░░░░░░    0%  0/2  1 in flight  ETA 2026-06-19 to 2026-06-23",
  "",
  "Waiting",
  "  beta     0%  waiting on client (1), user (1)",
  "overall  █████▓▓▓▓▓▓░░░░░░░░░   26%  ETA 2026-07-15 to 2026-08-10",
  "         3 of the remaining 14 wait on answers",
  "estimates are rough: 7 of 11 items have no size yet",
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
