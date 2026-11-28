import { brokenStacks, CLAIM_STALE_HOURS, gapClosures, holders, legacyStamps, longSummaries, REVIEW_STALE_HOURS, staleReviews, SUMMARY_LIMIT, waitingWithoutBlockers } from "../hygiene.mjs";
import { missingBranches } from "../hints.mjs";
import { findDefects } from "../items.mjs";
import { resolveTargets } from "../merged.mjs";
import { profileDefects } from "../profile.mjs";
import { collisions, handEdit } from "../workspace.mjs";
import { checkout } from "./reconcile.mjs";

export const meta = {
  usage: "lk check",
  summary: "Validate the whole store; warn about stale claims and reviews",
  mode: "read",
  lenient: true,
  options: {},
};

export function warnings(state, now = new Date()) {
  const out = [];
  for (const h of holders(state, now).filter((x) => x.stale)) {
    out.push(`claim older than ${CLAIM_STALE_HOURS}h: ${h.id} (${h.actor})`);
  }
  for (const h of staleReviews(state, now)) out.push(`review older than ${REVIEW_STALE_HOURS}h: ${h.id} (${h.actor})`);
  for (const r of waitingWithoutBlockers(state)) out.push(`${r.stem} has all dependencies resolved but still waits on ${r.fm.waits_on}`);
  for (const s of brokenStacks(state)) out.push(`${s.id} is stacked on ${s.base}, which was ${s.why}`);
  out.push(...legacyStamps(state), ...gapClosures(state));
  for (const s of longSummaries(state)) out.push(`${s.id} has a summary of ${s.length} characters (over ${SUMMARY_LIMIT}): keep the first sentence and move the rest to lk note`);
  return out;
}

// What the settings and the remote say: a branch that origin lacks (from the refs of the
// last fetch), names that cannot both exist, a lanekit.json that is no longer read, and
// store settings changed by hand.
export function settingsWarnings(ctx) {
  const { project, store } = ctx;
  const out = [];
  const { landBranch, integrationBranch } = project;
  try {
    const { missing } = resolveTargets(checkout(ctx), [landBranch, integrationBranch]);
    for (const m of missingBranches(project, missing)) out.push(`${m.key} ${m.branch} is not on origin`);
  } catch {
    // without a checkout of the project there is no remote to ask
  }
  for (const [a, b] of collisions([landBranch, integrationBranch, project.store.branch])) {
    out.push(`the branch names ${a} and ${b} cannot both exist in one repository: git keeps ${b} in a folder named ${a}`);
  }
  if (project.source === "store") {
    if (project.file.endsWith("lanekit.json")) out.push(`${project.file} is no longer read, the store holds the settings: remove it`);
    const subject = handEdit(store.dir);
    if (subject !== null) out.push(`config/project.json was last changed by "${subject}", not by lk config set`);
  }
  return out;
}

export function run(ctx) {
  const defects = [...findDefects(ctx.state).map((d) => d.msg), ...profileDefects(ctx.store.dir, ctx.project)];
  const warn = [...warnings(ctx.state), ...settingsWarnings(ctx)];
  const lines = defects.length ? [...defects, `${defects.length} defect(s)`] : ["ok"];
  return {
    text: [...lines, ...warn.map((w) => `warning: ${w}`)].join("\n"),
    json: { ok: defects.length === 0, defects, warnings: warn },
    exit: defects.length ? 1 : 0,
  };
}
