import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { defaultBranches, expandHome, laneActor, loadMachine, loadProject, useStoreConfig } from "../config.mjs";
import { pausedNow } from "../control.mjs";
import { hostView, notWorked, openPortfolio, pauseOf } from "../portfolio.mjs";
import { UsageError } from "../errors.mjs";
import { Stopped, installSignals, live, sleep } from "../exec.mjs";
import { GitTimeout, gitTry } from "../git.mjs";
import { activityWrites, readActivity, readActivities } from "../activity.mjs";
import { hostBeats, hostSilentWrites, silentHosts, syncPortfolioAsync, writeLocalHeartbeat } from "../hosts.mjs";
import { appendLog, runFiles } from "../journal.mjs";
import { claimedTasks, laneBusy, machineClaims, ownCheckout, requireKey, workerLane } from "../lanes.mjs";
import { readProfile, useProfile } from "../profile.mjs";
import { bundleNow, storeLockName } from "../bundle.mjs";
import { tryLock } from "../lock.mjs";
import { bundleLane, bundleTick, laneKind, reopenStacked, runnerIn, stackedLost, tick, workerTasks, workingPhase } from "../runner.mjs";
import { checkPlans, checkProjects, lacksOf, makeScope, plansOf } from "../run-scope.mjs";
import { createStore } from "../store.mjs";

export const meta = {
  usage: "lk run [--once] [--until-empty] [--lane <name>] [--project <name>]... [--plan <id>]... [--tasks <n>] [--for <duration>] [--until <time>]",
  summary: "The worker of this machine: for every project registered here it fills the free lanes by priority and takes each task through implement, review, gate and publish for review; --lane or a lane's folder narrows it to one lane, --project and --plan to some projects or plans, --tasks, --for and --until bound the run",
  mode: "none",
  options: {
    once: { type: "boolean" },
    lane: { type: "string" },
    "until-empty": { type: "boolean" },
    project: { type: "string", multiple: true },
    plan: { type: "string", multiple: true },
    tasks: { type: "string" },
    for: { type: "string" },
    until: { type: "string" },
  },
};

// A tick that ends like this did no work: the lane rests until the next poll.
const RESTS = ["idle", "busy", "offline", "resources", "locked", "error", "yielded", "paused"];

function pickLane(ctx) {
  const name = ctx.values.lane;
  const found = name
    ? ctx.machine.lanes.find((l) => l.project === ctx.project.project && l.name === name)
    : ctx.lane;
  if (!found) throw new UsageError(`no lane ${name} for ${ctx.project.project}`);
  if (!workerLane(found)) throw new UsageError(`lane ${found.name} is the project's own checkout; the worker does not work in it`);
  return { ...found, path: expandHome(found.path) };
}

function line(r, where = null) {
  const parts = [`${where ? `${where} ` : ""}tick: ${r.status}`];
  if (r.id) parts.push(r.id);
  if (r.note) parts.push(`(${r.note})`);
  return parts.join(" ");
}

function delay(machine, r) {
  const { idleSleepSec, limitSleepSec } = machine.runner;
  if (r.status === "paused") {
    const left = r.until ? (Date.parse(r.until) - Date.now()) / 1000 : limitSleepSec;
    return Math.max(1, Math.min(limitSleepSec, left));
  }
  return RESTS.includes(r.status) ? idleSleepSec : 0;
}

// Holds macOS out of idle and system sleep while the worker has claims or work: caffeinate
// asserts until it is killed, and with -w no longer than this process lives.
export function keepAwake(env = process.env, spawnFn = spawn) {
  const darwin = (env.LANEKIT_KEEPAWAKE_PLATFORM ?? process.platform) === "darwin";
  let child = null;
  let broken = false;
  return {
    set(want) {
      if (want && darwin && !broken && child === null) {
        const c = spawnFn(env.LANEKIT_CAFFEINATE ?? "caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" });
        c.on("error", () => {
          broken = true;
          if (child === c) child = null;
        });
        c.on("exit", () => {
          if (child === c) child = null;
        });
        c.unref();
        child = c;
      } else if (!want && child !== null) {
        child.kill();
        child = null;
      }
    },
    get held() {
      return child !== null;
    },
  };
}

const SLEPT_MS = 60_000;
const KEEP_SLEEPS = 20;
export const sleepsFile = (home) => path.join(home, "host", "sleeps.json");

