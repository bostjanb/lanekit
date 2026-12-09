import fs from "node:fs";
import path from "node:path";
import { mainCheckout } from "./config.mjs";
import { Refused } from "./errors.mjs";
import { git, gitTry } from "./git.mjs";
import { heavyOf } from "./heavy.mjs";
import { asList, isResolved } from "./items.mjs";
import { appendLog, runFiles } from "./journal.mjs";
import { takeLock } from "./lock.mjs";
import { hasPassed } from "./precheck.mjs";
import { runCommands } from "./shell.mjs";
import { markDone } from "./commands/done.mjs";
import { reopen } from "./commands/reject.mjs";

export const DEFAULTS = { min: 3, maxGates: 4 };
const REVIEW = "refs/remotes/origin/review/";
const lines = (text) => text.split("\n").filter(Boolean);
const short = (sha) => sha.slice(0, 7);

// What a running bundle does now, for the worker's heartbeat and lk status:
// runs/<project>/<lane>.bundle.json, { pid, activity, ids, since }, gone when the bundle ends.
export const nowFile = (home, project, lane) => path.join(runFiles(home, project, lane).dir, `${lane}.bundle.json`);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// The record of a bundle that runs in the lane, or null; one left by a dead process is null.
export function bundleNow(home, project, lane) {
  try {
    const json = JSON.parse(fs.readFileSync(nowFile(home, project, lane), "utf8"));
    return typeof json?.activity === "string" && Number.isInteger(json.pid) && alive(json.pid) ? json : null;
  } catch {
    return null;
  }
}

// The lane log and the record of what the bundle does now (SPEC 7.3).
function tracker(ctx) {
  const files = runFiles(ctx.home, ctx.project.project, ctx.lane.name);
  const file = nowFile(ctx.home, ctx.project.project, ctx.lane.name);
  fs.mkdirSync(files.dir, { recursive: true });
  return {
    log: (message) => appendLog(files.log, `${new Date().toISOString()} bundle ${message}`),
    now: (activity, ids) => {
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, activity, ids, since: new Date().toISOString() })}\n`);
      fs.renameSync(tmp, file);
    },
    end: () => fs.rmSync(file, { force: true }),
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

// Bundle merges run with --no-verify: they are lanekit's own commits, and a repository
// commit-msg hook (commitlint) would refuse "merge <id>: <title>" and stop the merge.
function conflicted(cwd, stderr = "") {
  const files = lines(git(["diff", "--name-only", "--diff-filter=U"], { cwd }));
  gitTry(["merge", "--abort"], { cwd });
  gitTry(["reset", "--quiet", "--hard"], { cwd });
  if (files.length) return files.join(", ");
  const why = stderr.trim().split("\n").filter(Boolean).slice(-3).join(" / ");
  return `no file (git: ${why || "unknown error"})`;
}

// One bundle (SPEC 7.3), in the clean checkout `cwd` of lane `ctx.lane`. Returns
//   { commit, landed: [id], sentBack: [{ id, why }], left: [{ id, why }], gates, warnings }
// commit is null when nothing reached the work branch.
export function bundle(ctx, cwd, { plan = null } = {}) {
  const { project } = ctx;
  const work = project.landBranch;
  const base = project.integrationBranch;
  const maxGates = project.bundle?.maxGates ?? DEFAULTS.maxGates;
  const track = tracker(ctx);
  const release = takeLock(ctx.home, "land.lock", "landing");
  const out = { commit: null, landed: [], sentBack: [], left: [], gates: 0, warnings: [] };
  const names = (recs) => recs.map((r) => r.stem).join(", ");
  try {
    git(["fetch", "--quiet", "--prune", "origin"], { cwd });
    const { start, tips, ready, waiting } = survey(ctx, cwd, plan);
    out.left.push(...waiting);
    if (!ready.length) return out;
    track.log(`start on ${work} ${short(start)}: ${names(ready)}${waiting.length ? `; ${waiting.length} task(s) wait` : ""}`);
    track.now(`bundle merging ${names(ready)}`, ready.map((r) => r.stem));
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
      const warn = reopen(ctx, cwd, rec.stem, why);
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
    const gate = (label, ids) => {
      const from = Date.now();
      track.log(`${label} start: ${ids.join(", ") || "no task"}`);
      track.now(`bundle ${label}${ids.length ? `: ${ids.join(", ")}` : ""}`, ids);
      try {
        runCommands(project.gate, cwd, ctx.lane.name, work, heavyOf(ctx));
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
    git(["checkout", "--quiet", "--detach", start], { cwd });
    git(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `bundle: ${ids.join(", ")}`, tip], { cwd });
    const commit = git(["rev-parse", "HEAD"], { cwd }).trim();
    const pushed = gitTry(["push", "origin", `HEAD:refs/heads/${work}`], { cwd });
    if (pushed.code !== 0) throw new Refused(`the push of the bundle to ${work} failed, so no task landed: ${pushed.stderr.trim()}\nrun lk bundle again`);
    track.log(`pushed ${short(commit)} to ${work}: ${ids.join(", ")} after ${out.gates} gate run(s)`);
    out.commit = commit;
    for (const id of ids) {
      markDone(ctx.store, id, ctx.actor, { landed: true, commits: `${start}..${commit}`, note: `bundle ${short(commit)} of ${ids.length} task(s)`, user: ctx.machine.user });
      out.landed.push(id);
      const dropped = gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd });
      if (dropped.code !== 0) out.warnings.push(`could not delete origin/review/${id}: ${dropped.stderr.trim()}`);
    }
    const after = ctx.machine.profile?.bundle?.after ?? [];
    const main = mainCheckout(project);
    if (after.length && main === null) out.warnings.push(`bundle.after: skipped, the project has no main checkout (${project.root} is the workspace folder)`);
    for (const line of main === null ? [] : after) {
      try {
        runCommands([line], main, ctx.lane.name, work, heavyOf(ctx));
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        out.warnings.push(`bundle.after: ${e.message}`);
        break;
      }
    }
    return out;
  } catch (e) {
    track.log(`stopped: ${e.message.split("\n")[0]}`);
    throw e;
  } finally {
    track.end();
    gitTry(["merge", "--abort"], { cwd });
    gitTry(["reset", "--quiet", "--hard"], { cwd });
    if (shaOf(cwd, `refs/remotes/origin/${work}`) !== null) gitTry(["checkout", "--quiet", "-B", `lane/${ctx.lane.name}`, `origin/${work}`], { cwd });
    release();
  }
}
