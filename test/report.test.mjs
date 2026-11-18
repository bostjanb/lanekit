import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildState } from "../src/items.mjs";
import { renderHtml, renderMarkdown, reportModel } from "../src/report.mjs";
import { NOW, daysAgo, fixture, rec } from "./fixtures.mjs";
import { lk, lkOk, setup } from "./helpers.mjs";

function world() {
  const ctx = fixture();
  const extra = [
    rec("secret", { kind: "plan", title: "Quarterly credential rotation", state: "active", internal: "true" }, "plans"),
    rec("DEMO-0030", { kind: "task", title: "Rotate the vault keys", state: "open", plan: "secret" }),
    rec("DEMO-0031", { kind: "task", title: "Hush-hush parser refactor", state: "landed", landed_at: daysAgo(2), plan: "alpha", internal: "true" }),
    rec("DEMO-0032", { kind: "task", title: "Rename the widget", summary: "Clearer names across the product", state: "landed", landed_at: daysAgo(1), plan: "alpha", stamp: "small" }),
    rec("DEMO-0033", { kind: "task", title: "Internal only claim", state: "claimed", claimed_by: "srv:z", claimed_at: daysAgo(0), plan: "alpha", internal: "true" }),
  ];
  const records = ctx.state.records.map((r) => (r.stem === "DEMO-0009" ? { ...r, fm: { ...r.fm, summary: "Client sign-off on the layout" } } : r));
  return buildState({ config: { idPrefix: "DEMO", project: "demo" }, counters: {}, gaps: new Map(), problems: [] }, [...records, ...extra]);
}
const since = "2026-06-08";

test("client report in Markdown has no ids, actors, stamps or internal items, and uses summaries", () => {
  const model = reportModel(world(), { audience: "client", since, now: NOW });
  const md = renderMarkdown(model, "demo");
  assert.doesNotMatch(md, /DEMO-\d|srv:|\bsmall\b|credential rotation|vault keys|Hush-hush|Internal only/i);
  assert.match(md, /Clearer names across the product/);
  assert.match(md, /^- Waiting on client: Client sign-off on the layout$/m);
  assert.doesNotMatch(md, /Waiting on user/);
  assert.doesNotMatch(md, /Which vendor/);
  assert.match(md, /^## alpha$/m);
  assert.doesNotMatch(JSON.stringify(model), /DEMO-\d|srv:|vault|Hush|credential/);
  assert.match(md, /The forecast divides the remaining work/);
});

test("internal items still count in the totals of a visible plan but are not listed", () => {
  const withInternal = reportModel(world(), { audience: "client", since, now: NOW });
  const alpha = withInternal.plans.find((p) => p.title === "alpha");
  assert.equal(alpha.group.total.count, 10);
  assert.equal(alpha.delivered.length, 4);
  assert.equal(alpha.deliveredCount, 5);
  assert.ok(!withInternal.plans.some((p) => p.title === "Quarterly credential rotation"));
});

test("team report lists ids, actors, blockers and stale claims", () => {
  const md = renderMarkdown(reportModel(world(), { audience: "team", since, now: NOW }), "demo");
  assert.match(md, /Hush-hush parser refactor \(DEMO-0031\)/);
  assert.match(md, /task 5 \(DEMO-0005, srv:b, stacked on DEMO-0010\)/);
  assert.match(md, /^- user: Which vendor do we pick\? \(DEMO-0020\)$/m);
  assert.match(md, /## Needs attention\n\n- Claim older than 24h: DEMO-0005 \(srv:b, 30h\)/);
  assert.match(md, /Quarterly credential rotation \(secret\)/);
  assert.match(md, /^# demo progress report/);
});

test("delivered lists only tasks landed since the date, and --plan style filtering works", () => {
  const state = world();
  const recent = reportModel(state, { audience: "team", since: "2026-06-14", now: NOW });
  assert.deepEqual(recent.plans.find((p) => p.key === "alpha").delivered.map((d) => d.id), ["DEMO-0001", "DEMO-0032"]);
  const only = reportModel(state, { audience: "team", since, planKey: "beta", now: NOW });
  assert.deepEqual(only.plans.map((p) => p.key), ["beta"]);
});

test("html report is self-contained, escaped, themed and client-safe", () => {
  const base = world();
  const records = base.records.map((r) => (r.stem === "DEMO-0032" ? { ...r, fm: { ...r.fm, summary: "<script>alert(1)</script> & more" } } : r));
  const state = buildState(base, records);
  for (const audience of ["client", "team"]) {
    const html = renderHtml(reportModel(state, { audience, since, now: NOW }), "demo & co");
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /prefers-color-scheme:dark/);
    assert.match(html, /@page\{size:A4/);
    assert.match(html, /<title>demo &amp; co progress report<\/title>/);
    assert.doesNotMatch(html, /<script|https?:\/\/|<link|@import/);
    assert.match(html, /class="bar"/);
    assert.match(html, /The forecast divides the remaining work/);
    assert.match(html, /generated 2026-06-15/);
  }
  const clientHtml = renderHtml(reportModel(state, { audience: "client", since, now: NOW }), "demo");
  assert.match(clientHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; more/);
  assert.doesNotMatch(clientHtml, /DEMO-\d|srv:|vault keys/);
});

test("lk report writes a file with --out and rejects bad options", () => {
  const env = setup();
  const plan = lkOk(env, ["new", "plan", "--title", "Alpha", "--id", "alpha", "--summary", "First"]);
  lkOk(env, ["new", "task", "--title", "one", "--plan", plan]);
  const out = path.join(env.root, "r.html");
  lkOk(env, ["report", "--audience", "client", "--format", "html", "--out", out]);
  assert.match(fs.readFileSync(out, "utf8"), /<h2>Alpha/);
  assert.match(lkOk(env, ["report"]), /^# demo progress report/);
  assert.equal(lk(env, ["report", "--audience", "press"]).status, 1);
  assert.equal(lk(env, ["report", "--format", "pdf"]).status, 1);
  assert.equal(lk(env, ["report", "--since", "yesterday"]).status, 1);
  assert.equal(lk(env, ["report", "--plan", "nope"]).status, 1);
});

test("the team report shows built and checks of a delivered item from its result; the client report shows nothing from it", () => {
  const body = "\n## Result\n\nbuilt: Renamed the widget\nbuilt: Updated the docs\nchecks: unit: 12/12\nchecks: lint: 1/1\nattack: the old name in the exports\n";
  const base = world();
  const state = buildState({ config: base.config, counters: {}, gaps: new Map(), problems: [] }, base.records.map((r) => (r.stem === "DEMO-0032" ? { ...r, body } : r)));
  const team = renderMarkdown(reportModel(state, { audience: "team", since, now: NOW }), "demo");
  assert.match(team, /^- Rename the widget \(DEMO-0032\) - built: Renamed the widget; Updated the docs - checks 13\/13$/m);
  const html = renderHtml(reportModel(state, { audience: "team", since, now: NOW }), "demo");
  assert.match(html, /built: Renamed the widget; Updated the docs - checks 13\/13/);
  const clientModel = reportModel(state, { audience: "client", since, now: NOW });
  const client = renderMarkdown(clientModel, "demo") + renderHtml(clientModel, "demo") + JSON.stringify(clientModel);
  assert.doesNotMatch(client, /Updated the docs|13\/13|old name in the exports|checks \d/);
  assert.match(client, /Clearer names across the product/);
});
