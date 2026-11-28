import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { activityWrites, heartbeatStale, liveActivities } from "../src/activity.mjs";
import { hostsLines, lanesAndHosts } from "../src/hosts.mjs";
import { buildState } from "../src/items.mjs";
import { ago } from "../src/term.mjs";
import { commitIn, git, lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, remoteLog, setup, storeDir, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const NOW = new Date("2026-06-15T12:00:00Z");
const min = (n) => new Date(NOW.getTime() - n * 60000).toISOString();
const empty = buildState({ config: { idPrefix: "DEMO", project: "demo" }, counters: {}, gaps: new Map(), problems: [] }, []);
const remoteActivity = (env, file = "activity/m/a.json") => JSON.parse(git(env.remote, "show", `main:${file}`));
const snap = (env, file, out) => `git -C ${env.remote} show main:${file} >> ${out}; echo >> ${out}`;
const snaps = (out) => fs.readFileSync(out, "utf8").split(/\n(?=\{)/).filter((x) => x.trim()).map((x) => JSON.parse(x).activity);

function storeWith(dir, machine, lane, rec) {
  fs.mkdirSync(path.join(dir, "activity", machine), { recursive: true });
  fs.writeFileSync(path.join(dir, "activity", machine, `${lane}.json`), JSON.stringify(rec));
}

test("an unchanged activity is not written again until its heartbeat interval has passed", () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".tmp-act-"));
  try {
    storeWith(dir, "m", "a", { activity: "building DEMO-0001", since: min(30), heartbeat: min(4), heartbeatSec: 300 });
    assert.deepEqual(activityWrites(dir, "m:a", "building DEMO-0001", { heartbeatSec: 300, force: false, now: NOW }), {});
    const due = activityWrites(dir, "m:a", "building DEMO-0001", { heartbeatSec: 300, force: false, now: new Date(NOW.getTime() + 61000) });
    const rec = JSON.parse(due["activity/m/a.json"]);
    assert.equal(rec.since, min(30), "the same activity keeps its start");
    assert.equal(rec.heartbeat, new Date(NOW.getTime() + 61000).toISOString());
    const changed = JSON.parse(activityWrites(dir, "m:a", "gate DEMO-0001", { heartbeatSec: 300, force: false, now: NOW })["activity/m/a.json"]);
    assert.deepEqual(changed, { activity: "gate DEMO-0001", since: NOW.toISOString(), heartbeat: NOW.toISOString(), heartbeatSec: 300 });
    assert.deepEqual(activityWrites(dir, "m:b", "idle", { force: false, now: NOW }), {}, "only the worker writes: no interval, no record");
    assert.deepEqual(activityWrites(dir, "m:b", "idle", { now: NOW }), {}, "not even a forced one");
    assert.deepEqual(activityWrites(dir, "tester", "idle", { now: NOW }), {}, "an actor without a lane has no record");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a heartbeat older than 20 minutes reads no heartbeat and the row falls back to the claim", () => {
  const rec = (lane, heartbeat, activity = "building DEMO-0042") => ({ machine: "server", lane, activity, since: min(90), heartbeat, heartbeatSec: 600 });
  const fresh = rec("s", min(2));
  const edge = rec("u", min(20));
  const stale = rec("t", min(21), "review of DEMO-0043");
  assert.equal(heartbeatStale(stale, NOW), true);
  assert.equal(heartbeatStale(edge, NOW), false);
  assert.equal(heartbeatStale(fresh, NOW), false);
  const lines = hostsLines(lanesAndHosts(empty, NOW, [fresh, stale, edge]), { ago });
  const rows = Object.fromEntries(lines.flatMap((h) => h.actors.map((a) => [a.actor, a.now])));
  assert.equal(rows["server:s"], "building DEMO-0042 for 1h, heartbeat 2m ago");
  assert.equal(rows["server:t"], "idle, no heartbeat since 2026-06-15 11:39");
  assert.equal(rows["server:u"], "building DEMO-0042 for 1h, heartbeat 20m ago");
  for (const text of Object.values(rows)) assert.doesNotMatch(text, /%/);
});

test("a lane's row comes from its claim; a stale heartbeat never keeps an old phase on show", () => {
  const claimed = buildState({ config: { idPrefix: "DEMO", project: "demo" }, counters: {}, gaps: new Map(), problems: [] }, [
    { stem: "DEMO-0007", dir: "items", file: "items/DEMO-0007.md", body: "", fm: { id: "DEMO-0007", kind: "task", title: "t", state: "claimed", claimed_by: "server:s", claimed_at: min(30), created: "2026-06-01" } },
  ]);
  const old = { machine: "server", lane: "s", activity: "building DEMO-0001", since: min(1740), heartbeat: min(1740), heartbeatSec: 600 };
  const rows = Object.fromEntries(hostsLines(lanesAndHosts(claimed, NOW, [old]), { ago }).flatMap((h) => h.actors.map((a) => [a.actor, a.now])));
  assert.equal(rows["server:s"], `DEMO-0007 30m, no heartbeat since ${min(1740).slice(0, 16).replace("T", " ")}`);
  assert.doesNotMatch(rows["server:s"], /DEMO-0001/);
});

