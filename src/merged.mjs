import { git, gitTry } from "./git.mjs";

// Strongest first: across several targets a task takes its strongest verdict.
export const VERDICTS = ["merged", "partly merged", "candidate", "no evidence"];

// The run-record actor of a landing that reconcile made from this evidence. It is not a lane.
export const RECONCILE_ACTOR = "reconcile";

const REMOTE = "refs/remotes/origin/";
const SHA = /^[0-9a-f]{7,40}$/;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lines = (text) => text.split("\n").filter(Boolean);

// The tips named by commits= in the review run records: `last` is the one of the last
// review record (null when that record names none), `older` the earlier ones, oldest first.
// Only a hexadecimal commit name counts; a symbolic name would resolve differently in
// every checkout.
export function recordedTips(body) {
  const m = /^## Runs[ \t]*$/m.exec(body ?? "");
  if (!m) return { last: null, older: [] };
  const rest = body.slice(m.index + m[0].length);
  const next = /^## /m.exec(rest);
  const tips = [];
  for (const line of (next ? rest.slice(0, next.index) : rest).split("\n")) {
    const r = /^- \S+ \S+ review(?: commits=(\S+))?(?: |$)/.exec(line);
    if (!r) continue;
    const tip = r[1]?.split(/\.{2,3}/).at(-1);
    tips.push(tip !== undefined && SHA.test(tip) ? tip : null);
  }
  const last = tips.at(-1) ?? null;
  return { last, older: [...new Set(tips.slice(0, -1).filter((t) => t !== null && t !== last))] };
}

// The verdict of one task against one target, from facts alone:
//   branch     tip of the task's review branch, null when it does not exist
//   branchIn   that tip is an ancestor of the target
//   last       tip recorded by the last review run record; lastIn: it is in the target
//   olderIn    earlier recorded tips that are in the target, oldest first
//   commits    target commits whose subject names the task, newest first: [{ sha, subject }]
//   branches   branches named <review branch>-* that are in the target: [{ name, sha }]
// A subject or a branch name alone never gives more than `candidate`.
export function judge({ branch = null, branchIn = false, last = null, lastIn = false, olderIn = [], commits = [], branches = [] }) {
  if (branch !== null && branchIn) return { verdict: "merged", rule: "branch", tip: branch };
  if (last !== null && lastIn) return { verdict: branch === null ? "merged" : "partly merged", rule: "recorded", tip: last };
  if (olderIn.length) return { verdict: "partly merged", rule: "older", tip: olderIn.at(-1) };
  if (branches.length) return { verdict: "candidate", rule: "renamed", tip: branches[0].sha };
  if (commits.length) return { verdict: "candidate", rule: "subject", tip: commits[0].sha };
  return { verdict: "no evidence", rule: null, tip: null };
}

// The branches among `branches` that exist as origin/<branch> in the checkout, in order
// and once each, and the ones that do not. Reads local refs only: the caller fetches.
export function resolveTargets(cwd, branches) {
  const targets = [];
  const missing = [];
  for (const branch of new Set(branches.filter((b) => typeof b === "string" && b !== ""))) {
    const r = gitTry(["rev-parse", "--verify", "-q", `${REMOTE}${branch}^{commit}`], { cwd });
    if (r.code === 0) targets.push({ branch, ref: `${REMOTE}${branch}`, sha: r.stdout.trim() });
    else missing.push(branch);
  }
  return { targets, missing };
}

function refsUnder(cwd, prefix, merged = null) {
  const base = `${REMOTE}${prefix}`;
  const args = ["for-each-ref", "--format=%(objectname) %(refname)", ...(merged ? [`--merged=${merged}`] : []), base];
  return new Map(lines(git(args, { cwd })).map((l) => [l.slice(l.indexOf(" ") + 1 + base.length), l.slice(0, l.indexOf(" "))]));
}

