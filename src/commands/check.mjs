import { brokenStacks, CLAIM_STALE_HOURS, gapClosures, holders, legacyStamps, longSummaries, REVIEW_STALE_HOURS, staleReviews, SUMMARY_LIMIT, waitingWithoutBlockers } from "../hygiene.mjs";
import { findDefects } from "../items.mjs";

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

export function run(ctx) {
  const defects = findDefects(ctx.state).map((d) => d.msg);
  const warn = warnings(ctx.state);
  const lines = defects.length ? [...defects, `${defects.length} defect(s)`] : ["ok"];
  return {
    text: [...lines, ...warn.map((w) => `warning: ${w}`)].join("\n"),
    json: { ok: defects.length === 0, defects, warnings: warn },
    exit: defects.length ? 1 : 0,
  };
}
