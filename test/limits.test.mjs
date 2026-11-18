import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadProject } from "../src/config.mjs";
import { buildState } from "../src/items.mjs";
import { localDay, startedToday } from "../src/runner.mjs";
import { git, lk, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir, writeMachine } from "./helpers.mjs";
import { rec } from "./fixtures.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lk.mjs");

function world(run = {}, tasks = 3) {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" }, ...run } });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lane = makeLane(env, "s", ["--kind", "server"]);
  for (let i = 0; i < tasks; i++) lkOk(env, ["new", "task", "--title", `work ${i + 1}`, "--lane", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  process.env.FAKE_SCENARIO = scenario;
  const w = { env, lane, scenario, steps: (steps) => fs.writeFileSync(scenario, JSON.stringify({ steps })) };
  return w;
}

const n4 = (n) => `DEMO-${String(n).padStart(4, "0")}`;
const tick = (w) => lkOkIn(w.env, w.lane, ["run", "--once"]);
const state = (w, id) => /^state: (.+)$/m.exec(fs.readFileSync(path.join(storeDir(w.env), "items", `${id}.md`), "utf8"))[1];
const done = (file) => ({ commit: [{ file }], outcome: { status: "done", summary: "ok" } });
const asks = (id, file) => ({ shell: `${process.execPath} ${BIN} block ${id} --question "Which one?"`, commit: [{ file }] });
const blocked = { outcome: { status: "blocked", question: "Which one?" } };
const control = (w) => JSON.parse(fs.readFileSync(path.join(storeDir(w.env), "control", "m.json"), "utf8"));
const activity = (w) => JSON.parse(git(w.env.remote, "show", "main:activity/m/s.json")).activity;

test("an agent that runs lk block itself: the task is parked needs-input and the runner takes the next one", () => {
  for (const outcome of [{ outcome: { status: "blocked", question: "q" } }, { outcome: { status: "done", summary: "ok" } }, {}]) {
    const w = world({}, 2);
    w.steps([{ ...asks(n4(1), "a.txt"), ...outcome }, done("b.txt")]);
    assert.equal(tick(w), `tick: finished ${n4(1)} (needs input)`);
    assert.equal(state(w, n4(1)), "needs-input");
    assert.equal(git(path.join(w.env.root, "project.git"), "show", `refs/wip/m/s/${n4(1)}:a.txt`), "x\n", "the work is parked");
    assert.equal(git(w.lane, "status", "--porcelain"), "");
    assert.match(tick(w), new RegExp(`tick: finished ${n4(2)}$`));
    assert.equal(state(w, n4(2)), "review");
  }
});

test("unansweredPolicy wait: the lane starts nothing while one of its tasks waits for an answer", () => {
  const w = world({ unansweredPolicy: "wait" }, 2);
  w.steps([blocked, done("b.txt")]);
  assert.equal(tick(w), `tick: finished ${n4(1)} (needs input)`);
  assert.equal(tick(w), `tick: idle (waiting for an answer to ${n4(1)} (unansweredPolicy wait))`);
  assert.equal(state(w, n4(2)), "open");
  assert.equal(activity(w), `idle: waiting for an answer to ${n4(1)} (unansweredPolicy wait)`);
  lkOk(w.env, ["answer", n4(1), "the first"]);
  assert.match(tick(w), /tick: finished DEMO-000[12]$/);
});

test("maxTasksPerDay: once the lane started that many tasks today it idles and says until when", () => {
  const w = world({ maxTasksPerDay: 1 }, 2);
  w.steps([done("a.txt"), done("b.txt")]);
  assert.match(tick(w), new RegExp(`tick: finished ${n4(1)}$`));
  const now = new Date();
  const tomorrow = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const note = `maxTasksPerDay 1 reached; the next task starts on ${tomorrow}`;
  assert.equal(tick(w), `tick: idle (${note})`);
  assert.equal(state(w, n4(2)), "open");
  assert.equal(activity(w), `idle: ${note}`);
  assert.match(git(w.env.remote, "show", "main:STATUS.md"), new RegExp(`m:s: idle: ${note}`));
});

test("maxTasksPerDay counts the lane's claims of the local calendar day only", () => {
  const keep = process.env.TZ;
  process.env.TZ = "Pacific/Auckland";
  try {
    counted();
  } finally {
    if (keep === undefined) delete process.env.TZ;
    else process.env.TZ = keep;
  }
});

function counted() {
  const now = new Date(2026, 5, 15, 0, 30);
  const before = new Date(2026, 5, 14, 23, 59).toISOString();
  const today = new Date(2026, 5, 15, 0, 10).toISOString();
  const s = buildState({ config: { idPrefix: "DEMO" }, counters: {}, gaps: new Map(), problems: [] }, [
    rec(n4(1), { kind: "task", title: "a", state: "landed", claimed_by: "m:s", claimed_at: before }),
    rec(n4(2), { kind: "task", title: "b", state: "review", claimed_by: "m:s", claimed_at: today }),
    rec(n4(3), { kind: "task", title: "c", state: "needs-input", claimed_by: "m:s", claimed_at: today }),
    rec(n4(4), { kind: "task", title: "d", state: "claimed", claimed_by: "m:t", claimed_at: today }),
  ]);
  assert.equal(new Date(today).getUTCDate(), 14, "the day differs in UTC");
  assert.equal(startedToday(s, "m:s", now), 2);
}

test("stopAfterFailures: tasks in a row that end in needs-input pause the machine until lk resume", () => {
  const w = world({ stopAfterFailures: 2 }, 4);
  w.steps([blocked, asks(n4(2), "b.txt"), blocked, done("d.txt")]);
  assert.equal(tick(w), `tick: finished ${n4(1)} (needs input)`);
  assert.equal(fs.existsSync(path.join(storeDir(w.env), "control", "m.json")), false);
  assert.equal(tick(w), `tick: finished ${n4(2)} (needs input)`);
  const reason = `stopAfterFailures: 2 tasks in a row ended in needs-input, the last ${n4(2)}`;
  assert.deepEqual(control(w), { pausedUntil: null, reason });
  assert.equal(activity(w), `paused: ${reason}`);
  assert.equal(tick(w), `tick: paused (${reason})`);
  assert.equal(state(w, n4(3)), "open");
  lkOk(w.env, ["resume"]);
  assert.equal(tick(w), `tick: finished ${n4(3)} (needs input)`, "the count starts again after a resume");
  assert.deepEqual(control(w), { pausedUntil: null, reason: "" });
  assert.match(tick(w), new RegExp(`tick: finished ${n4(4)}$`));
});

test("stopAfterFailures counts only tasks in a row: a published task resets the count", () => {
  const w = world({ stopAfterFailures: 2 }, 3);
  w.steps([blocked, done("b.txt"), blocked]);
  for (let i = 0; i < 3; i++) tick(w);
  assert.deepEqual(["needs-input", "review", "needs-input"], [1, 2, 3].map((n) => state(w, n4(n))));
  assert.equal(fs.existsSync(path.join(storeDir(w.env), "control", "m.json")), false);
});

test("the run limits are validated; all are off by default", () => {
  const env = setup();
  projectRepo(env);
  for (const [run, message] of [
    [{ maxTasksPerDay: 0 }, /"run.maxTasksPerDay" must be an integer >= 1/],
    [{ stopAfterFailures: "2" }, /"run.stopAfterFailures" must be an integer >= 1/],
    [{ unansweredPolicy: "later" }, /"run.unansweredPolicy" must be one of next, wait/],
  ]) {
    fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, run }));
    const r = lk(env, ["status"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
  }
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, run: {} }));
  const run = loadProject(env.proj, env.proj).run;
  assert.deepEqual([run.maxTasksPerDay, run.stopAfterFailures, run.unansweredPolicy], [null, null, "next"]);
});