// What one target knows; each part is read from git once, when first asked for.
function reader(cwd, target, prefix, wanted) {
  const cache = {};
  const once = (key, make) => (cache[key] ??= make());
  const ancestors = new Map();
  return {
    merged: () => once("merged", () => refsUnder(cwd, prefix, target.ref)),
    has(sha) {
      if (!ancestors.has(sha)) ancestors.set(sha, gitTry(["merge-base", "--is-ancestor", sha, target.ref], { cwd }).code === 0);
      return ancestors.get(sha);
    },
    // Commits of the target whose subject ends "(<id>)" or names <prefix><id>, per id, newest first.
    named: () =>
      once("named", () => {
        const byId = new Map();
        const branch = new RegExp(`${escape(prefix)}([A-Za-z0-9]+-\\d+)`, "g");
        for (const line of lines(git(["log", "--format=%H%x09%s", target.ref], { cwd }))) {
          const sha = line.slice(0, line.indexOf("\t"));
          const subject = line.slice(line.indexOf("\t") + 1);
          const ids = new Set([...subject.matchAll(branch)].map((m) => m[1]));
          const tail = /\(([^()\s]+)\)$/.exec(subject.trimEnd());
          if (tail) ids.add(tail[1]);
          for (const id of ids) {
            if (!wanted.has(id)) continue;
            if (!byId.has(id)) byId.set(id, []);
            byId.get(id).push({ sha, subject });
          }
        }
        return byId;
      }),
    outside(sha) {
      const r = gitTry(["rev-list", "--count", `${target.ref}..${sha}`], { cwd });
      return r.code === 0 ? Number(r.stdout) : null;
    },
    // The first commit on the target's first-parent line that contains the tip, and its
    // committer time: the tip itself when it sits on that line, else the merge that brought it in.
    landing(tip) {
      const line = once("line", () => new Map(lines(git(["log", "--first-parent", "--format=%H %cI", target.ref], { cwd })).map((l, i) => [l.slice(0, 40), { index: i, at: l.slice(41) }])));
      let commit = tip;
      if (!line.has(tip)) {
        commit = null;
        for (const sha of lines(git(["rev-list", "--ancestry-path", `${tip}..${target.ref}`], { cwd }))) {
          if (line.has(sha) && (commit === null || line.get(sha).index > line.get(commit).index)) commit = sha;
        }
      }
      return commit === null ? null : { commit, at: line.get(commit).at };
    },
  };
}

// One verdict per task in review, in the order given, against the targets of resolveTargets.
// Records in any other state are left out: reconcile never touches them. Reads the local
// refs and objects only.
//   { id, verdict, rule, target, tip, branch, outside, commits, branches, landed }
// target is the branch the verdict holds for (null without evidence); tip the full name of
// the evidence commit; outside the count of commits of the review branch (or of the last
// recorded tip) that the target lacks, when the work is not merged; landed { commit, at }
// for `merged` and `candidate`.
export function mergeVerdicts(cwd, records, targets, { prefix = "review/" } = {}) {
  const tasks = records.filter((r) => r.fm.kind === "task" && r.fm.state === "review");
  if (!tasks.length) return [];
  const wanted = new Set(tasks.map((t) => t.stem));
  const refs = targets.length ? refsUnder(cwd, prefix) : new Map();
  const readers = targets.map((target) => ({ target, read: reader(cwd, target, prefix, wanted) }));
  const full = new Map();
  const resolve = (sha) => {
    if (sha === null) return null;
    if (!full.has(sha)) {
      const r = gitTry(["rev-parse", "--verify", "-q", `${sha}^{commit}`], { cwd });
      full.set(sha, r.code === 0 ? r.stdout.trim() : null);
    }
    return full.get(sha);
  };
  return tasks.map((task) => {
    const id = task.stem;
    const branch = refs.get(id) ?? null;
    const recorded = recordedTips(task.body);
    const last = resolve(recorded.last);
    const older = recorded.older.map(resolve).filter((s) => s !== null && s !== last);
    let best = null;
    for (const { target, read } of readers) {
      const facts = { branch, branchIn: branch !== null && read.merged().has(id), last, lastIn: false, olderIn: [], commits: [], branches: [] };
      if (!facts.branchIn) {
        facts.lastIn = last !== null && read.has(last);
        if (!facts.lastIn) facts.olderIn = older.filter((s) => read.has(s));
        if (!facts.lastIn && !facts.olderIn.length) {
          facts.commits = read.named().get(id) ?? [];
          facts.branches = [...read.merged()].filter(([name]) => name.startsWith(`${id}-`)).map(([name, sha]) => ({ name: `${prefix}${name}`, sha }));
        }
      }
      const found = judge(facts);
      if (best !== null && VERDICTS.indexOf(found.verdict) >= VERDICTS.indexOf(best.verdict)) continue;
      const open = found.verdict !== "merged" ? (branch ?? last) : null;
      best = {
        id,
        ...found,
        target: found.verdict === "no evidence" ? null : target.branch,
        branch,
        outside: open === null ? null : read.outside(open),
        commits: facts.commits,
        branches: facts.branches,
        landed: found.verdict === "merged" || found.verdict === "candidate" ? read.landing(found.tip) : null,
      };
    }
    return best ?? { id, ...judge({}), target: null, branch, outside: null, commits: [], branches: [], landed: null };
  });
}