export function readSleeps(home) {
  try {
    const list = JSON.parse(fs.readFileSync(sleepsFile(home), "utf8"));
    return Array.isArray(list) ? list.filter((s) => typeof s?.from === "string" && typeof s?.to === "string" && Array.isArray(s.claims)) : [];
  } catch {
    return [];
  }
}

// The monotonic clock stops while the host sleeps (macOS and Linux) and the wall clock does
// not, so a wall clock that moved a minute further than the monotonic one is a sleep. One that
// happened while this machine held claims, at the look before it or the one after, is recorded,
// with the claims of both, for lk worker status.
export function sleepWatch(home, clock = { wall: () => Date.now(), mono: () => performance.now() }) {
  let last = null;
  return (claims) => {
    const now = { wall: clock.wall(), mono: clock.mono() };
    const slept = last ? now.wall - last.wall - (now.mono - last.mono) : 0;
    const held = last ? [...new Set([...last.claims, ...claims])] : [];
    if (slept >= SLEPT_MS && held.length) {
      const file = sleepsFile(home);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const entry = { from: new Date(now.wall - slept).toISOString(), to: new Date(now.wall).toISOString(), claims: held };
      fs.writeFileSync(file, `${JSON.stringify([...readSleeps(home), entry].slice(-KEEP_SLEEPS), null, 2)}\n`);
    }
    last = { ...now, claims };
  };
}

// Tests set LANEKIT_CLOCK_SKEW to a file holding milliseconds the wall clock is ahead, so a fake
// agent can make the host seem to have slept while it ran, and a test can let time pass for the
// watch on the other hosts' heartbeats.
function testClock(env = process.env) {
  const file = env.LANEKIT_CLOCK_SKEW;
  if (!file) return undefined;
  const skew = () => {
    try {
      return Number(fs.readFileSync(file, "utf8")) || 0;
    } catch {
      return 0;
    }
  };
  return { wall: () => Date.now() + skew(), mono: () => performance.now() };
}

// The local heartbeat file (SPEC 8.10), written at every pass of the loop and every
// runner.heartbeatSec in between. A failed write is logged, never fatal.
function heartbeat(ctx, running) {
  const beat = () => {
    try {
      writeLocalHeartbeat(ctx.home, { running: running() });
    } catch (e) {
      console.error(`lk run: heartbeat write failed: ${e.message.split("\n")[0]}`);
    }
  };
  const timer = setInterval(beat, ctx.machine.runner.heartbeatSec * 1000);
  timer.unref();
  return { beat, stop: () => clearInterval(timer) };
}

const stopped = () => ({ text: live.parking ? "stopped; the running tasks are parked" : "stopped; the journal is kept", json: { status: "stopped-by-signal" } });
const ended = (scope) => ({ text: `stopped: ${scope.why()}`, json: { status: "limit", why: scope.why() } });

async function oneLane(ctx) {
  const { scope } = ctx;
  const lane = pickLane(ctx);
  checkProjects(scope, [ctx.project.project]);
  if (scope.plans) {
    ctx.store.sync();
    checkPlans(scope, plansOf(ctx.store.load({ strict: false })));
  }
  const rctx = { ...ctx, lane, actor: laneActor(ctx.machine, lane) };
  const { awake, watch } = ctx;
  const enabled = readProfile(ctx.store.dir, ctx.machine.machine, ctx.project)?.keepAwake !== false;
  // Work this lane may take now: not while the machine or project is paused or a dev lane is
  // busy, which the tick would only rest on, so the host is not held awake once per poll.
  const ready = (state) => {
    const view = hostView(ctx.machine, ctx.home);
    if (pausedNow(pauseOf(ctx.machine, ctx.home, ctx.store.dir, view)) || notWorked(view, ctx.machine, ctx.project.project)) return false;
    if (laneKind(lane) === "dev" && laneBusy({ ...rctx, state }, lane)) return false;
    return workerTasks(rctx, state, laneKind(lane)).length > 0;
  };
  // The machine's claims, as the multi-lane worker sees them (8.13), so a sleep while another
  // lane holds a task counts too.
  const held = (state) => machineClaims(state, ctx.machine).map((r) => r.stem);
  const look = () => {
    const state = ctx.store.load({ strict: false });
    const claims = claimedTasks(state, (by) => by === rctx.actor).map((r) => r.stem);
    watch(held(state));
    awake.set(enabled && (claims.length > 0 || fs.existsSync(runFiles(ctx.home, ctx.project.project, lane.name).journal) || ready(state)));
  };
  // A look right after the tick, with the task it worked: a tick that claims and lands holds
  // no claim at the looks around it, and the host may have slept while its agent ran.
  const after = (r) => watch([...new Set([...held(ctx.store.load({ strict: false })), ...(r.id ? [r.id] : [])])]);
  if (ctx.values.once) {
    try {
      look();
      const r = await tick(rctx);
      after(r);
      return { text: line(r), json: r };
    } catch (e) {
      if (e instanceof Stopped) return stopped();
      throw e;
    }
  }
  const hb = heartbeat(ctx, () => [`${ctx.project.project}:${lane.name}`]);
  try {
    return await laneLoop(ctx, { scope, rctx, look, after, beat: hb.beat });
  } finally {
    hb.stop();
  }
}

