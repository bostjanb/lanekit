import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fleetHosts, fleetLine, hostsLines, lanesAndHosts, probeLanes, stuckHint, stuckWork } from "../src/hosts.mjs";
import { buildState } from "../src/items.mjs";
import { renderHtml, renderMarkdown, reportModel } from "../src/report.mjs";
import { renderStatusPage } from "../src/status-page.mjs";
import { ago } from "../src/term.mjs";
import { NOW, hoursAgo, rec } from "./fixtures.mjs";

const n4 = (n) => `DEMO-${String(n).padStart(4, "0")}`;
const landed = (n, actor, { claimed, review, at }) => rec(n4(n), { kind: "task", title: `task ${n}`, state: "landed", estimate: "1", claimed_by: actor, claimed_at: hoursAgo(claimed), landed_at: hoursAgo(at), ...(review === undefined ? {} : { review_at: hoursAgo(review) }) });
const build = (records) => buildState({ config: { idPrefix: "DEMO", project: "demo" }, counters: {}, gaps: new Map(), problems: [] }, records);
const machine = (model, name) => model.machines.find((m) => m.machine === name);
const actor = (model, name) => model.machines.flatMap((m) => m.actors).find((a) => a.actor === name);
const H = 3600000;
const registered = (...actors) => actors.map((a) => ({ actor: a, state: "clean" }));
const WORLD = registered("laptop:a", "laptop:b", "server:s");
const worldModel = () => lanesAndHosts(world(), NOW, [], WORLD);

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
  const model = worldModel();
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
  const s = actor(worldModel(), "server:s");
  assert.equal(s.history, false);
  for (const k of ["landed7", "landed14", "claimToReview", "claimToLanded", "share"]) assert.equal(s[k], null, k);
  assert.equal(s.idleSince, hoursAgo(2));
  const b = actor(worldModel(), "laptop:b");
  assert.equal(b.history, false);
  assert.equal(b.landed7, null);
});

test("a median needs three samples of its own kind", () => {
  const s = build([landed(1, "m:a", { claimed: 5, review: 4, at: 3 }), landed(2, "m:a", { claimed: 6, review: 5, at: 4 }), landed(3, "m:a", { claimed: 7, at: 5 })]);
  const a = actor(lanesAndHosts(s, NOW, [], registered("m:a")), "m:a");
  assert.equal(a.history, true);
  assert.equal(a.claimToLanded, 2 * H);
  assert.equal(a.claimToReview, null);
});

test("a machine sums its lanes and pools their history", () => {
  const s = build([landed(1, "m:a", { claimed: 5, at: 4 }), landed(2, "m:a", { claimed: 6, at: 4 }), landed(3, "m:b", { claimed: 7, at: 3 }), landed(4, "m:b", { claimed: 8, at: 3 })]);
  const model = lanesAndHosts(s, NOW, [], registered("m:a", "m:b"));
  assert.equal(actor(model, "m:a").history, false);
  const m = machine(model, "m");
  assert.equal(m.history, true);
  assert.equal(m.landed7, 4);
  assert.equal(m.share, 1);
  assert.equal(m.actors.length, 2);
});

test("shares add up over actors and only landings of the last 14 days count", () => {
  const model = worldModel();
  const total = model.machines.flatMap((m) => m.actors).reduce((t, a) => t + (a.share ?? 0), 0);
  assert.ok(total <= 1 + 1e-9);
  assert.equal(actor(model, "laptop:a").landed14, 4);
  assert.ok(Math.abs(actor(model, "laptop:a").share - 4 / 6) < 1e-9);
});

test("the text lines say no history yet, name the idle time and never show a percentage per task", () => {
  const lines = hostsLines(worldModel(), { ago });
  const laptop = lines.find((l) => l.machine === "laptop");
  assert.match(laptop.summary, /^1 working {2}7d 3 {2}14d 4 {2}claim to review 2h {2}claim to landed 4h {2}share 67%$/);
  assert.deepEqual(laptop.actors.map((a) => [a.actor, a.now]), [["laptop:a", "idle since 2026-06-14 18:00"], ["laptop:b", "DEMO-0007 3h"]]);
  assert.equal(laptop.actors[1].stat, "no history yet");
});

