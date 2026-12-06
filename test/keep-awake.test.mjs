import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { keepAwake, readSleeps, sleepWatch } from "../src/commands/run.mjs";
import { parseProfile } from "../src/profile.mjs";
import { homeEnv, lk, lkIn, lkOk, makeLane, projectRepo, setup, waitFor, writeMachine } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, "fake-claude.mjs");
const SERVICE = path.join(HERE, "fake-service.mjs");

function fakeSpawn() {
  const calls = [];
  const fn = (cmd, args) => {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = () => (child.killed = true);
    child.unref = () => {};
    calls.push({ cmd, args, child });
    return child;
  };
  return { fn, calls };
}

test("keepAwake runs one caffeinate -i -s -w <pid> on macOS while held, kills it on release, and does nothing elsewhere", () => {
  const s = fakeSpawn();
  const awake = keepAwake({ LANEKIT_KEEPAWAKE_PLATFORM: "darwin" }, s.fn);
  awake.set(false);
  assert.equal(s.calls.length, 0);
  awake.set(true);
  awake.set(true);
  assert.equal(s.calls.length, 1, "held once, not once per pass");
  assert.deepEqual([s.calls[0].cmd, ...s.calls[0].args], ["caffeinate", "-i", "-s", "-w", String(process.pid)]);
  assert.equal(awake.held, true);
  awake.set(false);
  assert.equal(s.calls[0].child.killed, true);
  assert.equal(awake.held, false);
  awake.set(true);
  s.calls[1].child.emit("exit", 0);
  assert.equal(awake.held, false, "a caffeinate that ended is not counted as held");
  awake.set(true);
  assert.equal(s.calls.length, 3, "and is started again");

  const missing = fakeSpawn();
  const broken = keepAwake({ LANEKIT_KEEPAWAKE_PLATFORM: "darwin" }, missing.fn);
  broken.set(true);
  missing.calls[0].child.emit("error", new Error("ENOENT"));
  broken.set(true);
  assert.equal(missing.calls.length, 1, "a missing caffeinate is not tried on every pass");

  const linux = fakeSpawn();
  keepAwake({ LANEKIT_KEEPAWAKE_PLATFORM: "linux" }, linux.fn).set(true);
  assert.equal(linux.calls.length, 0);
});

test("a profile's keepAwake is true or false, and absent unless set", () => {
  const project = { agent: { tiers: ["fast", "standard", "deep"], models: {}, configured: true }, sets: {} };
  const parse = (json) => parseProfile("config/machines/m.json", json, project);
  assert.equal(parse({ keepAwake: false }).keepAwake, false);
  assert.equal(parse({ keepAwake: true }).keepAwake, true);
  assert.equal(Object.hasOwn(parse({}), "keepAwake"), false);
  assert.throws(() => parse({ keepAwake: "yes" }), /"keepAwake" must be true or false/);
});

test("sleepWatch records a sleep of a minute or more while claims were held, with those claims, and none without", () => {
  const env = setup({ init: false });
  const home = path.join(env.root, "home");
  const clock = { wall: 1_800_000_000_000, mono: 0 };
  const watch = sleepWatch(home, { wall: () => clock.wall, mono: () => clock.mono });
  const step = (awakeMs, sleptMs) => {
    clock.mono += awakeMs;
    clock.wall += awakeMs + sleptMs;
  };
  watch([]);
  step(30_000, 3 * 3600_000);
  watch([]);
  assert.deepEqual(readSleeps(home), [], "nothing was claimed before or after it slept");
  watch(["DEMO-0001"]);
  step(30_000, 50_000);
  watch(["DEMO-0001"]);
  assert.deepEqual(readSleeps(home), [], "under a minute is clock drift, not sleep");
  step(30_000, 5 * 3600_000);
  watch([]);
  assert.deepEqual(readSleeps(home), [{ from: new Date(clock.wall - 5 * 3600_000).toISOString(), to: new Date(clock.wall).toISOString(), claims: ["DEMO-0001"] }]);
});

test("lk worker status says when the host slept during a claim in the last day, and skips an entry without claims", () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  const home = path.join(env.root, "home-a");
  fs.mkdirSync(path.join(home, "host"), { recursive: true });
  const at = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const sleeps = [
    { from: at(40), to: at(30), claims: ["DEMO-0009"] },
    { from: at(8), to: at(3), claims: ["DEMO-0001", "DEMO-0002"] },
    { from: at(2), to: at(1) },
  ];
  fs.writeFileSync(path.join(home, "host", "sleeps.json"), JSON.stringify(sleeps));
  const log = path.join(env.root, "service.log");
  const r = lkIn(env, env.proj, ["worker", "status"], "a", { HOME: path.join(env.root, "user-home"), LANEKIT_SERVICE_RUNNER: SERVICE, LANEKIT_SERVICE_PLATFORM: "darwin", FAKE_SERVICE_LOG: log, FAKE_SERVICE_RULES: JSON.stringify([{ match: "launchctl print", stdout: "state = running\n\tpid = 99\n" }]) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `worker: idle (pid 99), launchd agent\nthe host slept ${sleeps[1].from} to ${sleeps[1].to} (5h) while it held DEMO-0001, DEMO-0002`);
});

test("sleepWatch records a sleep when only the look after it held claims, with the claims of both looks", () => {
  const env = setup({ init: false });
  const home = path.join(env.root, "home");
  const clock = { wall: 1_800_000_000_000, mono: 0 };
  const watch = sleepWatch(home, { wall: () => clock.wall, mono: () => clock.mono });
  watch(["DEMO-0002"]);
  clock.mono += 2 * 3600_000;
  clock.wall += 7 * 3600_000;
  watch(["DEMO-0001", "DEMO-0002"]);
  assert.deepEqual(readSleeps(home).map((s) => s.claims), [["DEMO-0002", "DEMO-0001"]]);
});

