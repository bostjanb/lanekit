import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Refused, UsageError } from "../errors.mjs";
import { endTree } from "../exec.mjs";
import { git, gitTry, removeStaleLock } from "../git.mjs";
import { bundle, bundleNow, movedLine, nowFile, serialClash, storeLockName, survey } from "../bundle.mjs";
import { getRecord } from "../items.mjs";
import { appendLog, runFiles } from "../journal.mjs";
import { claimedTasks, ownCheckout, refuseIfDirty, requireKey, requireLane } from "../lanes.mjs";
import { freeLocks, landLockName, locksOf } from "../lock.mjs";
import { requireFullSet } from "../profile.mjs";
import { laneKind } from "../runner.mjs";
import { refuseUnintegrated } from "./start.mjs";

export const meta = {
  usage: "lk bundle [--plan <key>] [--dry-run] [--stop]",
  summary: "Inside a free dev lane: merge every ready task in review into the work branch as one gated bundle commit; --stop ends the bundle that runs in the lane",
  mode: "read",
  options: { plan: { type: "string" }, "dry-run": { type: "boolean" }, stop: { type: "boolean" } },
};

const rows = (label, list) => list.map((x) => `${label} ${x.id}: ${x.why}`);

// Names the process that watches over a bundle, in the environment of the one that runs it.
const WATCH_ENV = "LANEKIT_BUNDLE_WATCH";
const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const LOOK_MS = 200;
const END_MS = 3000;
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${meta.usage}`);
  const lane = requireLane(ctx, "lk bundle");
  if (ctx.values.stop) {
    if (ctx.values.plan !== undefined || ctx.values["dry-run"]) throw new UsageError("--stop ends a running bundle; it takes no other option");
    return stopBundle(ctx, lane);
  }
  const work = requireKey(ctx.project.landBranch, "landBranch");
  const plan = ctx.values.plan ?? null;
  if (plan !== null) getRecord(ctx.state, plan, "plan");
  const cwd = lane.path;
  if (ctx.values["dry-run"]) {
    git(["fetch", "--quiet", "--prune", "origin"], { cwd });
    const { start, tips, ready, waiting } = survey(ctx, cwd, plan);
    const clash = (r) => serialClash(cwd, ctx.project.serialPaths ?? [], start, tips.get(r.stem));
    const back = ready.filter(clash).map((r) => ({ id: r.stem, why: `changes ${clash(r)}, which changed in ${work} since the branch was cut` }));
    const ids = ready.map((r) => r.stem).filter((id) => !back.some((b) => b.id === id));
    const text = [ids.length ? `would bundle into ${work}, in this order: ${ids.join(", ")}` : "nothing to bundle", ...rows("would send back", back), ...rows("waits", waiting)].join("\n");
    return { text, json: { work, ready: ids, sentBack: back, left: waiting } };
  }
  // Compared with the parent, as the environment also reaches an lk bundle of a gate command.
  const watched = process.env[WATCH_ENV] === String(process.ppid) && process.send !== undefined;
  delete process.env[WATCH_ENV];
  if (!watched) return watch(ctx, lane, work);
  let said;
  try {
    said = { result: bundleHere(ctx, lane, work, plan) };
  } catch (e) {
    said = { error: e.message, code: e.code };
  }
  await new Promise((resolve) => process.send(said, resolve));
  return { text: null, json: null, exit: said.error === undefined ? 0 : 1 };
}

// A bundle waits for its gate, for hours, in calls that let no signal handler run. So lk
// bundle runs it in a process of its own, the leader of a process group, and watches: a
// signal ends that process with everything it started, and what it leaves is put right. A
// bundle that is past its gate (it pushes, or writes the store) ends that first, unless a
// second signal comes.
async function watch(ctx, lane, work) {
  const { project } = ctx.values;
  const args = ["bundle", ...(ctx.values.plan === undefined ? [] : [`--plan=${ctx.values.plan}`]), ...(project === undefined ? [] : [`--project=${project}`]), ...(ctx.values.offline ? ["--offline"] : [])];
  let signal = null;
  let forced = false;
  let stop;
  const asked = new Promise((resolve) => (stop = resolve));
  const onSignal = (name) => {
    forced = signal !== null;
    signal ??= name;
    stop();
  };
  for (const name of Object.keys(SIGNALS)) process.on(name, onSignal);
  const from = new Date().toISOString();
  try {
    const child = spawn(process.execPath, [process.argv[1], ...args], { stdio: ["inherit", "inherit", "inherit", "ipc"], detached: true, env: { ...process.env, [WATCH_ENV]: String(process.pid) } });
    let said = null;
    let over = false;
    child.on("message", (m) => (said = m));
    const read = new Promise((resolve) => child.on("disconnect", resolve));
    const ended = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", async (code, by) => {
        let timer;
        await Promise.race([read, new Promise((resolve) => (timer = setTimeout(resolve, 1000)))]);
        clearTimeout(timer);
        over = true;
        resolve({ code, by });
      });
    });
    const outcome = (r) => {
      if (said?.result) return said.result;
      if (said) throw said.code === 2 ? new Refused(said.error) : new Error(said.error);
      // It failed before the bundle began and said why itself.
      return { text: null, json: null, exit: r.code || 1 };
    };
    await Promise.race([ended, asked]);
    // Its own record: a second lk bundle in the lane is refused, and the first one's is there.
    const record = () => {
      const now = bundleNow(ctx.home, ctx.project.project, lane.name);
      return now?.pid === child.pid ? now : null;
    };
    // Whether the bundle is doing what it must end. Without a record it starts or is about to
    // be over: a moment for that, as long as it takes once it was seen to land, and once it
    // has pushed, as it puts the lane back.
    let told = false;
    const soon = Date.now() + END_MS;
    const ending = () => {
      const now = record();
      if (locksOf(ctx.home, new Set([child.pid])).includes(storeLockName(ctx.project.project))) return "busy";
      if (now === null) return told || Date.now() < soon ? "unknown" : pushedSince(ctx, lane, from) ? "busy" : null;
      return now.phase === "bundle landing" ? "busy" : null;
    };
    for (let is; signal !== null && !over && !forced && (is = ending()); await nap(LOOK_MS)) {
      if (is === "unknown" || told) continue;
      process.stderr.write(`lk bundle: ${signal}: the bundle is landing or writes the store, which ends first; a second signal stops it now\n`);
      told = true;
    }
    let tree = null;
    if (over) {
      const r = await ended;
      if (said || !r.by) return outcome(r);
      tree = await endTree(child.pid);
      // Nobody asked lk to stop it, so the lane keeps what it was at, for a person to see. A
      // signal to lk as well, even one that came after the bundle's (a stop of a service signals
      // all its processes), is a stop.
      if (signal === null) throw new Error(`the bundle was ended by ${r.by}: ${ends(tree, freeLocks(ctx.home, tree.pids))}; lane ${lane.name} is left as it was`);
    }
    const now = over ? leftBy(ctx, lane, child.pid) : record();
    const doing = now?.activity ?? null;
    tree ??= await endTree(child.pid);
    // Until node took note of its end, its pid counts as running, and what it said may be unread.
    if (!tree.left) await ended;
    // It ended by itself meanwhile.
    if (said) return outcome(await ended);
    const done = cleanUp(ctx, lane, work, child.pid, tree, { phase: now?.phase ?? null, from });
    const line = `stopped by ${signal}${doing ? ` during ${doing}` : ""}${done.text}`;
    try {
      appendLog(runFiles(ctx.home, ctx.project.project, lane.name).log, `${new Date().toISOString()} bundle ${line}`);
    } catch {}
    process.stderr.write(`lk: lk bundle was ${line}\n`);
    const json = { stopped: signal, during: doing };
    // It had landed: what was ended came after that, the commands of bundle.after.
    if (done.landed) {
      const { commit, ids, after } = done.landed;
      const text = [`bundle ${commit} on ${work}: ${ids.length} task(s) landed (${ids.join(", ")})`, ...(after ? [`warning: bundle.after: ended by ${signal}`] : [])].join("\n");
      return { text, json: { ...json, commit, landed: ids }, exit: 0 };
    }
    return { text: null, json, exit: SIGNALS[signal] };
  } finally {
    for (const name of Object.keys(SIGNALS)) process.off(name, onSignal);
  }
}

// The record the bundle's process `pid` left when it ended, or null: { phase, activity }.
// bundleNow counts only the record of a process that runs.
function leftBy(ctx, lane, pid) {
  try {
    const json = JSON.parse(fs.readFileSync(nowFile(ctx.home, ctx.project.project, lane.name), "utf8"));
    if (json?.pid !== pid || typeof json.phase !== "string" || typeof json.activity !== "string") return null;
    return { phase: json.phase.split("\n")[0], activity: json.activity.split("\n")[0] };
  } catch {
    return null;
  }
}

const STOP_WAIT_MS = 15_000;

// Ends the bundle that runs in the lane, in whatever process it was started: a SIGINT to the
// process that watches it, which does the rest. One whose watcher is gone is ended from here.
async function stopBundle(ctx, lane) {
  const now = bundleNow(ctx.home, ctx.project.project, lane.name);
  if (now === null) throw new Refused(`no bundle runs in lane ${lane.name}`);
  const ps = (pid, what) => (spawnSync("ps", ["-o", `${what}=`, "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim();
  const watcher = Number(ps(now.pid, "ppid"));
  // The parent of a process whose own has ended may be any process of the system.
  if (!(watcher > 1) || !/ bundle( |$)/.test(ps(watcher, "args"))) {
    const tree = await endTree(now.pid);
    return { text: `stopped the bundle${cleanUp(ctx, lane, requireKey(ctx.project.landBranch, "landBranch"), now.pid, tree, { phase: now.phase }).text}`, json: { stopped: true, during: now.activity } };
  }
  process.kill(watcher, "SIGINT");
  const runs = () => /^[^Z]/.test(ps(watcher, "stat"));
  for (const end = Date.now() + STOP_WAIT_MS; runs() && Date.now() < end; ) await nap(LOOK_MS);
  const pushed = pushedSince(ctx, lane);
  const text = runs()
    ? `the bundle in lane ${lane.name} (${now.activity}) was told to stop and still runs: one that is landing ends that first; --stop again stops it now`
    : `stopped the bundle in lane ${lane.name} (${now.activity})${pushed ? `: ${fate(requireKey(ctx.project.landBranch, "landBranch"), pushed)}` : "; no task of it was sent back for that"}`;
  return { text, json: { stopped: !runs(), during: now.activity } };
}

// Puts right what a bundle leaves that was stopped, its process `pid` and the others of
// endTree: its locks, its record and the lane. The lane is touched only while the landing
// lock names the bundle: it takes the lock after it found the lane clean and gives it back
// last. `phase` is that of its record when it was stopped, null without one, and `from` when
// it started (pushedSince). Returns { text, landed }: what was done, for the end of a line,
// and pushedSince's record when the bundle had landed its tasks before.
function cleanUp(ctx, lane, work, pid, { pids, left }, { phase, from = "" }) {
  const { home, project } = ctx;
  const pushed = pushedSince(ctx, lane, from);
  const began = locksOf(home, new Set([pid])).includes(landLockName(project.project));
  let lanes = "";
  if (began) {
    fs.rmSync(nowFile(home, project.project, lane.name), { force: true });
    lanes = `; ${restore(lane, work)}`;
  }
  // A bundle stopped while it marks its tasks may have marked some of them.
  if (pushed && phase === "bundle landing") pushed.marked = false;
  const landed = pushed?.marked ? pushed : null;
  return { text: `: ${ends({ left }, freeLocks(home, pids))}${lanes}; ${pushed ? fate(work, pushed) : "run lk bundle again"}`, landed };
}

// What a bundle that pushed has done, for the end of a line.
const fate = (work, p) =>
  p.marked
    ? `the bundle had landed, ${p.commit} on ${work} with ${p.ids.length} task(s)${p.after ? ", and the commands of bundle.after were ended" : ""}`
    : `the bundle ${p.commit} is on ${work}; lk reconcile --apply marks its tasks that are still in review`;

// What the lane's run log says of the last bundle that started there, at `from` (an ISO time)
// or later, once it pushed (SPEC 7.3), or null: { commit, ids, marked, after }. marked: it
// went on to bundle.after, or it ended without a line that it stopped, so every task is
// marked landed; after: the commands of bundle.after had begun and not ended.
function pushedSince(ctx, lane, from = "") {
  let lines = [];
  try {
    lines = fs.readFileSync(runFiles(ctx.home, ctx.project.project, lane.name).log, "utf8").split("\n");
  } catch {}
  const says = (line, words) => new RegExp(`^\\S+ bundle ${words}`).test(line);
  const start = lines.findLastIndex((l) => says(l, "start on ") && l.slice(0, from.length) >= from);
  if (start < 0) return null;
  const rest = lines.slice(start);
  const has = (words) => rest.some((l) => says(l, words));
  const m = rest.map((l) => /^\S+ bundle pushed ([0-9a-f]+) to \S+: (.+?) after \d+ gate run/.exec(l)).find(Boolean);
  if (!m) return null;
  return { commit: m[1], ids: m[2].split(", "), marked: has("after start: ") || !has("stopped"), after: has("after start: ") && !has("after (done|failed) ") };
}

const ends = ({ left }, freed) => [left ? `${left} process(es) of it still run` : "its processes are ended", ...(freed.length ? [`freed ${freed.join(", ")}`] : [])].join("; ");

function restore(lane, work) {
  const cwd = lane.path;
  const branch = `lane/${lane.name}`;
  const dir = path.resolve(cwd, gitTry(["rev-parse", "--git-dir"], { cwd }).stdout.trim());
  // A git of the bundle that was ended leaves its lock files.
  for (const name of ["index.lock", "HEAD.lock", path.join("refs", "heads", `${branch}.lock`)]) removeStaleLock(path.join(dir, name), cwd, { minAgeMs: 0 });
  gitTry(["merge", "--abort"], { cwd });
  gitTry(["reset", "--quiet", "--hard"], { cwd });
  const r = gitTry(["checkout", "--quiet", "-B", branch, `origin/${work}`], { cwd });
  return r.code === 0 ? `lane ${lane.name} is on ${branch} again` : `lane ${lane.name} could not be put on ${branch} (${r.stderr.trim().split("\n")[0]})`;
}

function bundleHere(ctx, lane, work, plan) {
  const cwd = lane.path;
  requireFullSet(ctx.project, "lk bundle");
  if (laneKind(lane) !== "dev") throw new Refused(`lane ${lane.name} is not a dev lane`);
  if (ownCheckout(lane)) throw new Refused(`lane ${lane.name} is the project's own checkout and has no lane branch to build the bundle on`);
  const mine = claimedTasks(ctx.state, (by) => by === ctx.actor)[0];
  if (mine) throw new Refused(`lane ${lane.name} has ${mine.stem} claimed`);
  refuseIfDirty(git, cwd);
  git(["fetch", "--quiet", "--prune", "origin"], { cwd });
  refuseUnintegrated(cwd, `lane/${lane.name}`, work);
  const r = bundle(ctx, cwd, { plan });
  // One line, moves of the work branch included: the worker's tick line is this line.
  const moved = r.moved.map((m) => `; ${movedLine(work, m)} (bundle built again on it, ${m.gate} gate green)`).join("");
  const head = r.commit
    ? `bundle ${r.commit.slice(0, 7)} on ${work}: ${r.landed.length} task(s) landed (${r.landed.join(", ")}) after ${r.gates} gate run(s)${moved}`
    : `nothing bundled${r.gates ? ` after ${r.gates} gate run(s)` : ""}`;
  const text = [head, ...rows("sent back", r.sentBack), ...rows("left in review", r.left), ...r.warnings.map((w) => `warning: ${w}`)].join("\n");
  return { text, json: { work, ...r } };
}
