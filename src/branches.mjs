import { git, gitTry } from "./git.mjs";
import { ago, plural } from "./term.mjs";

const BUNDLE = "bundle: ";
const REVIEW = "refs/remotes/origin/review/";

// How far the work branch is ahead of the base branch, from the first-parent line of
// origin/<base>..origin/<work>: the bundles on it (SPEC 7.3), the tasks they name, the
// commits landed without a bundle, and the age of the oldest. Null when a branch is missing.
export function workAhead(cwd, base, work, now = Date.now()) {
  if (!base || !work || base === work) return null;
  const r = gitTry(["log", "--first-parent", "--format=%cI%x09%s", `origin/${base}..origin/${work}`], { cwd });
  if (r.code !== 0) return null;
  const rows = r.stdout.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const bundles = rows.filter(([, subject]) => subject.startsWith(BUNDLE));
  const tasks = bundles.reduce((n, [, subject]) => n + subject.slice(BUNDLE.length).split(",").filter((id) => id.trim()).length, 0);
  const oldest = rows.length ? Date.parse(rows[rows.length - 1][0]) : NaN;
  return {
    commits: rows.length,
    bundles: bundles.length,
    tasks,
    direct: rows.length - bundles.length,
    oldestMs: Number.isFinite(oldest) ? Math.max(0, now - oldest) : null,
  };
}

// "next is 24 tasks in 3 bundles ahead of dev, oldest 2d"; null when no bundle is ahead.
export function aheadLine(work, base, a) {
  if (a === null || a.bundles === 0) return null;
  const direct = a.direct ? ` and ${plural(a.direct, "commit")} landed without one` : "";
  return `${work} is ${plural(a.tasks, "task")} in ${plural(a.bundles, "bundle")}${direct} ahead of ${base}${a.oldestMs === null ? "" : `, oldest ${ago(a.oldestMs)}`}`;
}

// Cleaning needs the base branch to be named, not guessed from the remote or an old key.
export function cleanupOn(project) {
  return project.branches?.deleteMerged && project.branchKeys.base === "branches.base" && Boolean(project.integrationBranch);
}

// The review branches of landed tasks that origin/<base> holds. With `branches.archiveTags`
// a tag `archive/<id>` is pushed at the tip first, and a branch whose tag cannot be pushed
// stays. Only called after a fetch.
export function cleanMerged(project, state, cwd) {
  const out = { deleted: [], warnings: [] };
  if (!cleanupOn(project)) return out;
  const base = `refs/remotes/origin/${project.integrationBranch}`;
  const tips = git(["for-each-ref", "--format=%(refname) %(objectname)", REVIEW], { cwd }).split("\n").filter(Boolean);
  for (const line of tips) {
    const [ref, sha] = line.split(" ");
    const id = ref.slice(REVIEW.length);
    if (state.byId.get(id)?.fm.state !== "landed") continue;
    if (gitTry(["merge-base", "--is-ancestor", sha, base], { cwd }).code !== 0) continue;
    if (project.branches.archiveTags) {
      const tagged = gitTry(["push", "origin", `${sha}:refs/tags/archive/${id}`], { cwd });
      if (tagged.code !== 0) {
        out.warnings.push(`kept origin/review/${id}: could not push the tag archive/${id}: ${tagged.stderr.trim()}`);
        continue;
      }
    }
    const dropped = gitTry(["push", "origin", `:refs/heads/review/${id}`], { cwd });
    if (dropped.code === 0) out.deleted.push(id);
    else out.warnings.push(`could not delete origin/review/${id}: ${dropped.stderr.trim()}`);
  }
  return out;
}
