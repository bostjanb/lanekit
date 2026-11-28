import { Refused, UsageError } from "../errors.mjs";
import { expandHome } from "../config.mjs";
import { stillOpen } from "../gaps.mjs";
import { cleanMerged } from "../branches.mjs";
import { gitTry } from "../git.mjs";
import { appendRun, asList, ensureValid, recordText, splitList, updated } from "../items.mjs";
import { mergeVerdicts, RECONCILE_ACTOR, resolveTargets, VERDICTS } from "../merged.mjs";
import { reminderLines } from "./done.mjs";

const USAGE = "lk reconcile [--into <branch>]... [--apply] [--accept <ids>]";

export const meta = {
  usage: USAGE,
  summary: "Land the tasks in review whose work git shows as merged; a dry run without --apply",
  mode: "read",
  options: {
    into: { type: "string", multiple: true },
    apply: { type: "boolean" },
    accept: { type: "string" },
  },
};

const isRepo = (cwd) => {
  try {
    return gitTry(["rev-parse", "--git-dir"], { cwd }).code === 0;
  } catch {
    return false;
  }
};

// A checkout of the project: the lane the command runs in, the project root, or the first
// registered lane of the project that is a repository.
export function checkout(ctx) {
  const lanes = ctx.machine.lanes.filter((l) => l.project === ctx.project.project).map((l) => expandHome(l.path));
  const found = [ctx.lane?.path, ctx.project.root, ...lanes].find((dir) => dir && isRepo(dir));
  if (!found) throw new UsageError("lk reconcile needs a checkout of the project: run it in the project repository or in a lane");
  return found;
}

function targetsOf(ctx, cwd) {
  const { landBranch, integrationBranch } = ctx.project;
  const into = ctx.values.into ?? [];
  const { targets, missing } = resolveTargets(cwd, [landBranch, integrationBranch, ...into]);
  if (!targets.length) {
    const named = [landBranch && `landBranch ${landBranch}`, integrationBranch && `integrationBranch ${integrationBranch}`, ...into.map((b) => `--into ${b}`)].filter(Boolean);
    throw new UsageError(`no target branch exists on origin (${named.join(", ") || "lanekit.json names no landBranch or integrationBranch"}): set landBranch or integrationBranch in lanekit.json, or name a branch with --into`);
  }
  return { targets, missing };
}

const short = (sha) => sha.slice(0, 7);

function accepted(state, ids, verdicts) {
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  const out = new Set();
  for (const id of ids) {
    const rec = state.byId.get(id);
    if (!rec || rec.fm.kind !== "task") throw new UsageError(`--accept ${id}: no such task`);
    if (rec.fm.state === "landed") continue;
    if (rec.fm.state !== "review") throw new Refused(`--accept ${id}: it is ${rec.fm.state}, not review`);
    const v = byId.get(id);
    if (v.verdict === "merged") continue;
    if (v.verdict !== "candidate") throw new Refused(`--accept ${id}: it is not a candidate (${v.verdict}); only a candidate can be accepted`);
    out.add(id);
  }
  return out;
}

// What a run does on this state: the verdicts, and the store change that lands the merged
// tasks and the accepted candidates.
function plan(state, cwd, targets, acceptIds, now) {
  const verdicts = mergeVerdicts(cwd, state.records, targets);
  const accept = accepted(state, acceptIds, verdicts);
  const flips = verdicts.filter((v) => v.verdict === "merged" || accept.has(v.id));
  const landing = new Set(flips.map((v) => v.id));
  const records = [];
  const warnings = [];
  const reminders = [];
  for (const v of flips) {
    const rec = state.byId.get(v.id);
    const landed = v.landed ?? { commit: v.tip, at: now.toISOString() };
    const how = v.verdict === "merged" ? "merged" : "accepted as merged";
    const line = `- ${now.toISOString()} ${RECONCILE_ACTOR} landed commits=${landed.commit} — ${how} into ${v.target}; evidence ${v.rule} ${v.tip}`;
    records.push(updated(rec, { state: "landed", landed_at: new Date(landed.at).toISOString() }, appendRun(rec.body, line)));
    for (const on of asList(rec.fm.stacked_on)) {
      if (state.byId.get(on)?.fm.state === "review" && !landing.has(on)) warnings.push(`${v.id} lands, but ${on}, which it is stacked on, stays in review`);
    }
    reminders.push(...reminderLines(v.id, stillOpen(state, asList(rec.fm.closes))));
  }
  const rows = verdicts.map((v) => ({ ...v, red: state.byId.get(v.id).fm.result_red === "true", lands: landing.has(v.id) }));
  const into = [...new Set(flips.map((v) => v.target))];
  return { rows, records, warnings, reminders, message: `reconcile: ${flips.length} landed (${into.join(", ")})` };
}