test("the team report has a Lanes and hosts section in Markdown, HTML and JSON; the client report has none", () => {
  const s = world();
  const team = reportModel(s, { audience: "team", since: "2026-06-08", now: NOW, checkouts: WORLD });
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

test("a lane that lands another lane's task is credited: a row, the idle time and a count of the last 14 days", () => {
  const by = (r, at, actor) => ({ ...r, body: `## Runs\n\n- ${hoursAgo(at + 1)} ${r.fm.claimed_by} review\n- ${hoursAgo(at)} ${actor} landed commits=a..b result=ok\n` });
  const s = build([
    by(landed(1, "server:s", { claimed: 30, at: 20 }), 20, "laptop:a"),
    by(landed(2, "server:s", { claimed: 9, at: 4 }), 4, "laptop:a"),
    by(landed(3, "server:s", { claimed: 500, at: 400 }), 400, "laptop:a"),
    by(landed(4, "server:s", { claimed: 8, at: 6 }), 6, "server:s"),
    { ...rec(n4(5), { kind: "task", title: "review", state: "review", claimed_by: "server:s", claimed_at: hoursAgo(3), review_at: hoursAgo(2) }), body: `## Runs\n\n- ${hoursAgo(50)} laptop:a landed\n` },
  ]);
  const model = lanesAndHosts(s, NOW, [], registered("laptop:a", "server:s"));
  const a = actor(model, "laptop:a");
  assert.equal(a.landedForOthers14, 2);
  assert.equal(a.history, false);
  assert.equal(a.idleSince, hoursAgo(4));
  assert.equal(actor(model, "server:s").landedForOthers14, 0);
  assert.equal(machine(model, "laptop").landedForOthers14, 2);
  const line = hostsLines(model, { ago }).find((l) => l.machine === "laptop").actors[0];
  assert.equal(line.now, `idle since ${hoursAgo(4).slice(0, 16).replace("T", " ")}`);
  assert.equal(line.stat, "no history yet  landed for others 14d 2");
});

test("a landing made by reconcile is no lane's work: no row and no credit, the task counts for its claimant", () => {
  const body = `## Runs\n\n- ${hoursAgo(5)} server:s review\n- ${hoursAgo(4)} reconcile landed commits=abc1234 — merged into main; evidence branch abc1234\n`;
  const model = lanesAndHosts(build([{ ...landed(1, "server:s", { claimed: 9, at: 4 }), body }]), NOW, [], registered("server:s"));
  assert.deepEqual(model.machines.map((m) => m.machine), ["server"]);
  assert.equal(actor(model, "server:s").landedForOthers14, 0);
  assert.equal(actor(model, "server:s").idleSince, hoursAgo(4));
});

test("a task without a run log, or landed by its own lane, credits nobody else", () => {
  const model = worldModel();
  assert.ok(model.machines.flatMap((m) => [m, ...m.actors]).every((x) => x.landedForOthers14 === 0));
  assert.equal(hostsLines(model, { ago }).find((l) => l.machine === "laptop").actors[1].stat, "no history yet");
});

test("a registered lane with no claim gets a row; unclaimed work on disk is marked, pushed commits are not", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-probe-"));
  const run = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@x.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@x.invalid" } });
  run(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  const mk = (name) => {
    const d = path.join(dir, name);
    run(dir, "clone", "-q", "origin.git", name);
    return d;
  };
  const first = mk("seed");
  run(first, "checkout", "-q", "-B", "main");
  fs.writeFileSync(path.join(first, "f"), "1");
  run(first, "add", "-A");
  run(first, "commit", "-q", "-m", "one");
  run(first, "push", "-q", "origin", "main");
  const clean = mk("clean");
  const dirty = mk("dirty");
  fs.writeFileSync(path.join(dirty, "new"), "x");
  const ahead = mk("ahead");
  fs.writeFileSync(path.join(ahead, "g"), "2");
  run(ahead, "add", "-A");
  run(ahead, "commit", "-q", "-m", "local");
  const pushed = mk("pushed");
  run(pushed, "checkout", "-q", "-b", "side");
  fs.writeFileSync(path.join(pushed, "h"), "3");
  run(pushed, "add", "-A");
  run(pushed, "commit", "-q", "-m", "side");
  run(pushed, "push", "-q", "origin", "side");
  const plain = path.join(dir, "plain");
  fs.mkdirSync(plain);
  const lane = (name, p) => ({ project: "demo", name, path: p, kind: "dev" });
  const machine = { machine: "m", lanes: [lane("clean", clean), lane("dirty", dirty), lane("ahead", ahead), lane("pushed", pushed), lane("plain", plain), lane("gone", path.join(dir, "gone")), { ...lane("other", clean), project: "else" }] };
  const probed = probeLanes(machine, "demo");
  assert.deepEqual(probed.map((p) => [p.actor, p.state]), [["m:clean", "clean"], ["m:dirty", "working"], ["m:ahead", "working"], ["m:pushed", "clean"], ["m:plain", "not-a-repo"], ["m:gone", "missing"]]);
  const lines = hostsLines(lanesAndHosts(world(), NOW, [], probed), { ago }).find((l) => l.machine === "m").actors;
  const now = (name) => lines.find((l) => l.actor === `m:${name}`).now;
  assert.equal(now("clean"), "idle");
  assert.equal(now("dirty"), "working, unclaimed");
  assert.equal(now("ahead"), "working, unclaimed");
  assert.equal(now("plain"), "idle; not a repo");
  assert.equal(now("gone"), "idle; path missing");
  assert.equal(actor(lanesAndHosts(world(), NOW, [], probed), "m:dirty").current, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a lane with a claim is not marked working, unclaimed", () => {
  const model = lanesAndHosts(world(), NOW, [], [{ actor: "laptop:b", state: "working" }]);
  assert.equal(hostsLines(model, { ago }).find((l) => l.machine === "laptop").actors.find((a) => a.actor === "laptop:b").now.startsWith("DEMO-0007"), true);
});

const beat = (machine, lane, activity, minutes, since = 90) => ({ machine, lane, activity, since: new Date(NOW.getTime() - since * 60000).toISOString(), heartbeat: new Date(NOW.getTime() - minutes * 60000).toISOString(), heartbeatSec: 600 });

function retiredWorld() {
  const body = `## Runs\n\n- ${hoursAgo(1)} laptop:lane-a landed commits=a..b result=ok\n`;
  return build([
    landed(1, "laptop:lane-a", { claimed: 30, at: 20 }),
    landed(2, "laptop:lane-a", { claimed: 20, at: 10 }),
    landed(3, "laptop", { claimed: 9, at: 2 }),
    { ...landed(4, "server:s", { claimed: 8, at: 1 }), body },
    rec(n4(5), { kind: "task", title: "review", state: "review", claimed_by: "old:a", claimed_at: hoursAgo(9), review_at: hoursAgo(7) }),
  ]);
}

test("an actor that only history names has no row; its work stays in the figures of its machine", () => {
  const model = lanesAndHosts(retiredWorld(), NOW, [], registered("laptop:a"));
  assert.deepEqual(model.machines.map((m) => [m.machine, m.actors.map((a) => a.actor)]), [["laptop", ["laptop:a"]], ["old", []], ["server", []]]);
  const laptop = machine(model, "laptop");
  assert.deepEqual([laptop.landed7, laptop.landed14, laptop.landedForOthers14, laptop.idleSince], [3, 3, 1, hoursAgo(1)]);
  assert.equal(laptop.share, 0.75);
  assert.equal(machine(model, "old").idleSince, hoursAgo(7));
  const lines = hostsLines(model, { ago });
  assert.deepEqual(lines.flatMap((m) => m.actors.map((a) => a.actor)), ["laptop:a"]);
  assert.match(lines[0].summary, /^0 working {2}7d 3 .* landed for others 14d 1$/);
  const team = reportModel(retiredWorld(), { audience: "team", since: "2026-06-08", now: NOW, checkouts: registered("laptop:a") });
  assert.doesNotMatch(renderMarkdown(team, "demo").split("## Lanes and hosts")[1], /laptop:lane-a|\| laptop \||old:a/);
});

test("a claim or a heartbeat record keeps the row of an actor that is not registered here", () => {
  const s = build([
    landed(1, "server:s", { claimed: 9, at: 8 }),
    landed(2, "server:t", { claimed: 9, at: 8 }),
    landed(3, "server", { claimed: 9, at: 8 }),
    rec(n4(4), { kind: "task", title: "now", state: "claimed", claimed_by: "server", claimed_at: hoursAgo(1) }),
  ]);
  const model = lanesAndHosts(s, NOW, [beat("server", "t", "idle", 50)]);
  assert.deepEqual(machine(model, "server").actors.map((a) => a.actor), ["server", "server:t"]);
  assert.equal(machine(model, "server").idleSince, null);
});

test("the fleet still dates a host's idle time from the work of lanes that have no row", () => {
  const model = lanesAndHosts(retiredWorld(), NOW);
  const [laptop, nas] = fleetHosts(model, ["laptop", "nas"], NOW);
  assert.deepEqual([laptop.state, laptop.idleSince, laptop.idleMs], ["idle", hoursAgo(1), H]);
  assert.equal(nas.idleSince, null);
});

test("the status page lists the lanes of a machine, not the actors history names", () => {
  const lanes = lanesAndHosts(retiredWorld(), NOW, [], registered("laptop:a"));
  const page = renderStatusPage({
    project: "demo", machineName: "laptop", now: NOW, user: "sam", landBranch: null, integrationBranch: null, landAhead: null, landBundles: null,
    paused: [], working: [], review: [], plans: [], landed: 4, digest: [], waitingOnOthers: [], results: [], gaps: null, nextUp: [], claimedAt: new Map(), lanesAndHosts: lanes,
  });
  const section = page.split("## Lanes and hosts")[1];
  assert.match(section, /- \*\*laptop\*\*: 0 working · 7d 3 .*\n {2}- laptop:a: idle\n- \*\*old\*\*: 0 working · no history yet\n- \*\*server\*\*: /);
  assert.doesNotMatch(section, /laptop:lane-a|- laptop: |old:a|server:s\b/);
});

test("a fleet lists every named host, idle ones included, with state, task, idle time and heartbeat age", () => {
  const model = lanesAndHosts(world(), NOW, [beat("laptop", "b", "building DEMO-0007", 2), beat("server", "s", "idle", 4), beat("old", "a", "idle", 50)]);
  const rows = fleetHosts(model, ["laptop", "server", "old", "nas", "away"], NOW, { paused: (h) => (h === "away" ? { pausedUntil: null, reason: "travelling" } : null), hasProfile: (h) => h !== "nas" });
  assert.deepEqual(rows.map((r) => [r.host, r.state]), [["laptop", "working"], ["server", "idle"], ["old", "no heartbeat"], ["nas", "no profile"], ["away", "paused"]]);
  const [laptop, server, old, , away] = rows;
  assert.deepEqual([laptop.current.id, laptop.heartbeatAgeMs], [n4(7), 2 * 60000]);
  assert.deepEqual([server.current, server.idleSince, server.idleMs, server.heartbeatAgeMs], [null, hoursAgo(2), 2 * H, 4 * 60000]);
  assert.deepEqual([old.heartbeatAgeMs, old.heartbeat], [null, new Date(NOW.getTime() - 50 * 60000).toISOString()]);
  assert.deepEqual(away.paused, { until: null, reason: "travelling" });
  const text = (r) => fleetLine(r, ago);
  assert.equal(text(laptop), `working  ${n4(7)} 3h  heartbeat 2m ago`);
  assert.equal(text(server), "idle  for 2h  heartbeat 4m ago");
  assert.match(text(old), /^no heartbeat since 2026-06-15 11:10$/);
  assert.equal(text(rows[3]), "no profile");
  assert.equal(text(away), "paused  travelling  no heartbeat");
});

test("a host with no record and no claim is idle without a heartbeat, and a second claim shows as a count", () => {
  const s = build([
    rec(n4(1), { kind: "task", title: "a", state: "claimed", claimed_by: "laptop:a", claimed_at: hoursAgo(1) }),
    rec(n4(2), { kind: "task", title: "b", state: "claimed", claimed_by: "laptop:b", claimed_at: hoursAgo(2) }),
  ]);
  const [laptop, nas] = fleetHosts(lanesAndHosts(s, NOW), ["laptop", "nas"], NOW);
  assert.equal(fleetLine(laptop, ago), `working  ${n4(1)} 1h +1  no heartbeat`);
  assert.deepEqual([nas.state, nas.idleMs, nas.heartbeat], ["idle", null, null]);
  assert.equal(fleetLine(nas, ago), "idle  no heartbeat");
});

test("work no assigned host may take is named with the reason of each refusal", () => {
  const state = build([
    rec(n4(1), { kind: "task", title: "free", state: "open", tier: "fast" }),
    rec(n4(2), { kind: "task", title: "gpu", state: "open", tier: "fast", needs: ["gpu"] }),
    rec(n4(3), { kind: "task", title: "deep", state: "open", tier: "deep" }),
    rec(n4(4), { kind: "task", title: "both", state: "open", tier: "deep", needs: ["gpu"] }),
  ]);
  state.config.agent = { tiers: ["fast", "standard", "deep"], efforts: [], models: {}, rules: null, configured: true };
  const light = { tiers: ["fast"], roles: null, provides: [] };
  const stuck = stuckWork(state, [{ host: "laptop", profile: light }, { host: "nas", profile: null }]);
  assert.deepEqual(stuck.map((t) => t.id), [n4(2), n4(3), n4(4)]);
  assert.equal(stuck[0].why[0].why, "needs gpu, which this machine's profile does not provide");
  assert.equal(stuckHint(stuck, 2), "3 eligible tasks no assigned host may take: DEMO-0002 (needs gpu, no profile for nas), DEMO-0003 (tier deep, no profile for nas), and 1 more");
  assert.deepEqual(stuckWork(state, [{ host: "big", profile: { tiers: null, roles: null, provides: ["gpu"] } }]), []);
  assert.deepEqual(stuckWork(state, []).map((t) => t.id), [n4(1), n4(2), n4(3), n4(4)]);
  assert.match(stuckHint(stuckWork(state, []), 1), /^4 eligible tasks no assigned host may take: DEMO-0001 \(no host assigned\), and 3 more$/);
  assert.equal(stuckHint([]), null);
});