async function laneLoop(ctx, { scope, rctx, look, after, beat }) {
  const { awake } = ctx;
  while (!live.stopping && !scope.ending()) {
    beat();
    let r;
    try {
      look();
      r = await tick(rctx);
      after(r);
    } catch (e) {
      if (e instanceof Stopped) break;
      r = { status: "error", note: e.message.split("\n")[0] };
    }
    if (r.status !== "idle") console.log(line(r));
    if (r.status === "finished") scope.taken += 1;
    if (RESTS.includes(r.status) && !claimedTasks(ctx.store.load({ strict: false }), (by) => by === rctx.actor).length) awake.set(false);
    if (ctx.values["until-empty"] && RESTS.includes(r.status)) return { text: `stopped: ${r.note ?? "nothing is left"}`, json: { status: "empty", last: r } };
    await sleep(scope.wait(delay(ctx.machine, r)));
  }
  return live.stopping ? stopped() : ended(scope);
}

// The projects the worker serves, first first: the ones the machine file registers, by
// priority and name; when it does not register the project lk runs in, that project alone.
function projectsOf(ctx, view) {
  const entries = ctx.machine.projects.map((e) => ({ ...e, priority: view?.projects[e.name]?.priority ?? e.priority })).sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  const all = entries.some((e) => e.name === ctx.project.project)
    ? entries.map((e) => (e.name === ctx.project.project ? { ...e, here: true } : e))
    : [{ name: ctx.project.project, here: true }];
  checkProjects(ctx.scope, all.map((e) => e.name));
  return ctx.scope.projects ? all.filter((e) => ctx.scope.projects.includes(e.name)) : all;
}

const NOTIFY_MS = 60_000;
// The stop of every notify command that still runs.
const notifying = new Set();

// The profile's notify command, once per raised item: `sh -c <command>` with the item's title
// as $1 and in LANEKIT_NOTIFY_TITLE. The worker does not wait on it. It runs in a process group
// of its own, which is killed when it still runs after a minute, so the children of a compound
// command end with it. A command that cannot start, exits nonzero or is killed gets one line
// on stderr. The process does not exit before the command ended, so a run that ends, as with
// --once, still stops it at the minute and prints that line.
export function notify(command, item, { spawnFn = spawn, limitMs = NOTIFY_MS, log = console.error } = {}) {
  const failed = (why) => log(`lk run: notify for ${item.id} failed: ${why}`);
  let child;
  try {
    child = spawnFn("sh", ["-c", command, "lk-notify", item.title], {
      stdio: "ignore",
      detached: true,
      env: { ...process.env, LANEKIT_NOTIFY_TITLE: item.title, LANEKIT_NOTIFY_ID: item.id, LANEKIT_NOTIFY_HOST: item.host },
    });
  } catch (e) {
    failed(e.message.split("\n")[0]);
    return;
  }
  let killed = null;
  let over = false;
  const stop = (why) => {
    killed = why;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  const timer = setTimeout(() => stop(`stopped after ${limitMs / 1000} s`), limitMs);
  const end = (why) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    notifying.delete(stop);
    if (why) failed(why);
  };
  notifying.add(stop);
  child.on("error", (e) => end(e.message.split("\n")[0]));
  child.on("exit", (code, signal) => end(killed ?? (code === 0 ? null : code === null ? `signal ${signal}` : `exit ${code}`)));
}

