import { asList, isResolved, lastLogLine } from "./items.mjs";
import { facts } from "./result.mjs";
import { agentOf, legacyStamp } from "./tiers.mjs";

const HOUR = 3600000;
export const CLAIM_STALE_HOURS = 24;
export const REVIEW_STALE_HOURS = 48;

export const SUMMARY_LIMIT = 300;

// Items whose summary is long: progress belongs in ## Log (lk note), not in the summary.
export function longSummaries(state) {
  return state.records
    .filter((r) => typeof r.fm.summary === "string" && [...r.fm.summary].length > SUMMARY_LIMIT)
    .map((r) => ({ id: r.stem, length: [...r.fm.summary].length }));
}

export function holders(state, now = new Date()) {
  return state.records
    .filter((r) => r.fm.kind === "task" && ["claimed", "review"].includes(r.fm.state) && r.fm.claimed_by)
    .map((r) => {
      const at = Date.parse(r.fm.claimed_at ?? "");
      const ageMs = Number.isFinite(at) ? Math.max(0, now.getTime() - at) : null;
      return { actor: r.fm.claimed_by, id: r.stem, title: r.fm.title, state: r.fm.state, claimedAt: r.fm.claimed_at ?? null, stackedOn: asList(r.fm.stacked_on), lastLog: lastLogLine(r.body), result: r.fm.state === "review" ? { ...needsAttention(state, r, now).facts, needs: needsAttention(state, r, now).needs } : null, ageMs, stale: r.fm.state === "claimed" && ageMs !== null && ageMs > CLAIM_STALE_HOURS * HOUR };
    })
    .sort((a, b) => a.actor.localeCompare(b.actor) || a.id.localeCompare(b.id));
}

export const NEEDS_TEXT = { red: "red result", "open-questions": "open questions", unverified: "unverified", "no-result": "no structured result", "stale-review": "stale review" };

export function needsAttention(state, rec, now = new Date()) {
  const f = facts(state, rec);
  const needs = [];
  if (f.red) needs.push("red");
  if (f.openQuestions) needs.push("open-questions");
  if (f.unverified) needs.push("unverified");
  if (!f.structured && rec.fm.state === "review") needs.push("no-result");
  const at = Date.parse(rec.fm.review_at ?? rec.fm.claimed_at ?? "");
  if (rec.fm.state === "review" && Number.isFinite(at) && now.getTime() - at > REVIEW_STALE_HOURS * HOUR) needs.push("stale-review");
  return { facts: f, needs };
}

export function staleReviews(state, now = new Date()) {
  return holders(state, now).filter((h) => h.state === "review" && h.ageMs !== null && h.ageMs > REVIEW_STALE_HOURS * HOUR);
}

export function waitingWithoutBlockers(state) {
  return state.records.filter(
    (r) =>
      r.fm.kind === "task" &&
      r.fm.state === "open" &&
      r.fm.waits_on &&
      asList(r.fm.depends_on).length > 0 &&
      asList(r.fm.depends_on).every((d) => isResolved(state, d)),
  );
}

export function brokenStacks(state) {
  const problems = [];
  for (const r of state.records) {
    if (r.fm.kind !== "task" || ["landed", "dropped"].includes(r.fm.state)) continue;
    for (const base of asList(r.fm.stacked_on)) {
      const b = state.byId.get(base);
      if (!b || b.fm.state === "dropped" || b.fm.state === "open") problems.push({ id: r.stem, base, why: b ? (b.fm.state === "dropped" ? "dropped" : "rejected or released") : "missing" });
    }
  }
  return problems;
}

export function legacyStamps(state) {
  const { efforts } = agentOf(state.config);
  const out = [];
  for (const r of state.records) {
    if (r.fm.kind !== "task" || r.fm.state === "dropped" || r.fm.role !== undefined || r.fm.effort !== undefined) continue;
    const legacy = legacyStamp(r);
    if (legacy) out.push(`${r.stem} has the legacy stamp ${JSON.stringify(r.fm.stamp)}: set role=${legacy.role}${efforts.includes(legacy.effort) ? ` effort=${legacy.effort}` : ""}`);
  }
  return out;
}

export function gapClosures(state) {
  if (!state.config.gaps) return [];
  const out = [];
  for (const r of state.records) {
    if (r.fm.kind !== "task" || r.fm.state === "dropped") continue;
    for (const gap of asList(r.fm.closes)) {
      if (!state.gaps.has(gap)) out.push(`${r.stem} closes ${gap}, which does not exist`);
      else if (r.fm.state === "landed" && state.gaps.get(gap) === "open") out.push(`${r.stem} is landed but closes ${gap}, which is still open`);
    }
  }
  return out;
}
