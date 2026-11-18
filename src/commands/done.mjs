import fs from "node:fs";
import { stageActivity } from "../activity.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { stillOpen } from "../gaps.mjs";
import { gitTry } from "../git.mjs";
import { hasPassed } from "../precheck.mjs";
import { appendRun, asList, buildEntries, countersText, ensureValid, getRecord, oneId, recordText, replaceSection, updated } from "../items.mjs";
import { canonical, failing, parseResult, refuseRed, summaryOf } from "../result.mjs";

const USAGE = "lk done <id> [--landed] [--commits <range>] [--result <text>] [--result-file <path>] [--note <text>] [--force]";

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
  const { issues, result } = parseResult(text, file);
  if (issues.length) throw new UsageError(issues.join("\n"));
  return result;
}

function withResult(state, rec, doc, user) {
  const entries = doc.questions.map((q) => ({ kind: "question", title: q.text, waits_on: q.waits_on ?? user }));
  const built = entries.length ? buildEntries(state, entries) : { records: [], counters: state.counters };
  const ids = built.records.map((r) => r.stem);
  const files = new Map(built.records.map((r) => [r.file, r]));
  doc.questions.forEach((q, i) => {
    if (q.blocks === undefined) return;
    if (q.blocks === rec.stem) throw new UsageError(`question "${q.text}" cannot block ${rec.stem}, the task it came from`);
    const target = files.get(`items/${q.blocks}.md`) ?? state.byId.get(q.blocks);
    if (!target || target.dir !== "items") throw new UsageError(`blocks ${q.blocks}: no such item`);
    files.set(target.file, updated(target, { depends_on: [...new Set([...asList(target.fm.depends_on), ids[i]])] }));
  });
  return { ids, extra: [...files.values()], counters: built.counters, text: canonical(doc, ids) };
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

export function markDone(store, id, actor, { landed, commits, result, note, resultDoc, force, user = "user", head = null, usage = null }) {
  const to = landed ? "landed" : "review";
  return store.write((state) => {
    const rec = getRecord(state, id, "task");
    const allowed = landed ? ["claimed", "review"] : ["claimed"];
    if (!allowed.includes(rec.fm.state)) throw new Refused(`${id} is ${rec.fm.state}; cannot move it to ${to}`);
    if (landed) refuseRed(rec, force);
    const parts = [new Date().toISOString(), actor, to];
    if (commits !== undefined) parts.push(`commits=${one(commits)}`);
    const summary = result ?? (resultDoc ? summaryOf(resultDoc) : undefined);
    if (summary !== undefined) parts.push(`result=${one(summary)}`);
    const line = `- ${parts.join(" ")}${note !== undefined ? ` — ${one(note)}` : ""}`;
    let body = rec.body;
    const change = { state: to };
    let extra = { ids: [], extra: [], counters: state.counters };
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
    const warnings = [];
    if (!landed && head && asList(state.config.precheck).length && !hasPassed(rec, head)) warnings.push(`${id} has no passing precheck for HEAD ${head.slice(0, 7)}; run lk precheck`);
    return { writes, message: `done(${id}): ${note !== undefined ? one(note) : rec.fm.title}`, result: { to, openGaps, questions: extra.ids, red, warnings } };
  });
}

export function reminderLines(id, openGaps) {
  return openGaps.map((g) => `reminder: ${id} closes ${g}, which is still open: run lk gap close ${g} and commit it`);
}

export function run(ctx) {
  const id = oneId(ctx, USAGE);
  const { values } = ctx;
  const resultDoc = values["result-file"] === undefined ? undefined : readResultFile(values["result-file"]);
  const head = gitTry(["rev-parse", "HEAD"], { cwd: ctx.lane?.path ?? ctx.project.root });
  if (ctx.lane) stageActivity(ctx.store, ctx.actor, "idle", {}, (state) => state.byId.get(id)?.fm.claimed_by === ctx.actor && state.byId.get(id)?.fm.state === "claimed");
  const { to, openGaps, questions, red, warnings } = markDone(ctx.store, id, ctx.actor, { ...values, resultDoc, user: ctx.machine.user, head: head.code === 0 ? head.stdout.trim() : null });
  const lines = [`${id} -> ${to}`, ...questions.map((q) => `question ${q} created`), ...reminderLines(id, openGaps), ...warnings.map((w) => `warning: ${w}`)];
  if (red.length) lines.push(`result is red: ${red.map((c) => `${c.name} ${c.passed}/${c.total}`).join(", ")}; landing needs --force`);
  return { text: lines.join("\n"), json: { id, state: to, openGaps, questions, red, warnings } };
}
