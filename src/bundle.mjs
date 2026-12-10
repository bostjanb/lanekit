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
//   { from, commit, drop }
// commit is the bundle commit that was pushed and from the tip it is built on; drop() deletes
// what this bundle kept under refs/wip, for the caller to run when the tasks are marked.
// A work branch that gained commits since `start` gets the bundle built again on its new tip
// with `seal(tip)`, which is gated with `gate(commands)`, at most bundle.maxPushRetries
// times. The latest gated commit is kept under refs/wip on origin from here until drop(),
// and every refusal says where it is.
function pushGated(ctx, cwd, out, { start, commit, seal, gate }) {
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
      return;
    }
    if (kept) drop(kept.ref);
    kept = { ref, sha: head };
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
    if (out.moved.length >= maxRetries) {
      throw stopped(line, `this bundle was built again on a new tip ${out.moved.length} time(s) and bundle.maxPushRetries is ${maxRetries}, so nothing was pushed and no task was touched`);
    }
    const next = seal(tip);
    if (next.conflict) {
      throw stopped(line, `merging the tasks of the bundle into the new tip conflicts in ${next.conflict}, so nothing was pushed and no task was touched`);
    }
    const which = own.length ? "incoming" : "full";
    out.incomingGates += 1;
    const failure = withIncoming(m.files, () => gate(own.length ? own : project.gate));
    if (failure !== null) {
      throw stopped(line, `lk built the bundle again on the new tip, and the ${which} gate is red there (${failure}), so nothing was pushed and no task was sent back: the tasks of the bundle passed the gate before ${work} moved`);
    }
    head = next.commit;
    seen = tip;
    out.moved.push({ refused, commits: m.commits, authors: m.authors, files: m.files.length, tip, commit: head, gate: which });
    keep();
  }
  return { from: seen, commit: head, drop: () => kept && drop(kept.ref) };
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
  const release = takeLandLock(ctx.home, project.project);
  const out = { commit: null, landed: [], sentBack: [], left: [], gates: 0, incomingGates: 0, moved: [], warnings: [] };
  // Only a gate after a move has the incoming files: a value lk itself was started with
  // must not reach the first gate.
  delete process.env[INCOMING_ENV];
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
    const { from, commit, drop } = pushGated(ctx, cwd, out, { start, commit: first.commit, seal, gate });
    out.commit = commit;
    for (const id of ids) {
      markDone(ctx.store, id, ctx.actor, { landed: true, commits: `${from}..${commit}`, note: `bundle ${short(commit)} of ${ids.length} task(s)`, user: ctx.machine.user });
      out.landed.push(id);
      const dropped = gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd });
      if (dropped.code !== 0) out.warnings.push(`could not delete origin/review/${id}: ${dropped.stderr.trim()}`);
    }
    // After the tasks: a bundle that ends between the two leaves a ref, not tasks in review.
    drop();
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
