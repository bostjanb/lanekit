import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mainCheckout } from "./config.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { git, gitTry } from "./git.mjs";
import { heavyOf } from "./heavy.mjs";
import { asList, isResolved } from "./items.mjs";
import { appendLog, runFiles } from "./journal.mjs";
import { bootId, startOf, takeLandLock, waitLockSync, waitingLine } from "./lock.mjs";
import { hasPassed } from "./precheck.mjs";
import { runCommands } from "./shell.mjs";
import { markDone } from "./commands/done.mjs";
import { reopen } from "./commands/reject.mjs";

export const DEFAULTS = { min: 3, maxGates: 4, maxPushRetries: 3 };
// Names the file that lists the incoming files, one path per line, for a gate that runs
// after the work branch moved (SPEC 7.3).
export const INCOMING_ENV = "LANEKIT_INCOMING_FILES";
const AUTHORS_SHOWN = 3;
const IDS_SHOWN = 3;
const REVIEW = "refs/remotes/origin/review/";
const lines = (text) => text.split("\n").filter(Boolean);
const short = (sha) => sha.slice(0, 7);

// The store lock of a project (SPEC 7.3): a bundle and the worker that started it write the
// same store checkout, and a write is several git commands, so each takes this lock around
// a write of its own. The bundle waits for it, the worker tries it and writes at its next
// poll. A lock whose holder is gone is taken over at once (the rule of every lock, 4.4).
export const storeLockName = (project) => `store-${encodeURIComponent(project)}.lock`;
// How long a bundle waits for the store lock, in seconds: LANEKIT_STORE_WAIT_SEC, by default
// 300, which is longer than one store write of the worker takes even when its push and its
// fetch each run into the time limit of a git command. Read as LANEKIT_GIT_TIMEOUT_SEC is
// (SPEC 4.1), but 0 is refused as well: there 0 means no limit, and a wait of 0 seconds could
// be read as that or as no wait at all.
export function storeWaitSec() {
  const text = (process.env.LANEKIT_STORE_WAIT_SEC ?? "").trim();
  if (text === "") return 300;
  if (!/^\d+(\.\d+)?$/.test(text) || Number(text) === 0) {
    throw new UsageError(`LANEKIT_STORE_WAIT_SEC must be a number of seconds above 0, not ${JSON.stringify(text)}`);
  }
  return Number(text);
}

// A text on one line, its lines joined as the lines of a refusal are.
const oneLine = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean).join(" / ");

