import assert from "node:assert/strict";
import test from "node:test";
import { hostsLines, lanesAndHosts } from "../src/hosts.mjs";
import { buildState } from "../src/items.mjs";
import { renderHtml, renderMarkdown, reportModel } from "../src/report.mjs";
import { ago } from "../src/term.mjs";
import { NOW, hoursAgo, rec } from "./fixtures.mjs";

const n4 = (n) => `DEMO-${String(n).padStart(4, "0")}`;
const landed = (n, actor, { claimed, review, at }) => rec(n4(n), { kind: "task", title: `task ${n}`, state: "landed", estimate: "1", claimed_by: actor, claimed_at: hoursAgo(claimed), landed_at: hoursAgo(at), ...(review === undefined ? {} : { review_at: hoursAgo(review) }) });
const build = (records) => buildState({ config: { idPrefix: "DEMO", project: "demo" }, counters: {}, gaps: new Map(), problems: [] }, records);
const machine = (model, name) => model.machines.find((m) => m.machine === name);
const actor = (model, name) => model.machines.flatMap((m) => m.actors).find((a) => a.actor === name);
const H = 3600000;

function world() {
  return build([
    landed(1, "laptop:a", { claimed: 30, review: 28, at: 26 }),
    landed(2, "laptop:a", { claimed: 20, review: 19, at: 18 }),
    landed(3, "laptop:a", { claimed: 100, review: 98, at: 96 }),
    landed(4, "laptop:a", { claimed: 300, at: 290 }),
    landed(5, "server:s", { claimed: 10, at: 5 }),
    landed(6, "server:s", { claimed: 40, at: 30 }),
    rec(n4(7), { kind: "task", title: "now", state: "claimed", claimed_by: "laptop:b", claimed_at: hoursAgo(3) }),
    rec(n4(8), { kind: "task", title: "waiting", state: "review", claimed_by: "server:s", claimed_at: hoursAgo(8), review_at: hoursAgo(2) }),
    rec(n4(9), { kind: "task", title: "open", state: "open" }),
  ]);
}

test("per actor: current item and age, landings in 7 and 14 days, medians and share of landed weight", () => {
  const model = lanesAndHosts(world(), NOW);
  const a = actor(model, "laptop:a");
  assert.equal(a.history, true);
  assert.equal(a.current, null);
  assert.equal(a.landed7, 3);
  assert.equal(a.landed14, 4);
  assert.equal(a.claimToLanded, 4 * H);
  assert.equal(a.claimToReview, 2 * H);
  assert.equal(a.idleSince, hoursAgo(18));
  const b = actor(model, "laptop:b");
  assert.deepEqual(b.current, { id: n4(7), title: "now", ageMs: 3 * H });
  assert.equal(b.idleSince, null);
});

test("fewer than three dated items give no history yet, and no number is invented", () => {
  const s = actor(lanesAndHosts(world(), NOW), "server:s");
  assert.equal(s.history, false);
  for (const k of ["landed7", "landed14", "claimToReview", "claimToLanded", "share"]) assert.equal(s[k], null, k);
  assert.equal(s.idleSince, hoursAgo(2));
  const b = actor(lanesAndHosts(world(), NOW), "laptop:b");
  assert.equal(b.history, false);
  assert.equal(b.landed7, null);
});

test("a median needs three samples of its own kind", () => {
  const s = build([landed(1, "m:a", { claimed: 5, review: 4, at: 3 }), landed(2, "m:a", { claimed: 6, review: 5, at: 4 }), landed(3, "m:a", { claimed: 7, at: 5 })]);
  const a = actor(lanesAndHosts(s, NOW), "m:a");
  assert.equal(a.history, true);
  assert.equal(a.claimToLanded, 2 * H);
  assert.equal(a.claimToReview, null);
});

test("a machine sums its lanes and pools their history", () => {
  const s = build([landed(1, "m:a", { claimed: 5, at: 4 }), landed(2, "m:a", { claimed: 6, at: 4 }), landed(3, "m:b", { claimed: 7, at: 3 }), landed(4, "m:b", { claimed: 8, at: 3 })]);
  const model = lanesAndHosts(s, NOW);
  assert.equal(actor(model, "m:a").history, false);
  const m = machine(model, "m");
  assert.equal(m.history, true);
  assert.equal(m.landed7, 4);
  assert.equal(m.share, 1);
  assert.equal(m.actors.length, 2);
});

test("shares add up over actors and only landings of the last 14 days count", () => {
  const model = lanesAndHosts(world(), NOW);
  const total = model.machines.flatMap((m) => m.actors).reduce((t, a) => t + (a.share ?? 0), 0);
  assert.ok(total <= 1 + 1e-9);
  assert.equal(actor(model, "laptop:a").landed14, 4);
  assert.ok(Math.abs(actor(model, "laptop:a").share - 4 / 6) < 1e-9);
});

test("the text lines say no history yet, name the idle time and never show a percentage per task", () => {
  const lines = hostsLines(lanesAndHosts(world(), NOW), { ago });
  const laptop = lines.find((l) => l.machine === "laptop");
  assert.match(laptop.summary, /^1 working {2}7d 3 {2}14d 4 {2}claim to review 2h {2}claim to landed 4h {2}share 67%$/);
  assert.deepEqual(laptop.actors.map((a) => [a.actor, a.now]), [["laptop:a", "idle since 2026-06-14 18:00"], ["laptop:b", "DEMO-0007 3h"]]);
  assert.equal(laptop.actors[1].stat, "no history yet");
});

test("the team report has a Lanes and hosts section in Markdown, HTML and JSON; the client report has none", () => {
  const s = world();
  const team = reportModel(s, { audience: "team", since: "2026-06-08", now: NOW });
  assert.ok(team.lanesAndHosts.machines.length === 2);
  const md = renderMarkdown(team, "demo");
  assert.match(md, /## Lanes and hosts\n\n\| Machine or lane \| Now \| History \|\n\| --- \| --- \| --- \|\n\| \*\*laptop\*\* \| 1 working \| 7d 3 {2}14d 4 /);
  assert.match(md, /\| laptop:b \| DEMO-0007 3h \| no history yet \|/);
  assert.match(renderHtml(team, "demo"), /<h2>Lanes and hosts<\/h2>.*laptop:b/s);
  const client = reportModel(s, { audience: "client", since: "2026-06-08", now: NOW });
  assert.equal("lanesAndHosts" in client, false);
  assert.doesNotMatch(renderMarkdown(client, "demo") + renderHtml(client, "demo"), /Lanes and hosts|laptop|server/);
});

test("an actor that holds a claim is never idle, even with earlier landings", () => {
  const s = build([landed(1, "m:a", { claimed: 9, at: 8 }), rec(n4(2), { kind: "task", title: "now", state: "claimed", claimed_by: "m:a", claimed_at: hoursAgo(1) })]);
  const a = actor(lanesAndHosts(s, NOW), "m:a");
  assert.equal(a.idleSince, null);
  assert.equal(a.current.id, n4(2));
});