test("a record without a heartbeat interval is an old hand-written one and is not read", () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".tmp-act-"));
  try {
    storeWith(dir, "m", "a", { activity: "building DEMO-0001", since: min(30), heartbeat: min(1), heartbeatSec: null });
    storeWith(dir, "server", "s", { activity: "idle", since: min(30), heartbeat: min(1), heartbeatSec: 600 });
    const machine = { machine: "m", lanes: [{ project: "demo", name: "a" }] };
    assert.deepEqual(liveActivities(dir, machine, "demo").map((a) => `${a.machine}:${a.lane}`), ["server:s"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("records of lanes this machine no longer has are ignored; other machines' records are kept", () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".tmp-act-"));
  try {
    const rec = { activity: "idle", since: min(1), heartbeat: min(1), heartbeatSec: 300 };
    storeWith(dir, "m", "a", rec);
    storeWith(dir, "m", "gone", rec);
    storeWith(dir, "server", "s", rec);
    const machine = { machine: "m", lanes: [{ project: "demo", name: "a" }, { project: "other", name: "gone" }] };
    assert.deepEqual(liveActivities(dir, machine, "demo").map((a) => `${a.machine}:${a.lane}`), ["m:a", "server:s"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("start, precheck, land and done write no activity record and no commit of their own", () => {
  const env = setup();
  projectRepo(env, { gate: ["true"], precheck: ["true"] });
  const dir = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  const before = remoteLog(env).length;
  lkOkIn(env, dir, ["start"]);
  assert.equal(remoteLog(env).length, before + 1, "the claim is one commit");
  commitIn(dir, "feature.txt");
  lkOkIn(env, dir, ["precheck"]);
  lkOkIn(env, dir, ["land"]);
  assert.deepEqual(remoteLog(env).filter((l) => l.startsWith("activity(")), []);
  assert.throws(() => remoteActivity(env));
  const shown = lkOkIn(env, dir, []);
  assert.match(shown, /m:a {2,}idle since/);
  assert.match(remoteLog(env)[0], new RegExp(`^done\\(${id}\\)`));
});

test("a failing gate in lk land leaves no activity record behind", () => {
  const env = setup();
  projectRepo(env, { gate: ["exit 1"] });
  const dir = makeLane(env, "a");
  lkOk(env, ["new", "task", "--title", "work"]);
  lkOkIn(env, dir, ["start"]);
  commitIn(dir, "feature.txt");
  assert.notEqual(lkIn(env, dir, ["land"]).status, 0);
  assert.throws(() => remoteActivity(env));
  assert.deepEqual(remoteLog(env).filter((l) => l.startsWith("activity(")), []);
});

test("the runner records each phase with its heartbeat interval and writes nothing on an idle tick that changed nothing", () => {
  const env = setup();
  const out = path.join(env.root, "seen");
  fs.writeFileSync(path.join(env.proj, "review.md"), `Review {id}.\nOutcome file: {outcome}\n`);
  projectRepo(env, { gate: [snap(env, "activity/m/s.json", out)], run: { models: { default: "m1" }, reviewPrompt: "review.md" } });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0, heartbeatSec: 120 } });
  const lane = makeLane(env, "s", ["--kind", "server"]);
  const id = lkOk(env, ["new", "task", "--title", "work", "--lane", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  const look = snap(env, "activity/m/s.json", out);
  fs.writeFileSync(scenario, JSON.stringify({ steps: [{ shell: look, commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } }, { shell: look, outcome: { verdict: "pass", findings: [] } }] }));
  process.env.FAKE_SCENARIO = scenario;
  assert.match(lkOkIn(env, lane, ["run", "--once"]), /finished/);
  assert.deepEqual(snaps(out), [`building ${id}`, `review of ${id}`, `gate ${id}`]);
  const rec = remoteActivity(env, "activity/m/s.json");
  assert.equal(rec.activity, "idle");
  assert.equal(rec.heartbeatSec, 120);
  const count = remoteLog(env).length;
  assert.match(lkOkIn(env, lane, ["run", "--once"]), /idle/);
  assert.equal(remoteLog(env).length, count, "an idle tick within the interval makes no commit");
  lkOk(env, ["pause", "--reason", "away"]);
  lkOkIn(env, lane, ["run", "--once"]);
  assert.equal(remoteActivity(env, "activity/m/s.json").activity, "paused: away");
});

test("lk lane remove deletes the lane's activity record; runner.heartbeatSec below 60 is refused", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  lkOkIn(env, dir, ["start"]);
  lkOkIn(env, dir, ["done", id]);
  storeWith(storeDir(env), "m", "a", { activity: "idle", since: min(1), heartbeat: min(1), heartbeatSec: 600 });
  lkOk(env, ["sync"]);
  assert.ok(fs.existsSync(path.join(storeDir(env), "activity", "m", "a.json")));
  lkOk(env, ["lane", "remove", "a"]);
  assert.equal(fs.existsSync(path.join(storeDir(env), "activity", "m", "a.json")), false);
  assert.throws(() => remoteActivity(env));
  writeMachine(env, { runner: { heartbeatSec: 59 } });
  const r = lk(env, ["run", "--once"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /runner.heartbeatSec" must be an integer >= 60/);
  writeMachine(env, { runner: { heartbeatSec: 601 } });
  assert.match(lk(env, ["run", "--once"]).stderr, /runner.heartbeatSec" must be at most 600/);
});
