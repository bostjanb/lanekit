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
    storeWith(dir, "m", "b", { activity: "idle", since: min(600), heartbeat: min(600), heartbeatSec: null });
    assert.deepEqual(activityWrites(dir, "m:b", "idle", { force: false, now: NOW }), {}, "a record by hand promises no heartbeat");
    assert.deepEqual(activityWrites(dir, "tester", "idle", { now: NOW }), {}, "an actor without a lane has no record");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a heartbeat older than three intervals says so instead of pretending work goes on", () => {
  const fresh = { machine: "server", lane: "s", activity: "building DEMO-0042", since: min(90), heartbeat: min(2), heartbeatSec: 300 };
  const stale = { machine: "server", lane: "t", activity: "review of DEMO-0043", since: min(200), heartbeat: min(16), heartbeatSec: 300 };
  const edge = { ...stale, lane: "u", heartbeat: min(15) };
  const hand = { machine: "laptop", lane: "a", activity: "gate DEMO-0044", since: min(600), heartbeat: min(600), heartbeatSec: null };
  assert.equal(heartbeatStale(stale, NOW), true);
  assert.equal(heartbeatStale(edge, NOW), false);
  assert.equal(heartbeatStale(hand, NOW), false);
  const lines = hostsLines(lanesAndHosts(empty, NOW, [fresh, stale, edge, hand]), { ago });
  const rows = Object.fromEntries(lines.flatMap((h) => h.actors.map((a) => [a.actor, a.now])));
  assert.equal(rows["server:s"], "building DEMO-0042 for 1h, heartbeat 2m ago");
  assert.equal(rows["server:t"], "review of DEMO-0043 for 3h, no heartbeat since 2026-06-15 11:44");
  assert.equal(rows["server:u"], "review of DEMO-0043 for 3h, heartbeat 15m ago");
  assert.equal(rows["laptop:a"], "gate DEMO-0044 for 10h");
  for (const text of Object.values(rows)) assert.doesNotMatch(text, /%/);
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

test("start, precheck, land and done record the lane's activity, batched with the commits they make", () => {
  const env = setup();
  const out = path.join(env.root, "seen");
  projectRepo(env, { gate: [snap(env, "activity/m/a.json", out)], precheck: [snap(env, "activity/m/a.json", out)] });
  const dir = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  const before = remoteLog(env).length;
  lkOkIn(env, dir, ["start"]);
  assert.equal(remoteLog(env).length, before + 1, "the claim and the activity are one commit");
  assert.deepEqual({ ...remoteActivity(env), since: 0, heartbeat: 0 }, { activity: `building ${id}`, since: 0, heartbeat: 0, heartbeatSec: null });
  commitIn(dir, "feature.txt");
  lkOkIn(env, dir, ["precheck"]);
  assert.equal(remoteActivity(env).activity, `building ${id}`);
  lkOkIn(env, dir, ["land"]);
  assert.deepEqual(snaps(out), [`precheck ${id}`, `gate ${id}`]);
  assert.equal(remoteActivity(env).activity, "idle");
  assert.match(remoteLog(env)[0], /^done\(/, "idle rides on the done commit");
  const shown = lkOkIn(env, dir, []);
  assert.match(shown, /m:a {2,}idle for 0m/);
});

test("a failing gate in lk land puts the lane's earlier activity back", () => {
  const env = setup();
  projectRepo(env, { gate: ["exit 1"] });
  const dir = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  lkOkIn(env, dir, ["start"]);
  commitIn(dir, "feature.txt");
  assert.notEqual(lkIn(env, dir, ["land"]).status, 0);
  assert.equal(remoteActivity(env).activity, `building ${id}`);
  assert.ok(remoteLog(env).some((l) => l === `activity(m:a): gate ${id}`));
});

test("lk done of the lane's own task records idle; of another task it leaves the activity alone", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const mine = lkOk(env, ["new", "task", "--title", "mine"]);
  const other = lkOk(env, ["new", "task", "--title", "other"]);
  lkOkIn(env, dir, ["start", mine]);
  lkOk(env, ["claim", other]);
  lkOkIn(env, dir, ["done", other]);
  assert.equal(remoteActivity(env).activity, `building ${mine}`);
  lkOkIn(env, dir, ["done", mine]);
  assert.equal(remoteActivity(env).activity, "idle");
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
  assert.ok(fs.existsSync(path.join(storeDir(env), "activity", "m", "a.json")));
  lkOk(env, ["lane", "remove", "a"]);
  assert.equal(fs.existsSync(path.join(storeDir(env), "activity", "m", "a.json")), false);
  assert.throws(() => remoteActivity(env));
  writeMachine(env, { runner: { heartbeatSec: 59 } });
  const r = lk(env, ["run", "--once"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /runner.heartbeatSec" must be an integer >= 60/);
});