// A project with one lane and a fake agent; caffeinate is a script that logs its arguments
// and "released" when it is stopped.
function world(stepOf = () => ({})) {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { runner: { bin: RUNNER, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  makeLane(env, "s", ["--kind", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  const skew = path.join(env.root, "skew");
  fs.writeFileSync(scenario, JSON.stringify({ steps: ["f.txt", "g.txt"].map((file) => ({ commit: [{ file }], outcome: { status: "done", summary: "ok" }, ...stepOf(skew) })) }));
  const log = path.join(env.root, "caffeinate.log");
  const fake = path.join(env.root, "caffeinate.mjs");
  fs.writeFileSync(fake, `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
const pid = Number(process.argv[process.argv.indexOf("-w") + 1]);
process.on("SIGTERM", () => { fs.appendFileSync(${JSON.stringify(log)}, "released\\n"); process.exit(0); });
setInterval(() => { try { process.kill(pid, 0); } catch { fs.appendFileSync(${JSON.stringify(log)}, "parent gone\\n"); process.exit(0); } }, 20);
`);
  fs.chmodSync(fake, 0o755);
  const bin = path.join(env.root, "caffeinate");
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`);
  fs.chmodSync(bin, 0o755);
  // platform null: the test asks for none and gets what the helpers set.
  const run = (platform = "darwin", args = ["--once"]) => {
    const extra = { FAKE_SCENARIO: scenario, LANEKIT_CAFFEINATE: bin, LANEKIT_CLOCK_SKEW: skew };
    if (platform !== null) extra.LANEKIT_KEEPAWAKE_PLATFORM = platform;
    const r = lkIn(env, env.proj, ["run", ...args], "a", extra);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  return { env, run, calls };
}

test("the worker holds caffeinate while it has work and releases it; an idle worker and keepAwake false do not hold it", async () => {
  const w = world();
  assert.equal(w.run(), "tick: idle");
  assert.deepEqual(w.calls(), [], "nothing to do: the host may sleep");

  lkOk(w.env, ["new", "task", "--title", "work", "--lane", "server"]);
  assert.match(w.run(), /^demo:s tick: finished DEMO-0001$/);
  await waitFor(() => w.calls().length === 2, "caffeinate to be released");
  const [held, released] = w.calls();
  assert.match(held, /^-i -s -w \d+$/);
  assert.equal(released, "released");

  lkOk(w.env, ["new", "task", "--title", "more", "--lane", "server"]);
  assert.equal(lk(w.env, ["config", "set", "--machine", "m", "keepAwake", '"yes"']).status, 1, "keepAwake is true or false");
  lkOk(w.env, ["config", "set", "--machine", "m", "keepAwake", "false"]);
  assert.match(w.run(), /^demo:s tick: finished DEMO-0002$/);
  assert.equal(w.calls().length, 2, "the profile turned it off");
});

test("off macOS the worker runs no caffeinate", () => {
  const w = world();
  lkOk(w.env, ["new", "task", "--title", "work", "--lane", "server"]);
  assert.match(w.run("linux"), /^demo:s tick: finished DEMO-0001$/);
  assert.deepEqual(w.calls(), []);
});

test("a worker the tests start without naming a platform runs no caffeinate, also on a Mac", () => {
  const w = world();
  assert.equal(homeEnv(w.env, "a").LANEKIT_KEEPAWAKE_PLATFORM, "none");
  lkOk(w.env, ["new", "task", "--title", "work", "--lane", "server"]);
  assert.match(w.run(null), /^demo:s tick: finished DEMO-0001$/);
  assert.deepEqual(w.calls(), []);
});

test("one lane: the worker holds caffeinate while the lane claims and releases it after; a pause or keepAwake false does not hold it", () => {
  const w = world();
  const lane = (args = []) => w.run("darwin", ["--until-empty", "--lane", "s", ...args]);
  assert.match(lane(), /^stopped: /);
  assert.deepEqual(w.calls(), [], "nothing to do: the host may sleep");

  lkOk(w.env, ["new", "task", "--title", "work", "--lane", "server"]);
  assert.match(lane(), /tick: finished DEMO-0001/);
  const [held, released] = w.calls();
  assert.match(held, /^-i -s -w \d+$/);
  assert.equal(released, "released", "released once the lane has nothing left, before the worker stops");

  lkOk(w.env, ["new", "task", "--title", "later", "--lane", "server"]);
  lkOk(w.env, ["pause", "--reason", "away"]);
  assert.match(lane(), /stopped: away$/);
  assert.equal(w.calls().length, 2, "a paused lane with a task it cannot take does not hold the host awake");
  lkOk(w.env, ["resume"]);

  lkOk(w.env, ["config", "set", "--machine", "m", "keepAwake", "false"]);
  assert.match(lane(), /tick: finished DEMO-0002/);
  assert.equal(w.calls().length, 2, "the profile turned it off");
});

test("one lane: a sleep while the agent of a tick that claims and finishes runs is recorded with its task", () => {
  // The agent moves the wall clock 5 hours ahead of the monotonic one: the host slept.
  const w = world((skew) => ({ shell: `echo ${5 * 3600_000} > '${skew}'` }));
  lkOk(w.env, ["new", "task", "--title", "work", "--lane", "server"]);
  assert.match(w.run("linux", ["--until-empty", "--lane", "s"]), /tick: finished DEMO-0001/);
  const sleeps = readSleeps(path.join(w.env.root, "home-a"));
  assert.deepEqual(sleeps.map((s) => s.claims), [["DEMO-0001"]]);
  assert.ok(Date.parse(sleeps[0].to) - Date.parse(sleeps[0].from) >= 5 * 3600_000 - 60_000);
});