function detail(v) {
  if (v.verdict === "merged") return `${v.rule} ${short(v.tip)} in ${v.target}${v.landed ? `, merged ${v.landed.at}` : ""}`;
  if (v.verdict === "partly merged") return `${v.rule} ${short(v.tip)} in ${v.target}; ${v.outside === null ? "the rest is" : `${v.outside} commit${v.outside === 1 ? "" : "s"}`} outside`;
  const names = [...v.branches.map((b) => `${b.name} ${short(b.sha)}`), ...v.commits.map((c) => `${short(c.sha)} ${c.subject}`)];
  return `in ${v.target}: ${names.join("; ")}`;
}

const HINT = { "partly merged": " (never landed by reconcile)", candidate: " (land with --apply --accept <ids>)" };

function table(rows, hints = true) {
  const out = [];
  for (const verdict of VERDICTS) {
    const mine = rows.filter((r) => r.verdict === verdict);
    if (!mine.length) continue;
    out.push(`${verdict}: ${mine.length}${hints ? (HINT[verdict] ?? "") : ""}`);
    if (verdict === "no evidence") out.push(`  ${mine.map((r) => r.id).join(" ")}`);
    else for (const r of mine) out.push(`  ${r.id}  ${detail(r)}${r.red ? "  (red result)" : ""}${r.lands && verdict === "candidate" ? "  (accepted)" : ""}`);
  }
  return out;
}

export function run(ctx) {
  if (ctx.positionals.length) throw new UsageError(`usage: ${USAGE}`);
  const apply = ctx.values.apply === true;
  if (apply && ctx.values.offline) throw new UsageError("--offline cannot be used with --apply");
  const acceptIds = splitList(ctx.values.accept) ?? [];
  const cwd = checkout(ctx);
  if (!ctx.values.offline) {
    const fetched = gitTry(["fetch", "--quiet", "--prune", "origin"], { cwd });
    if (fetched.code !== 0) throw new UsageError(`git fetch failed in ${cwd}: ${fetched.stderr.trim()}`);
  }
  const { targets, missing } = targetsOf(ctx, cwd);
  const now = new Date();
  let done;
  if (apply) {
    done = ctx.store.write((state) => {
      const p = plan(state, cwd, targets, acceptIds, now);
      ensureValid(state, p.records);
      return { writes: Object.fromEntries(p.records.map((r) => [r.file, recordText(r)])), message: p.message, result: p };
    });
  } else {
    done = plan(ctx.state, cwd, targets, acceptIds, now);
  }
  const cleaned = apply ? cleanMerged(ctx.project, ctx.store.load({ strict: false }), cwd) : { deleted: [], warnings: [] };
  const lands = done.rows.filter((r) => r.lands);
  const rest = done.rows.filter((r) => !r.lands);
  const count = (verdict) => rest.filter((r) => r.verdict === verdict).length;
  const lines = missing.map((b) => `warning: origin/${b} does not exist; it is not a target`);
  if (apply) {
    lines.push(...table(lands, false));
    lines.push(lands.length ? done.message.replace("reconcile: ", "") : "nothing to reconcile");
    const left = [[count("partly merged"), "partly merged"], [count("candidate"), "candidate"], [count("no evidence"), "without evidence"]].filter(([n]) => n > 0);
    if (left.length) lines.push(`still in review: ${left.map(([n, what]) => `${n} ${what}`).join(", ")} (lk reconcile lists them)`);
  } else {
    lines.push(`targets: ${targets.map((t) => `origin/${t.branch}`).join(", ")}`, ...table(done.rows));
    lines.push(lands.length ? `dry run: lk reconcile --apply${acceptIds.length ? ` --accept ${acceptIds.join(",")}` : ""} lands ${lands.length}` : "nothing to reconcile");
  }
  if (cleaned.deleted.length) lines.push(`deleted merged branches: ${cleaned.deleted.map((id) => `review/${id}`).join(" ")}`);
  lines.push(...done.warnings.map((w) => `warning: ${w}`), ...cleaned.warnings.map((w) => `warning: ${w}`), ...(apply ? done.reminders : []));
  return {
    text: lines.join("\n"),
    json: { targets: targets.map((t) => t.branch), missing, applied: apply, landed: apply ? lands.map((r) => r.id) : [], verdicts: done.rows, warnings: done.warnings, deleted: cleaned.deleted },
  };
}
