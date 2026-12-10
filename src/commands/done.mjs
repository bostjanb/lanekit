import fs from "node:fs";
import { Refused, UsageError } from "../errors.mjs";
import { stillOpen } from "../gaps.mjs";
import { gitTry } from "../git.mjs";
import { hasPassed } from "../precheck.mjs";
import { useTaskLane } from "../lanes.mjs";
import { appendRun, asList, buildEntries, countersText, ensureValid, getRecord, oneId, recordText, replaceSection, updated } from "../items.mjs";
import { canonical, checkText, failing, parseResult, refuseRed, reusedQuestion, summaryOf } from "../result.mjs";

const USAGE = "lk done <id> [--landed] [--commits <range>] [--result <text>] [--result-file <path>] [--note <text>] [--nothing-to-merge] [--force]";

export const meta = {
  usage: USAGE,
  summary: "Move a task to review, or to landed with --landed",
  mode: "write",
  options: {
    landed: { type: "boolean" },
    commits: { type: "string" },
    result: { type: "string" },
    "result-file": { type: "string" },
    note: { type: "string" },
    "nothing-to-merge": { type: "boolean" },
    force: { type: "boolean" },
  },
};

const one = (s) => s.replace(/\s*\n\s*/g, " ");

export function readResultFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new UsageError(`${file}: ${e.message}`);
  }
  const { issues, warnings, result } = parseResult(text, file);
  if (issues.length) throw new UsageError(issues.join("\n"));
  return { ...result, warnings };
}

function withResult(state, rec, doc, user) {
  const reused = doc.questions.map((q) => reusedQuestion(state, rec, q));
  const fresh = doc.questions.filter((q, i) => !reused[i]);
  const entries = fresh.map((q) => ({ kind: "question", title: q.text, waits_on: q.waits_on ?? user }));
  const built = entries.length ? buildEntries(state, entries) : { records: [], counters: state.counters };
  const created = built.records.map((r) => r.stem);
  let n = 0;
  const ids = reused.map((r) => r?.id ?? created[n++]);
  const stored = { ...doc, questions: doc.questions.map((q, i) => (reused[i] ? { ...q, text: reused[i].text } : q)) };
  const files = new Map(built.records.map((r) => [r.file, r]));
  doc.questions.forEach((q, i) => {
    if (q.blocks === undefined) return;
    if (q.blocks === rec.stem) throw new UsageError(`question "${q.text}" cannot block ${rec.stem}, the task it came from`);
    const target = files.get(`items/${q.blocks}.md`) ?? state.byId.get(q.blocks);
    if (!target || target.dir !== "items") throw new UsageError(`blocks ${q.blocks}: no such item`);
    files.set(target.file, updated(target, { depends_on: [...new Set([...asList(target.fm.depends_on), ids[i]])] }));
  });
  const reusedIds = [...new Set(reused.filter(Boolean).map((r) => r.id))];
  return { ids: created, reused: reusedIds, extra: [...files.values()], counters: built.counters, text: canonical(stored, ids) };
}

const round = (n) => String(Number(n.toFixed(6)));

export function usageChange(rec, usage) {
  const change = { agent_runs: String(Number(rec.fm.agent_runs ?? 0) + 1), agent_turns: String(Number(rec.fm.agent_turns ?? 0) + usage.turns) };
  if (usage.cost !== null) {
    change.agent_cost = round(Number(rec.fm.agent_cost ?? 0) + usage.cost);
    const unit = rec.fm.agent_cost_unit;
    change.agent_cost_unit = unit === undefined || unit === usage.unit ? usage.unit : "mixed";
  }
  if (usage.tier !== null) change.agent_tier = usage.tier;
  return change;
}