const headOf = (cwd, rev = "HEAD") => {
  const r = gitTry(["rev-parse", "--verify", "--quiet", rev], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
};

// store.write leaves its commit in the checkout when the push fails and the remote cannot be
// fetched either. An item raised from a view that may be old by the time the remote is back is
// not kept for a later sync to push: the commit is taken back, but only when it is the one
// commit made since `before` (the HEAD before the write) and holds exactly `files`, the files
// of that write. A commit that also took other changes of the checkout with it, or any other
// history, stays, with one line. Returns that line, or null.
export function takeBack(cwd, before, files) {
  const head = headOf(cwd);
  if (before === null || head === null || head === before) return null;
  // After a rejected push store.write starts again from the remote's branch: HEAD is then a
  // commit of the remote, not one of this write.
  const onRemote = gitTry(["for-each-ref", "--contains", "HEAD", "refs/remotes"], { cwd });
  if (onRemote.code === 0 && onRemote.stdout.trim() !== "") return null;
  const left = `the commit ${head.slice(0, 7)} stays in the store checkout unpushed`;
  if (headOf(cwd, "HEAD~1") !== before) return `${left}: it is not the only one since the write began`;
  const changed = gitTry(["diff", "--name-only", "-z", "HEAD~1", "HEAD"], { cwd });
  const names = changed.code === 0 ? changed.stdout.split("\0").filter(Boolean).sort() : null;
  if (names === null || names.join("\0") !== [...files].sort().join("\0")) return `${left}: it holds other changes of the checkout`;
  return gitTry(["reset", "--quiet", "--keep", "HEAD~1"], { cwd }).code === 0 ? null : `${left}: git reset failed`;
}

// Another host whose heartbeat went quiet while it holds claims gets one owner inbox item in
// the store, dropped when it returns (SPEC 8.10). The pass does not sync a store while one of
// its ticks runs, so the checkout may be older than the remote and a host that beats may read
// silent in it: when the checkout says an item is to be raised or dropped, the store is synced
// first and judged again, and when that sync fails nothing is raised. The write is a fresh
// store object's, so it never takes the staged writes of a tick.
async function watchHosts(c, guarded, now) {
  const self = c.machine.machine;
  const opts = { owner: c.machine.user, observer: self };
  const plan = (state) => {
    const beats = hostBeats(state, readActivities(c.store.dir));
    return hostSilentWrites(state, silentHosts(state, [], self, now, beats), { ...opts, beats });
  };
  if (!Object.keys(plan(c.store.load({ strict: false })).writes).length) return;
  try {
    // Without waiting, as a tick syncs: a child process beside a tick's store write could fail either.
    await guarded(storeKey(c.project.project), async () => c.store.sync());
  } catch (e) {
    console.error(`lk run: ${c.project.project}: host check skipped, the store did not sync: ${e.message.split("\n")[0]}`);
    return;
  }
  let raised = [];
  let files = [];
  const before = headOf(c.store.dir);
  try {
    createStore(c.project, c.home).write((state) => {
      const p = plan(state);
      raised = p.raised;
      files = Object.keys(p.writes);
      const what = [...p.raised.map((r) => `${r.id} ${r.host} silent`), ...p.dropped.map((id) => `${id} host returned`)].join(", ");
      return { writes: p.writes, message: `host-silent(${self}): ${what}`, result: null };
    });
  } catch (e) {
    const left = takeBack(c.store.dir, before, files);
    if (left) console.error(`lk run: ${c.project.project}: ${left}`);
    throw e;
  }
  for (const item of raised) {
    console.log(`${c.project.project}: ${item.id} ${item.title}`);
    if (c.machine.profile?.notify) notify(c.machine.profile.notify, item);
  }
}

// Whether a pass starts a tick in the lane without looking for a task: the lane has a journal,
// or it is a server lane that holds a claim.
const resumesTick = (home, project, lane, held) => fs.existsSync(runFiles(home, project.project, lane.name).journal) || (held && laneKind(lane) === "server");

// While this machine holds claims in the project, the pass keeps the heartbeat record (SPEC 8.10)
// of each of its worker lanes no runner works in: a lane holding a claim, and while a task is
// claimed by this machine outside these lanes (by the bare machine name, the project's own
// checkout, a lane no longer registered) every lane with a record. Only a tick writes the
// record otherwise, so a paused worker, or one whose machine holds only claims made by hand,
// would look silent to every other host. It runs after the pass started its ticks, and a lane
// whose run lock is held, by a tick of this worker or of another `lk run` on this machine, is
// left to that runner. A record is kept as it is and rewritten only when its heartbeat is due,
// `since` unchanged, when it is a rest phase a tick wrote, such as `waiting for resources:
// <short>`, or when a later pass resumes the lane (`resumes`: the pass looks at the project's
// lanes, and the lane has a journal or is a server lane holding a claim), since the tick to
// come would write the same phase again and each write is a store commit and a push. Only a
// working phase in a lane nothing resumes, as a killed tick left it, and a lane without a
// record get the phase true for a lane without a tick: `paused: <reason>` while the machine or
// the project is paused here, else `idle`, with a new `since`. A lane that bundles holds no
// claim, so a record that names a phase of a bundle is looked at whatever the claims are: it
// is left alone while the bundle runs (its record under runs/ is of a live process, SPEC 7.3)
// and replaced when the bundle is gone, as one whose worker was killed during a gate. All of
// a pass's writes go in one store commit.
function keepHeartbeats(c, view, worked) {
  const { machine, project, store, home } = c;
  const state = store.load({ strict: false });
  const pause = [pauseOf(machine, home, store.dir, view), view?.projects[project.project]?.paused].find((p) => p && pausedNow(p));
  const phase = pause ? (pause.reason ? `paused: ${pause.reason}` : "paused") : "idle";
  const lanes = machine.lanes.filter((l) => l.project === project.project && workerLane(l));
  const actors = new Set(lanes.map((l) => laneActor(machine, l)));
  const loose = claimedTasks(state, (by) => by === machine.machine || (by.startsWith(`${machine.machine}:`) && !actors.has(by))).length > 0;
  const writes = {};
  let ended = 0;
  for (const lane of lanes) {
    const actor = laneActor(machine, lane);
    const old = readActivity(store.dir, machine.machine, lane.name);
    const held = claimedTasks(state, (by) => by === actor).length > 0;
    const bundled = Boolean(old) && old.activity.startsWith("bundle ");
    if (bundled && bundleNow(home, project.project, lane.name) !== null) continue;
    const kept = held || (loose && Boolean(old));
    if (!kept && !bundled) continue;
    const resumes = worked && fs.existsSync(expandHome(lane.path)) && resumesTick(home, project, lane, held);
    const text = old && !bundled && (resumes || !workingPhase(old.activity)) ? old.activity : phase;
    const write = activityWrites(store.dir, actor, text, { heartbeatSec: machine.runner.heartbeatSec, force: false });
    if (!Object.keys(write).length || runnerIn(home, project, lane)) continue;
    Object.assign(writes, write);
    if (!kept) ended += 1;
  }
  const count = Object.keys(writes).length;
  if (!count) return;
  const what = [count > ended ? `${count - ended} lane(s) holding claims` : null, ended ? `${ended} lane(s) whose bundle is gone` : null].filter(Boolean).join(", ");
  const message = `heartbeat(${machine.machine}): ${what}`;
  createStore(project, home).write(() => ({ writes, message, result: null }));
}

// A task the worker stacked stays in review when its base is sent back, and holds that base
// by its paths: no lane has work then, so no tick starts that would reopen it (SPEC 8.5). The
// pass does it, from a worker lane without a tick, into that lane's log. The write is made
// under the store lock, which a bundle of the project holds for its own: a held lock puts it
// off to the next pass.
function reopenLost(pctx, lanes, running) {
  const { project, home, machine } = pctx;
  if (!(project.bundle?.maxStack > 0) || !stackedLost(pctx.store.load({ strict: false })).length) return;
  const lane = lanes.find((l) => !ownCheckout(l) && !running.has(`${project.project}:${l.name}`) && fs.existsSync(l.path));
  if (!lane) return;
  const actor = laneActor(machine, lane);
  const lock = tryLock(home, storeLockName(project.project), { actor, command: "lk run: stacked tasks", since: new Date().toISOString() });
  if (!lock.release) return;
  try {
    const files = runFiles(home, project.project, lane.name);
    fs.mkdirSync(files.dir, { recursive: true });
    reopenStacked({ ...pctx, store: createStore(project, home), lane, actor }, lane.path, (message) => appendLog(files.log, `${new Date().toISOString()} ${message}`));
  } finally {
    lock.release();
  }
}

// What a pass does beside its ticks: a failure is one line, and the pass goes on.
async function beside(c, what, fn) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof Stopped) throw e;
    console.error(`lk run: ${c.project.project}: ${what} failed: ${e.message.split("\n")[0]}`);
  }
}