// "A, B, C and 9 more": the first ids of a list and how many follow, for a line that must
// stay short however many tasks a bundle has.
export function someIds(ids, shown = IDS_SHOWN) {
  const more = ids.length - shown;
  return `${ids.slice(0, shown).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// What a bundle does now in one line: the phase and the first of its tasks. A phase that ends
// with a colon loses it when it has no task.
const activityOf = (phase, ids, shown) => (ids.length ? `${phase} ${someIds(ids, shown)}` : phase.replace(/:$/, ""));

// The activity of a bundle's record (bundleNow) in at most `max` characters, for a row that
// has more to say after it: with fewer ids, and when not even one fits, with their number.
export function shortActivity(now, max) {
  for (let shown = Math.min(IDS_SHOWN, now.ids.length); shown > 0; shown--) {
    const text = activityOf(now.phase, now.ids, shown);
    if ([...text].length <= max) return text;
  }
  return now.ids.length ? `${now.phase} ${now.ids.length} task(s)` : now.activity;
}

// What a running bundle does now, for the worker's heartbeat and lk status:
// runs/<project>/<lane>.bundle.json, { pid, start, boot, phase, ids, activity, since }, gone
// when the bundle ends. `activity` is the phase and the first ids on one line, `start` and
// `boot` tell the process that wrote it from a later one with the same pid.
export const nowFile = (home, project, lane) => path.join(runFiles(home, project, lane).dir, `${lane}.bundle.json`);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// The start time `ps` reports on macOS is in whole seconds; a lock allows the same slack.
const START_SLACK = 2;

// Whether the process that wrote the record still runs, by the rule of a lock (SPEC 4.4): its
// pid runs, the machine was not booted since, and the pid started when the record says. A
// record without a start time counts only where no start time can be read.
function written(json) {
  if (!alive(json.pid)) return false;
  const boot = bootId();
  if (json.boot && boot && json.boot !== boot) return false;
  const start = startOf(json.pid);
  if (start === null) return json.start === undefined;
  return typeof json.start === "number" && Math.abs(start - json.start) <= START_SLACK;
}

const isText = (x) => typeof x === "string";

// The record of the bundle that runs in the lane, or null: one a process left that is gone,
// and a file that is not such a record, are null. Its texts are one line each.
export function bundleNow(home, project, lane) {
  try {
    const json = JSON.parse(fs.readFileSync(nowFile(home, project, lane), "utf8"));
    if (!Number.isInteger(json?.pid) || ![json.activity, json.phase].every(isText) || !Array.isArray(json.ids) || !json.ids.every(isText)) return null;
    const now = { ...json, activity: oneLine(json.activity), phase: oneLine(json.phase), ids: json.ids.map(oneLine) };
    return now.activity.startsWith("bundle ") && written(json) ? now : null;
  } catch {
    return null;
  }
}

// The lane log and the record of what the bundle does now (SPEC 7.3). Neither may stop a
// bundle or change how it ends: a write that fails is left out, and the first one goes to
// `warn` once. A log entry is one line.
function tracker(ctx, warn) {
  const files = runFiles(ctx.home, ctx.project.project, ctx.lane.name);
  const file = nowFile(ctx.home, ctx.project.project, ctx.lane.name);
  const self = { pid: process.pid, start: startOf(process.pid) ?? undefined, boot: bootId() ?? undefined };
  let told = false;
  const quiet = (write) => {
    try {
      write();
    } catch (e) {
      if (!told) warn(`the bundle's log or record could not be written (${oneLine(e.message)}), so the lane log and lk status miss some or all of this bundle`);
      told = true;
    }
  };
  return {
    log: (message) =>
      quiet(() => {
        fs.mkdirSync(files.dir, { recursive: true });
        appendLog(files.log, `${new Date().toISOString()} bundle ${oneLine(message)}`);
      }),
    // `phase` is the words before the ids: "bundle merging", "bundle gate 1/4:".
    now: (phase, ids) =>
      quiet(() => {
        const tmp = `${file}.tmp-${process.pid}`;
        try {
          fs.mkdirSync(files.dir, { recursive: true });
          fs.writeFileSync(tmp, `${JSON.stringify({ ...self, phase, ids, activity: activityOf(phase, ids), since: new Date().toISOString() })}\n`);
          fs.renameSync(tmp, file);
        } catch (e) {
          fs.rmSync(tmp, { force: true });
          throw e;
        }
      }),
    end: () => quiet(() => fs.rmSync(file, { force: true })),
  };
}

const seconds = (from) => `${Math.round((Date.now() - from) / 1000)}s`;

// What a task's branch is built on: the tasks it depends on and the ones it is stacked on.
const needs = (rec) => [...new Set([...asList(rec.fm.depends_on), ...asList(rec.fm.stacked_on)])];

// The tip of every review branch this checkout knows, by task id.
export function reviewTips(cwd) {
  const out = new Map();
  for (const line of lines(git(["for-each-ref", "--format=%(objectname) %(refname)", REVIEW], { cwd }))) {
    const [sha, ref] = line.split(" ");
    out.set(ref.slice(REVIEW.length), sha);
  }
  return out;
}

