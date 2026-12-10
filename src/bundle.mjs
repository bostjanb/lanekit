import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mainCheckout } from "./config.mjs";
import { Refused } from "./errors.mjs";
import { git, gitTry } from "./git.mjs";
import { heavyOf } from "./heavy.mjs";
import { asList, isResolved } from "./items.mjs";
import { takeLandLock } from "./lock.mjs";
import { hasPassed } from "./precheck.mjs";
import { runCommands } from "./shell.mjs";
import { markDone } from "./commands/done.mjs";
import { reopen } from "./commands/reject.mjs";

export const DEFAULTS = { min: 3, maxGates: 4, maxPushRetries: 3 };
// Names the file that lists the incoming files, one path per line, for a gate that runs
// after the work branch moved (SPEC 7.3).
export const INCOMING_ENV = "LANEKIT_INCOMING_FILES";
const AUTHORS_SHOWN = 3;
const REVIEW = "refs/remotes/origin/review/";
const lines = (text) => text.split("\n").filter(Boolean);
const short = (sha) => sha.slice(0, 7);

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
// -z keeps a file name as it is; without it git quotes a name that is not ASCII.
function incoming(cwd, from, to) {
  return {
    commits: Number(git(["rev-list", "--count", `${from}..${to}`], { cwd }).trim()),
    authors: [...new Set(lines(git(["log", "--format=%an", `${from}..${to}`], { cwd })))],
    files: git(["diff", "--name-only", "-z", from, to], { cwd }).split("\0").filter(Boolean),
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
// of the work branch, and returns once the work branch has it. The commit is kept under
// refs/wip on origin from here until that push, and every refusal names the ref. A work
// branch that moved since `start` is merged into the commit and gated again with
// `gate(commands)`, at most bundle.maxPushRetries times.
function pushGated(ctx, cwd, out, { start, commit, gate }) {
  const { project } = ctx;
  const work = project.landBranch;
  const maxRetries = project.bundle?.maxPushRetries ?? DEFAULTS.maxPushRetries;
  const own = project.bundle?.incomingGate ?? [];
  const ref = `refs/wip/${ctx.machine.machine}/${ctx.lane.name}/bundle-${short(commit)}`;
  let head = commit;
  let seen = start;
  let saved = false;
  let unsaved = "";
  const keep = () => {
    const r = gitTry(["push", "--force", "origin", `${head}:${ref}`], { cwd });
    saved ||= r.code === 0;
    unsaved = gitWords(r.stderr);
  };
  const kept = () => (saved ? `the gated commit is kept at ${ref} on origin` : `the gated commit ${short(head)} is only in the reflog of lane ${ctx.lane.name}, as writing ${ref} to origin failed (${unsaved})`);
  const stopped = (m, why) => new Refused(`${movedLine(work, m)}; ${why}; ${kept()}: land it by hand, or run lk bundle again`);
  const failed = (what, stderr) => new Refused(`${what}, so no task landed; ${kept()}: ${stderr.trim()}\nrun lk bundle again`);
  // What the work branch gained since the head was built, or null. A tip the head already
  // has, such as that of a branch that went back, brings nothing to merge or to gate.
  const look = (refused) => {
    const fetched = gitTry(["fetch", "--quiet", "origin", `+refs/heads/${work}:refs/remotes/origin/${work}`], { cwd });
    if (fetched.code !== 0) throw failed(`the fetch of ${work} before the push of the bundle failed`, fetched.stderr);
    const tip = shaOf(cwd, `refs/remotes/origin/${work}`);
    if (tip === seen || gitTry(["merge-base", "--is-ancestor", tip, head], { cwd }).code === 0) return null;
    return { refused, tip, ...incoming(cwd, seen, tip) };
  };

  keep();
  for (;;) {
    let m = look(false);
    if (m === null) {
      const pushed = gitTry(["push", "origin", `${head}:refs/heads/${work}`], { cwd });
      if (pushed.code === 0) break;
      m = look(true);
      if (m === null) throw failed(`the push of the bundle to ${work} failed`, pushed.stderr);
    }
    if (out.moved.length >= maxRetries) {
      throw stopped(m, `this bundle merged ${work} ${out.moved.length} time(s) and bundle.maxPushRetries is ${maxRetries}, so nothing was pushed and no task was touched`);
    }
    git(["checkout", "--quiet", "--detach", head], { cwd });
    const merged = gitTry(["merge", "--no-edit", "--no-verify", "-m", `merge ${work} into bundle ${short(commit)}`, m.tip], { cwd });
    if (merged.code !== 0) {
      throw stopped(m, `merging it into the gated bundle conflicts in ${conflicted(cwd, merged.stderr)}, so nothing was pushed and no task was touched`);
    }
    const which = own.length ? "incoming" : "full";
    out.incomingGates += 1;
    const failure = withIncoming(m.files, () => gate(own.length ? own : project.gate));
    if (failure !== null) {
      throw stopped(m, `lk merged it, and the ${which} gate is red with it (${failure}), so nothing was pushed and no task was sent back: the tasks of the bundle passed the gate before ${work} moved`);
    }
    head = git(["rev-parse", "HEAD"], { cwd }).trim();
    seen = m.tip;
    out.moved.push({ refused: m.refused, commits: m.commits, authors: m.authors, files: m.files.length, tip: m.tip, merge: head, gate: which });
    keep();
  }
  if (!saved) return;
  const dropped = gitTry(["push", "origin", `:${ref}`], { cwd });
  if (dropped.code !== 0) out.warnings.push(`could not delete ${ref} on origin: ${dropped.stderr.trim()}`);
}

// One bundle (SPEC 7.3), in the clean checkout `cwd` of lane `ctx.lane`. Returns
//   { commit, landed: [id], sentBack: [{ id, why }], left: [{ id, why }], gates, incomingGates, moved, warnings }
// commit is null when nothing reached the work branch. moved has one entry for each time the
// work branch moved under the bundle and was merged in:
//   { refused, commits, authors: [name], files, tip, merge, gate: "incoming" | "full" }
export function bundle(ctx, cwd, { plan = null } = {}) {
  const { project } = ctx;
  const work = project.landBranch;
  const base = project.integrationBranch;
  const maxGates = project.bundle?.maxGates ?? DEFAULTS.maxGates;
  const release = takeLandLock(ctx.home, project.project);
  const out = { commit: null, landed: [], sentBack: [], left: [], gates: 0, incomingGates: 0, moved: [], warnings: [] };
  try {
    git(["fetch", "--quiet", "--prune", "origin"], { cwd });
    const { start, tips, ready, waiting } = survey(ctx, cwd, plan);
    out.left.push(...waiting);
    if (!ready.length) return out;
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
    };
    const leave = (rec, why) => {
      gone.add(rec.stem);
      out.left.push({ id: rec.stem, why });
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
        else merged.push(rec);
      }
      return { tip: git(["rev-parse", "HEAD"], { cwd }).trim(), merged };
    };

    const accepted = [];
    const red = new Map();
    let rootGreen = null;
    const gate = (commands = project.gate) => {
      try {
        runCommands(commands, cwd, ctx.lane.name, work, heavyOf(ctx));
        return null;
      } catch (e) {
        if (e instanceof Refused) return e.message;
        throw e;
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
        failure = gate();
        if (failure === null) {
          accepted.push(...merged);
          return tip;
        }
        red.set(key, failure);
      }
      if (merged.length > 1) {
        const half = Math.ceil(merged.length / 2);
        return settle(settle(from, merged.slice(0, half)), merged.slice(half));
      }
      if (!accepted.length && rootGreen === null) {
        git(["checkout", "--quiet", "--detach", root], { cwd });
        rootGreen = gate() === null;
        if (!rootGreen) throw new Refused(`the gate fails on ${work}${root === start ? "" : ` with ${base} merged in`}, without any task of the bundle; nothing was pushed. Fix ${work} first`);
      }
      sendBack(merged[0], `the gate failed with ${merged[0].stem} merged into ${work}${accepted.length ? ` after ${accepted.map((r) => r.stem).join(", ")}` : ""}; ${failure ?? "see the gate output of the bundle"}`);
      return from;
    };
    const tip = settle(root, ready.filter((r) => !gone.has(r.stem)));
    if (!accepted.length) return out;

    const ids = accepted.map((r) => r.stem);
    git(["checkout", "--quiet", "--detach", start], { cwd });
    git(["merge", "--no-ff", "--no-edit", "--no-verify", "-m", `bundle: ${ids.join(", ")}`, tip], { cwd });
    const commit = git(["rev-parse", "HEAD"], { cwd }).trim();
    pushGated(ctx, cwd, out, { start, commit, gate });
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
  } finally {
    gitTry(["merge", "--abort"], { cwd });
    gitTry(["reset", "--quiet", "--hard"], { cwd });
    if (shaOf(cwd, `refs/remotes/origin/${work}`) !== null) gitTry(["checkout", "--quiet", "-B", `lane/${ctx.lane.name}`, `origin/${work}`], { cwd });
    release();
  }
}