// A project whose store sync failed this pass; the worker notes it and waits for the next.
class Offline extends Error {}

// A sync whose remote ran out of time is not waited on again: while that remote is down, each
// pass tries it in the background and goes on without it, so a remote that never answers
// costs the loop one time limit, not one per pass. Keys are storeKey(name) and PORTFOLIO_KEY:
// a project's name may be any string, "portfolio" included, so a store's key carries a prefix
// the portfolio's key cannot match and the two never share a down state.
const PORTFOLIO_KEY = "portfolio";
const storeKey = (name) => `store:${name}`;

function syncGuard() {
  const down = new Map();
  const guarded = async (key, fn) => {
    const d = down.get(key);
    if (d) {
      d.retry ??= fn()
        .then(
          () => down.delete(key),
          (e) => (e instanceof GitTimeout ? (d.error = e) : down.delete(key)),
        )
        .finally(() => (d.retry = null));
      throw d.error;
    }
    try {
      return await fn();
    } catch (e) {
      if (e instanceof GitTimeout) down.set(key, { error: e, retry: null });
      throw e;
    }
  };
  guarded.isDown = (key) => down.has(key);
  return guarded;
}

// A store with a running tick is not synced by the pass: that tick's store writes commit,
// push and fetch in the same checkout without waiting, and a fetch or push of the pass beside
// them could fail one side on a locked ref or turn a push that arrived into a failed write.
// The pass uses the checkout as the tick leaves it; the pass after the last tick ends syncs
// it. A remote that is down is still tried in the background, since the tick's writes to it
// fail at once without touching the network until a try gets an answer (4.1).
async function synced(guarded, name, store, busy = false) {
  const key = storeKey(name);
  if (busy && !guarded.isDown(key)) return;
  try {
    await guarded(key, () => store.syncAsync());
  } catch (e) {
    if (e instanceof Stopped) throw e;
    throw new Offline(e.message.split("\n")[0]);
  }
}