// By plan and phase, each task after the tasks it needs (SPEC 7.3).
export function bundleOrder(state, tasks) {
  const phaseAt = (r) => asList(state.byId.get(r.fm.plan)?.fm.phases).indexOf(r.fm.phase);
  const sorted = [...tasks].sort((a, b) => String(a.fm.plan ?? "").localeCompare(String(b.fm.plan ?? "")) || phaseAt(a) - phaseAt(b) || a.stem.localeCompare(b.stem));
  const ids = new Set(sorted.map((r) => r.stem));
  const placed = new Set();
  const out = [];
  while (out.length < sorted.length) {
    const left = sorted.filter((r) => !placed.has(r.stem));
    const next = left.find((r) => needs(r).every((d) => !ids.has(d) || placed.has(d))) ?? left[0];
    placed.add(next.stem);
    out.push(next);
  }
  return out;
}

// The tasks a bundle takes, in bundle order, and why each other task in review waits
// (SPEC 7.3). `tips` are the review branches, `inWork(sha)` whether the work branch has a commit.
export function readyTasks(state, project, tips, inWork, { plan = null } = {}) {
  const waiting = [];
  let ready = [];
  for (const rec of state.records) {
    if (rec.fm.kind !== "task" || rec.fm.state !== "review" || (plan !== null && rec.fm.plan !== plan)) continue;
    const tip = tips.get(rec.stem);
    const why = !tip
      ? `origin/review/${rec.stem} does not exist`
      : rec.fm.result_red
        ? "its result is red"
        : project.precheck.length && !hasPassed(rec, tip)
          ? `no passing precheck for ${short(tip)}`
          : inWork(tip)
            ? `${short(tip)} is in ${project.landBranch} already; lk reconcile lands it`
            : null;
    if (why === null) ready.push(rec);
    else waiting.push({ id: rec.stem, why });
  }
  for (let changed = true; changed; ) {
    changed = false;
    const ids = new Set(ready.map((r) => r.stem));
    for (const rec of ready) {
      const missing = needs(rec).find((d) => !ids.has(d) && !isResolved(state, d));
      if (missing === undefined) continue;
      const on = state.byId.get(missing);
      waiting.push({ id: rec.stem, why: `needs ${missing}, which is ${on ? on.fm.state : "unknown"} and not in the bundle` });
      ready = ready.filter((r) => r !== rec);
      changed = true;
    }
  }
  return { ready: bundleOrder(state, ready), waiting: waiting.sort((a, b) => a.id.localeCompare(b.id)) };
}

// The first serial path that both the branch and the work branch changed since the branch
// was cut, or null (SPEC 7.3). The diff decides, not the paths the task declares.
export function serialClash(cwd, serialPaths, work, tip) {
  if (!serialPaths.length) return null;
  const base = gitTry(["merge-base", work, tip], { cwd });
  if (base.code !== 0) return null;
  const changed = (to, s) => git(["diff", "--name-only", base.stdout.trim(), to, "--", s], { cwd }).trim() !== "";
  return serialPaths.find((s) => changed(tip, s) && changed(work, s)) ?? null;
}

function shaOf(cwd, ref) {
  const r = gitTry(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd });
  return r.code === 0 ? r.stdout.trim() : null;
}

// What a bundle would take now: the work branch's tip, the review tips, the ready tasks in
// order and the tasks that wait. Reads the refs of the last fetch.
export function survey(ctx, cwd, plan = null) {
  const { project } = ctx;
  const start = shaOf(cwd, `refs/remotes/origin/${project.landBranch}`);
  if (start === null) throw new Refused(`origin/${project.landBranch} does not exist`);
  const tips = reviewTips(cwd);
  const inWork = (sha) => gitTry(["merge-base", "--is-ancestor", sha, start], { cwd }).code === 0;
  return { start, tips, ...readyTasks(ctx.state, project, tips, inWork, { plan }) };
}

// The end of what git said, on one line.
const gitWords = (stderr) => lines(stderr.trim()).slice(-3).join(" / ") || "unknown error";

// Bundle merges run with --no-verify: they are lanekit's own commits, and a repository
// commit-msg hook (commitlint) would refuse "merge <id>: <title>" and stop the merge.
function conflicted(cwd, stderr = "") {
  const files = lines(git(["diff", "--name-only", "--diff-filter=U"], { cwd }));
  gitTry(["merge", "--abort"], { cwd });
  gitTry(["reset", "--quiet", "--hard"], { cwd });
  if (files.length) return files.join(", ");
  return `no file (git: ${gitWords(stderr)})`;
}