// `empty` is the base branch when the lane has nothing past it and no review branch exists
// (see nothingToMerge); then the task lands, or is refused when it declares paths.
export function markDone(store, id, actor, { landed: landedWanted, commits, result, note, resultDoc, force, user = "user", head = null, usage = null, empty = null, override = false }) {
  return store.write((state) => {
    const rec = getRecord(state, id, "task");
    const declared = asList(rec.fm.paths).length > 0;
    if (empty && !landedWanted && declared && !override) {
      throw new Refused(`${id} declares paths but has no commits past ${empty} and no review branch origin/review/${id}: commit the work, or pass --nothing-to-merge if there is nothing to merge`);
    }
    const nothing = Boolean(empty) && !landedWanted;
    const landed = landedWanted || nothing;
    const to = landed ? "landed" : "review";
    const noteText = nothing ? (note === undefined ? "nothing to merge" : `nothing to merge; ${note}`) : note;
    const allowed = landed ? ["claimed", "review"] : ["claimed"];
    if (!allowed.includes(rec.fm.state)) throw new Refused(`${id} is ${rec.fm.state}; cannot move it to ${to}`);
    if (landed) refuseRed(rec, force);
    const parts = [new Date().toISOString(), actor, to];
    if (commits !== undefined) parts.push(`commits=${one(commits)}`);
    const summary = result ?? (nothing ? `no commits past ${empty} and no review branch` : undefined) ?? (resultDoc ? summaryOf(resultDoc) : undefined);
    if (summary !== undefined) parts.push(`result=${one(summary)}`);
    const line = `- ${parts.join(" ")}${noteText !== undefined ? ` — ${one(noteText)}` : ""}`;
    let body = rec.body;
    const change = { state: to };
    let extra = { ids: [], reused: [], extra: [], counters: state.counters };
    const red = resultDoc ? failing(resultDoc) : [];
    if (resultDoc) {
      extra = withResult(state, rec, resultDoc, user);
      body = replaceSection(body, "Result", extra.text);
      change.result_red = red.length ? "true" : undefined;
    }
    if (usage) Object.assign(change, usageChange(rec, usage));
    const next = updated(rec, change, appendRun(body, line));
    ensureValid(state, [next, ...extra.extra]);
    const writes = { [next.file]: recordText(next) };
    for (const r of extra.extra) writes[r.file] = recordText(r);
    if (extra.ids.length) writes["counters.json"] = countersText(extra.counters);
    const openGaps = landed ? stillOpen(state, asList(rec.fm.closes)) : [];
    const warnings = [...(resultDoc?.warnings ?? [])];
    if (!landed && head && asList(state.config.precheck).length && !hasPassed(rec, head)) warnings.push(`${id} has no passing precheck for HEAD ${head.slice(0, 7)}; run lk precheck`);
    return { writes, message: `done(${id}): ${noteText !== undefined ? one(noteText) : rec.fm.title}`, result: { to, openGaps, questions: extra.ids, reused: extra.reused, red, warnings } };
  });
}

// The base branch when the task's work leaves nothing to merge: the lane has no commit past
// origin/<landBranch> and origin/review/<id> does not exist. Null when there is something
// to merge, or no way to tell (outside a lane, no land branch, or --commits given).
export function nothingToMerge(ctx, id) {
  const land = ctx.project.landBranch;
  if (!ctx.lane || land === null || ctx.values.commits !== undefined || ctx.values.landed) return null;
  const cwd = ctx.lane.path;
  const base = `refs/remotes/origin/${land}`;
  const review = `refs/remotes/origin/review/${id}`;
  const ahead = () => gitTry(["rev-list", "--count", `${base}..HEAD`], { cwd });
  const gone = () => gitTry(["rev-parse", "--verify", "-q", review], { cwd }).code !== 0;
  const empty = () => {
    const a = ahead();
    return a.code === 0 && Number(a.stdout) === 0 && gone();
  };
  if (!empty()) return null;
  gitTry(["fetch", "--quiet", "origin"], { cwd });
  return empty() ? `origin/${land}` : null;
}

export function reminderLines(id, openGaps) {
  return openGaps.map((g) => `reminder: ${id} closes ${g}, which is still open: run lk gap close ${g} and commit it`);
}

export function run(ctx) {
  const id = oneId(ctx, USAGE);
  useTaskLane(ctx, id);
  const { values } = ctx;
  const resultDoc = values["result-file"] === undefined ? undefined : readResultFile(values["result-file"]);
  const head = gitTry(["rev-parse", "HEAD"], { cwd: ctx.lane?.path ?? ctx.project.root });
  const empty = nothingToMerge(ctx, id);
  const { to, openGaps, questions, reused, red, warnings } = markDone(ctx.store, id, ctx.actor, { ...values, resultDoc, empty, override: values["nothing-to-merge"] === true, user: ctx.machine.user, head: head.code === 0 ? head.stdout.trim() : null });
  const lines = [`${id} -> ${to}`, ...questions.map((q) => `question ${q} created`), ...reused.map((q) => `question ${q} reused`), ...reminderLines(id, openGaps), ...warnings.map((w) => `warning: ${w}`)];
  if (red.length) lines.push(`result is red: ${red.map((c) => `${c.name} ${checkText(c)}`).join(", ")}; landing needs --force`);
  return { text: lines.join("\n"), json: { id, state: to, openGaps, questions, reused, red, warnings } };
}