// The context of one project, its store synced. Another project gets its own machine
// object, because a profile changes it, and the profile's environment apart.
async function contextOf(ctx, entry, guarded, busy) {
  if (entry.here) {
    await synced(guarded, entry.name, ctx.store, busy);
    useStoreConfig(ctx.project, ctx.store.dir);
    useProfile(ctx.machine, ctx.project, ctx.store.dir);
    return ctx;
  }
  const dir = expandHome(entry.path);
  const project = loadProject(dir, dir);
  const store = createStore(project, ctx.home);
  await synced(guarded, entry.name, store, busy);
  useStoreConfig(project, store.dir);
  const machine = loadMachine();
  const env = {};
  useProfile(machine, project, store.dir, env);
  defaultBranches(project, [project.root, ...machine.lanes.filter((l) => l.project === project.project).map((l) => expandHome(l.path))]);
  return { ...ctx, project, store, machine, env, lane: null, actor: machine.actor };
}

// One look at every project: start a tick in each lane that has work to continue, then in
// free lanes while the project has a task the worker may take and the machine has a slot.
// The syncs of the portfolio and of every store without a running tick come first, side by
// side as child processes the event loop does not wait on; from there on a pass does not
// wait, and a started tick runs to its claim before this returns, so the next lane sees it.
// The first free dev lane that would take a task bundles instead when a bundle is due, so
// a machine whose lanes never all rest still bundles (SPEC 7.3).
async function pass(ctx, running, rested, start, guarded) {
  const { scope } = ctx;
  const seen = { projects: 0, paused: 0, pollSec: null, notes: [], offline: [], claims: [], keepAwake: true };
  let active = null;
  const contexts = [];
  const unserved = [];
  const spec = ctx.machine.portfolio;
  if (spec) {
    try {
      await guarded(PORTFOLIO_KEY, () => syncPortfolioAsync(spec, openPortfolio(spec, ctx.home).dir));
    } catch (e) {
      // offline: the checkout as it is
      if (e instanceof Stopped) throw e;
    }
  }
  const view = hostView(ctx.machine, ctx.home);
  const tried = await Promise.all(
    projectsOf(ctx, view).map((entry) =>
      contextOf(ctx, entry, guarded, [...running.keys()].some((k) => k.startsWith(`${entry.name}:`))).then(
        (pctx) => ({ entry, pctx }),
        (error) => ({ entry, error }),
      ),
    ),
  );
  for (const { entry, pctx, error } of tried) {
    if (error instanceof Stopped) throw error;
    if (error) {
      const note = `${entry.name}: ${error.message.split("\n")[0]}`;
      seen.notes.push(note);
      if (error instanceof Offline) seen.offline.push(note);
      continue;
    }
    const lacks = lacksOf(pctx.project);
    if (!lacks) contexts.push(pctx);
    else if (scope.plans && !scope.checked) unserved.push({ name: entry.name, lacks, plans: plansOf(pctx.store.load({ strict: false })) });
  }
  if (scope.plans && !scope.checked) {
    checkPlans(scope, [...new Set(contexts.flatMap((c) => plansOf(c.store.load({ strict: false }))))], unserved);
    scope.checked = true;
  }
  for (const c of contexts) {
    seen.claims.push(...machineClaims(c.store.load({ strict: false }), c.machine).map((r) => r.stem));
    if (c.machine.profile?.keepAwake === false) seen.keepAwake = false;
  }
  // The projects whose lanes this pass looks at: not paused, assigned to this machine, the run open.
  const worked = new Set();
  const claims = () => contexts.reduce((n, c) => n + machineClaims(c.store.load({ strict: false }), c.machine).length, 0);
  for (const pctx of contexts) {
    const { project, store, machine, home } = pctx;
    seen.projects += 1;
    seen.pollSec = Math.min(seen.pollSec ?? Infinity, project.run.pollSec);
    if (pausedNow(pauseOf(machine, home, store.dir, view))) {
      seen.paused += 1;
      continue;
    }
    const unassigned = notWorked(view, machine, project.project);
    if (unassigned) {
      seen.notes.push(`${project.project}: ${unassigned}`);
      continue;
    }
    const cap = view?.projects[project.project].lanes ?? Infinity;
    if (scope.closed()) continue;
    worked.add(project.project);
    const lanes = machine.lanes.filter((l) => l.project === project.project && workerLane(l)).map((l) => ({ ...l, path: expandHome(l.path) }));
    // Before the lanes are looked at, so that this pass can take a base that was held. Without
    // a wait, as the rest of the pass; a failure is one line.
    try {
      reopenLost(pctx, lanes, running);
    } catch (e) {
      console.error(`lk run: ${project.project}: stacked tasks failed: ${e.message.split("\n")[0]}`);
    }
    let looked = false;
    // Started after this pass's claims, so its store sync does not meet theirs.
    let due = null;
    for (const lane of lanes) {
      const key = `${project.project}:${lane.name}`;
      if (running.has(key) || rested.has(key) || !fs.existsSync(lane.path)) continue;
      const actor = laneActor(machine, lane);
      const lctx = { ...pctx, lane, actor, slots: "worker" };
      const state = store.load({ strict: false });
      const held = claimedTasks(state, (by) => by === actor).length > 0;
      const resumes = resumesTick(home, project, lane, held);
      if (!resumes) {
        if (held || workerTasks(lctx, state, laneKind(lane)).length === 0) continue;
        if (scope.full()) continue;
        if (laneKind(lane) === "dev" && laneBusy({ ...lctx, state }, lane)) continue;
        if (laneKind(lane) === "dev" && !ownCheckout(lane) && !scope.plans && !looked) {
          looked = true;
          if (bundleLane(pctx, state, [lane], false)) {
            due = { key, lctx: { ...pctx, lane, actor } };
            continue;
          }
        }
        if (machineClaims(state, machine).length >= cap) continue;
        active ??= claims();
        if (machine.maxActiveLanes !== null && active >= machine.maxActiveLanes) {
          seen.notes.push(`${project.project}: ${active} task(s) claimed on this machine, the profile allows ${machine.maxActiveLanes}`);
          break;
        }
        active += 1;
      }
      start(key, lctx, !resumes);
    }
    if (due) {
      start(due.key, due.lctx, false, bundleTick);
      continue;
    }
    if (scope.plans) continue;
    const state = store.load({ strict: false });
    const free = lanes.filter((l) => laneKind(l) === "dev" && !ownCheckout(l) && !running.has(`${project.project}:${l.name}`) && !rested.has(`${project.project}:${l.name}`) && fs.existsSync(l.path));
    const quiet = ![...running.keys()].some((k) => k.startsWith(`${project.project}:`));
    if (looked && !quiet) continue;
    const at = bundleLane(pctx, state, free.filter((l) => !laneBusy({ ...pctx, state }, l)), quiet);
    if (at) start(`${project.project}:${at.name}`, { ...pctx, lane: at, actor: laneActor(machine, at) }, false, bundleTick);
  }
  // After the lanes, so a lane this pass started or resumed has its tick and is left to it.
  const now = new Date(ctx.clock?.wall() ?? Date.now());
  for (const c of contexts) {
    await beside(c, "heartbeat", () => keepHeartbeats(c, view, worked.has(c.project.project)));
    await beside(c, "host check", () => watchHosts(c, guarded, now));
  }
  return seen;
}