// What the work branch gained from `from` to `to`: how many commits, by whom, in which files.
// -z keeps a file name as it is; without it git quotes a name that is not ASCII. A renamed
// file is both of its paths (--no-renames), whatever diff.renames says.
function incoming(cwd, from, to) {
  return {
    commits: Number(git(["rev-list", "--count", `${from}..${to}`], { cwd }).trim()),
    authors: [...new Set(lines(git(["log", "--format=%an", `${from}..${to}`], { cwd })))],
    files: git(["diff", "--name-only", "--no-renames", "-z", from, to], { cwd }).split("\0").filter(Boolean),
  };
}

// "push refused: main moved by 2 commit(s) by sam, kim", or "main moved ... during the gate"
// when lk saw it at its fetch and tried no push. A few authors at most, then how many more.
export function movedLine(work, m) {
  const more = m.authors.length - AUTHORS_SHOWN;
  const by = `${m.authors.slice(0, AUTHORS_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return `${m.refused ? "push refused: " : ""}${work} moved by ${m.commits} commit(s) by ${by}${m.refused ? "" : " during the gate"}`;
}

// Runs `run` with INCOMING_ENV naming a file of `files`. runCommands gives its commands the
// environment of this process, so the variable is set here for as long as they run.
function withIncoming(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-incoming-"));
  process.env[INCOMING_ENV] = path.join(dir, "files");
  try {
    fs.writeFileSync(process.env[INCOMING_ENV], files.map((f) => `${f}\n`).join(""));
    return run();
  } finally {
    delete process.env[INCOMING_ENV];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Step 6 of a bundle (SPEC 7.3): pushes the gated bundle `commit`, built on the tip `start`
// of the work branch, and returns once the work branch has a bundle commit:
//   { from, commit, ref, drop }
// commit is the bundle commit that was pushed and from the tip it is built on; ref is what
// this bundle kept under refs/wip, null when it kept nothing, and drop() deletes it, for the
// caller to run when the tasks are marked.
// A work branch that gained commits since `start` gets the bundle built again on its new tip
// with `seal(tip)`, which is gated with `gate(commands)`, at most bundle.maxPushRetries
// times. The latest gated commit is kept under refs/wip on origin from here until drop(),
// and every refusal says where it is. Each move, each commit built again, each gate run on
// one and each ref written goes to the bundle's log through `track`.
function pushGated(ctx, cwd, out, { start, commit, ids, seal, gate, track }) {
  const { project } = ctx;
  const work = project.landBranch;
  const maxRetries = project.bundle?.maxPushRetries ?? DEFAULTS.maxPushRetries;
  const own = project.bundle?.incomingGate ?? [];
  const refOf = (sha) => `refs/wip/${ctx.machine.machine}/${ctx.lane.name}/bundle-${short(sha)}`;
  const within = (a, b) => gitTry(["merge-base", "--is-ancestor", a, b], { cwd }).code === 0;
  let head = commit;
  let seen = start;
  // What origin holds under refs/wip, { ref, sha }, and why it does not hold the head.
  let kept = null;
  let unkept = "";
  const drop = (ref) => {
    const r = gitTry(["push", "origin", `:${ref}`], { cwd });
    if (r.code !== 0) out.warnings.push(`could not delete ${ref} on origin: ${gitWords(r.stderr)}`);
  };
  // Writes the head to a ref of its own name, then drops the ref of the commit before it. A
  // write that fails stops nothing: the warning says so when the bundle lands, where() when
  // it does not.
  const keep = () => {
    const ref = refOf(head);
    const r = gitTry(["push", "origin", `${head}:${ref}`], { cwd });
    if (r.code !== 0) {
      unkept = `writing ${ref} to origin failed (${gitWords(r.stderr)})`;
      out.warnings.push(`the gated commit ${short(head)} was not kept on origin: ${unkept}`);
      track.log(`not kept ${short(head)} on origin: ${unkept}`);
      return;
    }
    if (kept) drop(kept.ref);
    kept = { ref, sha: head };
    track.log(`kept ${short(head)} at ${ref} on origin`);
  };
  const where = () => {
    if (kept?.sha === head) return `the gated commit is kept at ${kept.ref} on origin`;
    const only = `the gated commit ${short(head)} is only in the reflog of lane ${ctx.lane.name}, as ${unkept}`;
    return kept ? `${only}; ${kept.ref} on origin holds the earlier gated commit ${short(kept.sha)}` : only;
  };
  const stopped = (line, why) => new Refused(`${line}; ${why}; ${where()}: land it by hand, or run lk bundle again`);
  const failed = (what, stderr) => new Refused(`${what} (${lines(stderr.trim()).join(" / ") || "unknown error"}), so no task landed; ${where()}; run lk bundle again`);
  // The tip of the work branch on origin now; null when the fetch fails.
  const tipNow = () => {
    const r = gitTry(["fetch", "--quiet", "origin", `+refs/heads/${work}:refs/remotes/origin/${work}`], { cwd });
    return r.code === 0 ? shaOf(cwd, `refs/remotes/origin/${work}`) : null;
  };
  // Whether `tip` has something the head does not. A work branch that went back to a commit
  // the head has is not news: the push puts the head on it, as it did before lk fetched here.
  const news = (tip) => tip !== null && tip !== seen && !within(tip, head);

  keep();
  for (;;) {
    track.now("bundle landing", ids);
    // A fetch that fails does not stop the push: origin refuses it when the branch moved.
    let tip = tipNow();
    let refused = false;
    if (!news(tip)) {
      const pushed = gitTry(["push", "origin", `${head}:refs/heads/${work}`], { cwd });
      if (pushed.code === 0) break;
      tip = tipNow();
      // The push arrived and only its answer was lost, whatever was pushed on it since.
      if (tip !== null && within(head, tip)) break;
      if (!news(tip)) throw failed(`the push of the bundle to ${work} failed`, pushed.stderr);
      refused = true;
    }
    // A tip without the commits the bundle is built on is another history, and a merge
    // would bring back what someone took out of the work branch.
    if (!within(seen, tip)) {
      throw stopped(
        `${refused ? "push refused: " : ""}${work} was rewritten${refused ? "" : " during the gate"}`,
        `its new tip ${short(tip)} does not have ${short(seen)}, which the bundle is built on, so nothing was pushed and no task was touched`,
      );
    }
    const m = { refused, tip, ...incoming(cwd, seen, tip) };
    const line = movedLine(work, m);
    track.log(line);
    if (out.moved.length >= maxRetries) {
      throw stopped(line, `this bundle was built again on a new tip ${out.moved.length} time(s) and bundle.maxPushRetries is ${maxRetries}, so nothing was pushed and no task was touched`);
    }
    const next = seal(tip);
    if (next.conflict) {
      throw stopped(line, `merging the tasks of the bundle into the new tip conflicts in ${next.conflict}, so nothing was pushed and no task was touched`);
    }
    track.log(`built again on ${short(tip)} as ${short(next.commit)}`);
    const which = own.length ? "incoming" : "full";
    out.incomingGates += 1;
    const failure = withIncoming(m.files, () => gate(`${which} gate after move ${out.moved.length + 1}/${maxRetries}`, ids, own.length ? own : project.gate));
    if (failure !== null) {
      throw stopped(line, `lk built the bundle again on the new tip, and the ${which} gate is red there (${failure}), so nothing was pushed and no task was sent back: the tasks of the bundle passed the gate before ${work} moved`);
    }
    head = next.commit;
    seen = tip;
    out.moved.push({ refused, commits: m.commits, authors: m.authors, files: m.files.length, tip, commit: head, gate: which });
    keep();
  }
  return { from: seen, commit: head, ref: kept?.ref ?? null, drop: () => kept && drop(kept.ref) };
}

// One bundle (SPEC 7.3), in the clean checkout `cwd` of lane `ctx.lane`. Returns
//   { commit, landed: [id], sentBack: [{ id, why }], left: [{ id, why }], gates, incomingGates, moved, warnings }
// commit is the bundle commit on the work branch, null when nothing reached it. moved has
// one entry for each time the work branch moved under the bundle and the bundle was built
// again on its new tip:
//   { refused, commits, authors: [name], files, tip, commit, gate: "incoming" | "full" }
export function bundle(ctx, cwd, { plan = null } = {}) {
  const { project } = ctx;
  const work = project.landBranch;
  const base = project.integrationBranch;
  const maxGates = project.bundle?.maxGates ?? DEFAULTS.maxGates;
  // Read before anything is done: a value that is refused must not stop a bundle after its push.
  const waitSec = storeWaitSec();
  const out = { commit: null, landed: [], sentBack: [], left: [], gates: 0, incomingGates: 0, moved: [], warnings: [] };
  const track = tracker(ctx, (warning) => out.warnings.push(warning));
  const release = takeLandLock(ctx.home, project.project);
  const names = (recs) => recs.map((r) => r.stem).join(", ");
  // Runs one store write of the bundle under the store lock. `what` is the write, `unless`
  // what follows when the lock stays held past the wait.
  const storeWrite = (what, unless, write) => {
    let free;
    try {
      free = waitLockSync(ctx.home, storeLockName(project.project), {
        info: { actor: ctx.actor, command: `lk bundle: ${what}`, since: new Date().toISOString() },
        waitSec,
        onWait: (holder) => track.log(`${what} waits for the store lock: ${waitingLine(holder)}`),
      });
    } catch (e) {
      if (e instanceof Refused) throw new Refused(`the store lock stayed held (lk ${e.message}), so ${unless}`);
      throw e;
    }
    try {
      return write();
    } finally {
      free();
    }
  };
  // Only a gate after a move has the incoming files: a value lk itself was started with
  // must not reach the first gate.
  delete process.env[INCOMING_ENV];
  try {
    git(["fetch", "--quiet", "--prune", "origin"], { cwd });
    const { start, tips, ready, waiting } = survey(ctx, cwd, plan);
    out.left.push(...waiting);
    if (!ready.length) return out;
    track.log(`start on ${work} ${short(start)}: ${names(ready)}${waiting.length ? `; ${waiting.length} task(s) wait` : ""}`);
    track.now("bundle merging", ready.map((r) => r.stem));
    const clashes = new Map(ready.map((r) => [r.stem, serialClash(cwd, project.serialPaths ?? [], start, tips.get(r.stem))]));

    git(["checkout", "--quiet", "--detach", start], { cwd });
    if (base && base !== work && shaOf(cwd, `refs/remotes/origin/${base}`) !== null) {
      const merged = gitTry(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `merge ${base} into ${work}`, `origin/${base}`], { cwd });
      if (merged.code !== 0) {
        throw new Refused(`merging origin/${base} into ${work} conflicts in ${conflicted(cwd, merged.stderr)}; nothing was pushed and no task was touched. Merge ${base} into ${work} by hand, push it, and run lk bundle again`);
      }
    }
    const root = git(["rev-parse", "HEAD"], { cwd }).trim();

    const gone = new Set();
    const sendBack = (rec, why) => {
      gone.add(rec.stem);
      // Only the store write is made under the store lock, not the fetch and the pushes that
      // move the review branch after it.
      const store = { write: (fn) => storeWrite(`send back ${rec.stem}`, `${rec.stem} was not sent back and nothing was pushed; run lk bundle again`, () => ctx.store.write(fn)) };
      const warn = reopen({ ...ctx, store }, cwd, rec.stem, why);
      if (warn) out.warnings.push(warn);
      out.sentBack.push({ id: rec.stem, why });
      track.log(`sent back ${rec.stem}: ${why}`);
    };
    const leave = (rec, why) => {
      gone.add(rec.stem);
      out.left.push({ id: rec.stem, why });
      track.log(`left ${rec.stem} in review: ${why}`);
    };
    for (const rec of ready) {
      const s = clashes.get(rec.stem);
      if (s) sendBack(rec, `review/${rec.stem} changes ${s}, which changed in ${work} since the branch was cut: rebase onto origin/${work} and redo that change on top`);
    }

    // The tasks of `tasks` that merge onto `from`, and the commit that has them.
    const mergeOnto = (from, tasks) => {
      git(["checkout", "--quiet", "--detach", from], { cwd });
      const merged = [];
      for (const rec of tasks) {
        if (gone.has(rec.stem)) continue;
        const lost = needs(rec).find((d) => gone.has(d));
        if (lost !== undefined) {
          leave(rec, `needs ${lost}, which left the bundle`);
          continue;
        }
        const r = gitTry(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `merge ${rec.stem}: ${rec.fm.title}`, tips.get(rec.stem)], { cwd });
        if (r.code !== 0) sendBack(rec, `merging review/${rec.stem} into ${work} conflicts in ${conflicted(cwd, r.stderr)}: rebase onto origin/${work}`);
        else {
          merged.push(rec);
          track.log(`merged ${rec.stem} (${short(tips.get(rec.stem))})`);
        }
      }
      return { tip: git(["rev-parse", "HEAD"], { cwd }).trim(), merged };
    };

    const accepted = [];
    const red = new Map();
    let rootGreen = null;
    // One gate run, logged with its start, its end and the step that was red. `label` names
    // the run, `ids` the tasks it decides.
    const gate = (label, ids, commands = project.gate) => {
      const from = Date.now();
      track.log(`${label} start: ${ids.join(", ") || "no task"}`);
      track.now(`bundle ${label}:`, ids);
      try {
        runCommands(commands, cwd, ctx.lane.name, work, heavyOf(ctx));
        track.log(`${label} green in ${seconds(from)}`);
        return null;
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        track.log(`${label} red in ${seconds(from)}: ${e.message}`);
        return e.message;
      }
    };
    // Takes what it can of `tasks` on top of `from` and returns the commit that has it. A red
    // gate splits the tasks at a point in their order; a task that is red alone is sent back.
    const settle = (from, tasks) => {
      const { tip, merged } = mergeOnto(from, tasks);
      if (!merged.length) return from;
      const key = [...accepted, ...merged].map((r) => r.stem).join(" ");
      let failure = red.get(key);
      if (!red.has(key)) {
        if (out.gates >= maxGates) {
          for (const rec of merged) leave(rec, `the bundle used its ${maxGates} gate run(s) (bundle.maxGates); run lk bundle again`);
          return from;
        }
        out.gates += 1;
        failure = gate(`gate ${out.gates}/${maxGates}`, merged.map((r) => r.stem));
        if (failure === null) {
          accepted.push(...merged);
          return tip;
        }
        red.set(key, failure);
      } else track.log(`not gated again, red before: ${key.split(" ").join(", ")}`);
      if (merged.length > 1) {
        const half = Math.ceil(merged.length / 2);
        track.log(`split ${names(merged)}: ${names(merged.slice(0, half))} first, then ${names(merged.slice(half))}`);
        return settle(settle(from, merged.slice(0, half)), merged.slice(half));
      }
      if (!accepted.length && rootGreen === null) {
        git(["checkout", "--quiet", "--detach", root], { cwd });
        rootGreen = gate(`gate on ${work} without any task`, []) === null;
        if (!rootGreen) throw new Refused(`the gate fails on ${work}${root === start ? "" : ` with ${base} merged in`}, without any task of the bundle; nothing was pushed. Fix ${work} first`);
      }
      sendBack(merged[0], `the gate failed with ${merged[0].stem} merged into ${work}${accepted.length ? ` after ${accepted.map((r) => r.stem).join(", ")}` : ""}; ${failure ?? "see the gate output of the bundle"}`);
      return from;
    };
    const tip = settle(root, ready.filter((r) => !gone.has(r.stem)));
    if (!accepted.length) {
      track.log(`nothing landed after ${out.gates} gate run(s)`);
      return out;
    }

    const ids = accepted.map((r) => r.stem);
    // The bundle commit on `onto`, a tip of the work branch: the gated tasks as one merge,
    // so each bundle is one commit on the first-parent line. { commit }, or { conflict }
    // when `onto` has commits the tasks do not merge with.
    const seal = (onto) => {
      git(["checkout", "--quiet", "--detach", onto], { cwd });
      const r = gitTry(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `bundle: ${ids.join(", ")}`, tip], { cwd });
      return r.code === 0 ? { commit: git(["rev-parse", "HEAD"], { cwd }).trim() } : { conflict: conflicted(cwd, r.stderr) };
    };
    const first = seal(start);
    if (first.conflict) throw new Error(`the tasks of the bundle, merged onto ${short(start)}, do not merge into it: ${first.conflict}`);
    const { from, commit, ref, drop } = pushGated(ctx, cwd, out, { start, commit: first.commit, ids, seal, gate, track });
    track.log(`pushed ${short(commit)} to ${work}: ${ids.join(", ")} after ${out.gates} gate run(s)${out.incomingGates ? ` and ${out.incomingGates} after a move` : ""}`);
    out.commit = commit;
    // What a bundle that ends here leaves, and what lk reconcile --apply does about it: it
    // marks the tasks, deletes a review branch only with branches.deleteMerged (7.2), and
    // knows nothing of refs/wip.
    const stays = `their review branches stay on origin (lk reconcile --apply deletes them only with branches.deleteMerged, once the base branch holds them)${ref ? `, and so does ${ref}, which nothing deletes: git push origin :${ref} does` : ""}`;
    for (const id of ids) {
      const unless = `the bundle ${short(commit)} is on ${work} without these tasks marked landed: ${ids.slice(ids.indexOf(id)).join(", ")}; lk reconcile --apply marks them; ${stays}`;
      storeWrite(`mark ${id} landed`, unless, () =>
        markDone(ctx.store, id, ctx.actor, { landed: true, commits: `${from}..${commit}`, note: `bundle ${short(commit)} of ${ids.length} task(s)`, user: ctx.machine.user }),
      );
      out.landed.push(id);
      const dropped = gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd });
      if (dropped.code !== 0) out.warnings.push(`could not delete origin/review/${id}: ${dropped.stderr.trim()}`);
    }
    // After the tasks: a bundle that ends between the two leaves a ref, not tasks in review.
    drop();
    const after = ctx.machine.profile?.bundle?.after ?? [];
    const main = mainCheckout(project);
    if (after.length && main === null) out.warnings.push(`bundle.after: skipped, the project has no main checkout (${project.root} is the workspace folder)`);
    if (after.length && main !== null) {
      const began = Date.now();
      track.log(`after start: ${ids.join(", ")}`);
      track.now("bundle after:", ids);
      let failure = null;
      for (const line of after) {
        try {
          runCommands([line], main, ctx.lane.name, work, heavyOf(ctx));
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          failure = e.message;
          out.warnings.push(`bundle.after: ${failure}`);
          break;
        }
      }
      track.log(failure === null ? `after done in ${seconds(began)}` : `after failed in ${seconds(began)}: ${failure}`);
    }
    return out;
  } catch (e) {
    track.log(`stopped: ${String(e?.message ?? e).split("\n")[0]}`);
    throw e;
  } finally {
    track.end();
    gitTry(["merge", "--abort"], { cwd });
    gitTry(["reset", "--quiet", "--hard"], { cwd });
    if (shaOf(cwd, `refs/remotes/origin/${work}`) !== null) gitTry(["checkout", "--quiet", "-B", `lane/${ctx.lane.name}`, `origin/${work}`], { cwd });
    release();
  }
}
