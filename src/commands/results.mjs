import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../errors.mjs";
import { NEEDS_TEXT, needsAttention } from "../hygiene.mjs";
import { checkTotals, readStored } from "../result.mjs";

const USAGE = "lk results [--since <date|duration>] [--all]";

export const meta = {
  usage: USAGE,
  summary: "Tasks that reached review or landed since you last looked, those needing attention in full",
  mode: "read",
  options: { since: { type: "string" }, all: { type: "boolean" } },
};

const UNIT = { m: 60000, h: 3600000, d: 86400000 };
const DEFAULT_DAYS = 7;

export function parseSince(text, now) {
  const d = /^(\d+)([mhd])$/.exec(text);
  if (d) return new Date(now.getTime() - Number(d[1]) * UNIT[d[2]]);
  const t = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}.*)?$/.test(text) ? Date.parse(text) : NaN;
  if (!Number.isFinite(t)) throw new UsageError("--since must be a date (YYYY-MM-DD), an ISO date-time or a duration such as 6h, 2d or 90m");
  return new Date(t);
}

const seenFile = (ctx) => path.join(ctx.home, "results", `${ctx.project.project}.json`);

function lastSeen(ctx) {
  try {
    const t = Date.parse(JSON.parse(fs.readFileSync(seenFile(ctx), "utf8")).lastSeen);
    return Number.isFinite(t) ? new Date(t) : null;
  } catch {
    return null;
  }
}

export function resultsModel(state, since, now = new Date()) {
  const from = since.getTime();
  const reached = (r) => [r.fm.review_at, r.fm.landed_at].some((v) => Date.parse(v ?? "") >= from);
  return state.records
    .filter((r) => r.fm.kind === "task" && ["review", "landed"].includes(r.fm.state) && reached(r))
    .sort((a, b) => a.stem.localeCompare(b.stem))
    .map((r) => {
      const stored = readStored(r.body);
      const { needs, facts } = needsAttention(state, r, now);
      const totals = stored && stored.checks.length ? checkTotals(stored) : null;
      return { id: r.stem, title: r.fm.title, state: r.fm.state, verdict: stored?.verdict ?? null, checks: totals, questions: stored?.questions.length ?? 0, gaps: stored?.gaps.length ?? 0, unverified: stored?.unverified.length ?? 0, needs, noResult: !facts.structured };
    });
}

const NO_RESULT = "(no result recorded)";
const factsText = (t) => `${t.verdict ? `verdict ${t.verdict}  ` : ""}checks ${t.checks ? `${t.checks.passed}/${t.checks.total}` : "-"}  questions ${t.questions}  gaps ${t.gaps}  unverified ${t.unverified}`;

export function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${USAGE}`);
  const now = new Date();
  const explicit = ctx.values.since !== undefined;
  const previous = explicit ? null : lastSeen(ctx);
  const since = explicit ? parseSince(ctx.values.since, now) : (previous ?? new Date(now.getTime() - DEFAULT_DAYS * UNIT.d));
  const rows = resultsModel(ctx.state, since, now);
  const attention = rows.filter((t) => t.needs.length);
  const clean = rows.filter((t) => !t.needs.length);
  const shown = ctx.values.all ? rows : attention;
  const lines = [`since ${since.toISOString().slice(0, 16).replace("T", " ")} UTC${explicit ? "" : previous ? " (your last lk results)" : ` (no earlier lk results: last ${DEFAULT_DAYS} days)`}`];
  for (const t of shown) {
    const needs = t.needs.length ? `  needs: ${t.needs.map((n) => NEEDS_TEXT[n]).join(", ")}` : t.noResult ? `  ${NO_RESULT}` : "";
    lines.push(`${t.id}  ${t.state}  ${t.title}  ${factsText(t)}${needs}`);
  }
  const bare = clean.filter((t) => t.noResult).length;
  const marker = bare === 0 ? "" : bare === clean.length ? ` ${NO_RESULT}` : ` (${bare} with no result recorded)`;
  if (!ctx.values.all && clean.length) lines.push(`${clean.length} more finished cleanly${marker}`);
  if (!rows.length) lines.push("nothing reached review or landed in this window");
  if (!explicit) {
    try {
      fs.mkdirSync(path.dirname(seenFile(ctx)), { recursive: true });
      fs.writeFileSync(seenFile(ctx), `${JSON.stringify({ lastSeen: now.toISOString() })}\n`);
    } catch {}
  }
  return { text: lines.join("\n"), json: { since: since.toISOString(), needsAttention: attention.length, clean: clean.length, cleanWithoutResult: bare, tasks: shown } };
}