async function everyProject(ctx) {
  const once = ctx.values.once === true;
  const untilEmpty = ctx.values["until-empty"] === true;
  const running = new Map();
  const rested = new Set();
  const results = [];
  const { scope } = ctx;
  const fresh = new Set();
  const guarded = syncGuard();
  // A tick is settled the moment it ends, also while a pass waits on a sync, and wakes the loop.
  let settled = 0;
  let wake = null;
  const settle = (key, r) => {
    running.delete(key);
    if (fresh.delete(key) && !r.id) scope.taken -= 1;
    results.push({ lane: key, ...r });
    if (RESTS.includes(r.status)) rested.add(key);
    if (r.status !== "stopped-by-signal" && !once) console.log(line(r, key));
    settled += 1;
    wake?.(false);
  };
  const start = (key, lctx, take, work = tick) => {
    if (take) {
      scope.taken += 1;
      fresh.add(key);
    }
    running.set(
      key,
      work(lctx).then(
        (r) => settle(key, r),
        (e) => settle(key, e instanceof Stopped ? { status: "stopped-by-signal" } : { status: "error", note: e.message.split("\n")[0] }),
      ),
    );
  };
  const hb = heartbeat(ctx, () => [...running.keys()]);
  let why = null;
  let status = "empty";
  try {
    while (!live.stopping && !live.finishing) {
      hb.beat();
      let seen;
      try {
        seen = await pass(ctx, running, rested, start, guarded);
      } catch (e) {
        if (e instanceof Stopped) break;
        throw e;
      }
      hb.beat();
      // A pass in which every store failed to sync waits for the next one, unless it is the only one.
      if (seen.projects === 0 && (once || !seen.offline.length)) {
        throw new UsageError(`lk run needs a project with a "run" block and a land branch${seen.notes.length ? `: ${seen.notes.join("; ")}` : ""}`);
      }
      for (const note of seen.offline) console.error(`lk run: ${note}`);
      ctx.watch(seen.claims);
      ctx.awake.set(seen.keepAwake && (running.size > 0 || seen.claims.length > 0));
      if (once) break;
      const pollSec = seen.pollSec ?? ctx.project.run?.pollSec ?? 120;
      if (running.size === 0) {
        if (scope.ending()) {
          why = scope.why();
          status = "limit";
          break;
        }
        if (untilEmpty) {
          const held = results.filter((r) => rested.has(r.lane) && r.note).map((r) => `${r.lane}: ${r.note}`);
          why = seen.projects > 0 && seen.paused === seen.projects ? "paused" : [...seen.notes, ...new Set(held)].join("; ") || "nothing is left";
          break;
        }
        rested.clear();
        settled = 0;
        await sleep(scope.wait(pollSec));
        continue;
      }
      if (settled === 0) {
        const polled = await new Promise((resolve) => {
          const timer = setTimeout(() => wake(true), scope.wait(pollSec) * 1000);
          wake = (byPoll) => {
            clearTimeout(timer);
            wake = null;
            live.wake = null;
            resolve(byPoll);
          };
          live.wake = () => wake(true);
        });
        if (polled) rested.clear();
      }
      settled = 0;
    }
    await Promise.all(running.values());
  } finally {
    hb.stop();
  }
  if (once) return { text: results.map((r) => line(r, r.lane)).join("\n") || "tick: idle", json: { status: "once", ticks: results } };
  if (why !== null) return { text: `stopped: ${why}`, json: { status, why, ticks: results } };
  if (live.stopping) return stopped();
  return { text: `stopped: ${scope.why()}`, json: { status: "limit", why: scope.why(), ticks: results } };
}

export async function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${meta.usage}`);
  ctx.scope = makeScope(ctx.values);
  ctx.awake = keepAwake();
  ctx.clock = testClock();
  ctx.watch = sleepWatch(ctx.home, ctx.clock);
  const off = installSignals();
  try {
    if (ctx.values.lane || (ctx.lane && workerLane(ctx.lane))) {
      requireKey(ctx.project.run, "run");
      requireKey(ctx.project.landBranch, "landBranch");
      return await oneLane(ctx);
    }
    return await everyProject(ctx);
  } finally {
    ctx.awake.set(false);
    off();
    // A worker that ends waits for a notify command that still runs; one a signal stops or ends stops it.
    if (live.stopping || live.finishing) for (const stop of [...notifying]) stop("stopped with the worker");
  }
}
