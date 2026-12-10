import fs from "node:fs";
import path from "node:path";
import { stackableBases } from "./eligibility.mjs";
import { UsageError } from "./errors.mjs";
import { findGap, gapMatches, readRegister } from "./gaps.mjs";
import { asList } from "./items.mjs";
import { ownCheckout } from "./lanes.mjs";
import { checkText, isRed, readStored } from "./result.mjs";
import { agentOf } from "./tiers.mjs";

export const DEFAULT_BUDGET = 8000;
export const DROP_ORDER = ["plan-body", "dependents", "gaps", "plan", "dependencies", "questions"];
const LIST_CAP = 15;

const flat = (s) => s.replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function sectionText(body, name) {
  const m = new RegExp(`^## ${name}[ \\t]*$`, "m").exec(body);
  if (!m) return null;
  const from = m.index + m[0].length;
  const next = /^## /m.exec(body.slice(from));
  return body.slice(from, next ? from + next.index : body.length).trim();
}

function withoutSections(body, names) {
  let out = body;
  for (const name of names) {
    const m = new RegExp(`^## ${name}[ \\t]*$`, "m").exec(out);
    if (!m) continue;
    const from = m.index + m[0].length;
    const next = /^## /m.exec(out.slice(from));
    out = out.slice(0, m.index) + (next ? out.slice(from + next.index) : "");
  }
  return out.trim();
}

function mentions(text, keys) {
  return keys.some((k) => new RegExp(`(^|[^A-Za-z0-9_-])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_-]|$)`, "i").test(text));
}

export function planSections(body, keys) {
  const lines = body.split("\n");
  const heads = [];
  let fence = false;
  lines.forEach((raw, i) => {
    if (/^(`{3,}|~{3,})/.test(raw)) fence = !fence;
    const m = !fence && /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw);
    if (m) heads.push({ at: i, level: m[1].length, text: m[2] });
  });
  const out = [];
  let until = -1;
  heads.forEach((h, i) => {
    if (h.at < until || !mentions(h.text, keys.filter(Boolean))) return;
    const next = heads.slice(i + 1).find((x) => x.level <= h.level);
    until = next ? next.at : lines.length;
    out.push(lines.slice(h.at, until).join("\n").trim());
  });
  return out;
}

function resultLine(rec) {
  const stored = readStored(rec.body);
  if (stored?.built.length) return clip(stored.built.slice(0, 3).join("; "), 240);
  const runs = rec.body.split("\n").filter((l) => /^- \S+ \S+ (review|landed)\b/.test(l));
  const m = /\bresult=(.*?)(?: — |$)/.exec(runs.at(-1) ?? "");
  return m ? clip(m[1], 240) : "no result recorded";
}

function startSection(ctx, rec) {
  const { project, lane } = ctx;
  const land = project.landBranch ?? project.integrationBranch;
  const lines = [];
  const stackedOn = asList(rec.fm.stacked_on);
  const bases = rec.fm.state === "open" ? stackableBases(ctx.state, rec) : [];
  if (rec.fm.state === "review") {
    const range = rec.body.split("\n").filter((l) => /^- \S+ \S+ (review|landed)\b/.test(l)).map((l) => /\bcommits=(\S+)/.exec(l)?.[1]).filter(Boolean).at(-1);
    lines.push(`Review branch: origin/review/${rec.stem}${range ? `; commits ${range}` : ""}`, `Read it with: git fetch origin && git log origin/review/${rec.stem} --not origin/${land ?? "<landBranch>"}`);
    return lines;
  }
  const from = stackedOn.length ? `origin/review/${stackedOn[0]}` : land ? `origin/${land}` : "(no landBranch or integrationBranch is configured)";
  lines.push(`Cut from: ${from}${stackedOn.length ? ` (stacked on ${stackedOn.join(", ")})` : ""}`);
  if (bases.length) lines.push(`Its open dependencies are in review; with --stacked cut from origin/review/${bases[0]}.`);
  if (rec.fm.state === "open") lines.push(`Start: lk start ${rec.stem}${lane ? "" : "  (inside a lane)"}`);
  else lines.push(`State: ${rec.fm.state}${rec.fm.claimed_by ? ` (${rec.fm.claimed_by})` : ""}`);
  if (lane) lines.push(ownCheckout(lane) ? `Lane branch: ${land} (the lane is the project's own checkout)` : `Lane branch: lane/${lane.name}`);
  return lines;
}

function resultSection(state, rec) {
  const r = readStored(rec.body);
  if (!r) return [`No structured result. Run line: ${resultLine(rec)}`];
  const lines = [];
  const list = (head, items) => items.length && lines.push(`${head}:`, ...items.map((i) => `- ${i}`));
  if (r.verdict) lines.push(`Verdict: ${r.verdict}`);
  list("Findings", r.findings);
  list("Attack first", r.attack);
  list("Unverified", r.unverified);
  list("Built", r.built);
  list("Checks", r.checks.map((c) => `${c.name} ${checkText(c)}${isRed(c) ? " (red)" : ""}`));
  list("Proven", r.proven);
  list("Questions", r.questions.map((q) => `${q.id} ${state.byId.get(q.id)?.fm.state ?? "?"}: ${q.text}`));
  list("Gaps", r.gaps);
  list("Notes", r.notes);
  return lines;
}

function planSection(state, rec) {
  const plan = state.byId.get(rec.fm.plan);
  if (!plan) return null;
  const phases = asList(plan.fm.phases);
  const lines = [`Plan ${plan.stem}: ${plan.fm.title}`];
  if (plan.fm.summary) lines.push(plan.fm.summary);
  if (plan.fm.exit) lines.push(`Plan exit: ${plan.fm.exit}`);
  if (rec.fm.phase !== undefined) {
    const i = phases.indexOf(rec.fm.phase);
    lines.push(`Phase: ${rec.fm.phase}${i >= 0 ? ` (${i + 1} of ${phases.length})` : ""}`);
    const mates = state.records.filter((r) => r.fm.kind === "task" && r.fm.plan === plan.stem && r.fm.phase === rec.fm.phase && r.fm.state !== "dropped" && r !== rec);
    for (const r of mates.slice(0, LIST_CAP)) lines.push(`- ${r.stem} ${r.fm.state}: ${r.fm.title}`);
    if (mates.length > LIST_CAP) lines.push(`- and ${mates.length - LIST_CAP} more in this phase`);
  }
  return lines;
}

function dependencySection(state, rec) {
  return asList(rec.fm.depends_on).map((d) => {
    const r = state.byId.get(d);
    if (!r) return `- ${d} gap ${state.gaps.get(d) ?? "unknown"}`;
    if (r.fm.kind === "question") return null;
    return `- ${d} ${r.fm.state}: ${r.fm.title} — ${resultLine(r)}`;
  }).filter(Boolean);
}

function questionSection(state, rec) {
  const lines = [];
  for (const d of asList(rec.fm.depends_on)) {
    const q = state.byId.get(d);
    if (q?.fm.kind !== "question") continue;
    const answer = sectionText(q.body, "Answer");
    lines.push(q.fm.state === "open" ? `- ${d} open${q.fm.waits_on ? `, waits on ${q.fm.waits_on}` : ""}: ${q.fm.title}` : `- ${d} ${q.fm.state}: ${q.fm.title}${answer ? ` — answer: ${clip(flat(answer), 300)}` : ""}`);
  }
  return lines;
}

function gapSection(ctx, rec) {
  const { project } = ctx;
  if (!project.gaps) return [];
  const lines = [];
  const seen = new Set();
  const add = (g, note) => {
    seen.add(g.id);
    lines.push(`- ${g.id} [${g.sev ?? "?"}] ${g.sentence}${note}`);
    if (g.safe) lines.push(`  Safe to do anyway: ${clip(g.safe, 300)}`);
  };
  for (const id of asList(rec.fm.closes)) {
    try {
      const g = findGap(project, id);
      add(g, g.status === "closed" ? " (closes: already closed)" : " (this task closes it)");
    } catch (e) {
      if (!(e instanceof UsageError)) throw e;
      lines.push(`- ${id} (this task closes it; no such gap)`);
    }
  }
  const paths = asList(rec.fm.paths);
  if (paths.length) {
    for (const g of readRegister(project, { closed: false }).gaps.filter((x) => !x.unreadable && !seen.has(x.id) && gapMatches(x, paths))) add(g, "");
  }
  return lines;
}

function dependentSection(state, rec) {
  const rows = state.records.filter((r) => asList(r.fm.depends_on).includes(rec.stem));
  const lines = rows.slice(0, LIST_CAP).map((r) => `- ${r.stem} ${r.fm.state}: ${r.fm.title}`);
  if (rows.length > LIST_CAP) lines.push(`- and ${rows.length - LIST_CAP} more`);
  return lines;
}

function rulesSection(project) {
  const { rules } = agentOf(project);
  if (rules === null) return [];
  const file = path.resolve(project.agentsDir ?? project.root, rules);
  try {
    return fs.readFileSync(file, "utf8").trim().split("\n");
  } catch (e) {
    throw new UsageError(`agent.rules: cannot read ${rules}: ${e.message}`);
  }
}

function taskSection(rec) {
  const fm = rec.fm;
  const lines = [`# ${rec.stem}: ${fm.title}`, ""];
  const facts = [`state ${fm.state}`, fm.lane ? `lane ${fm.lane}` : null, fm.priority ? `priority ${fm.priority}` : null, fm.estimate ? `estimate ${fm.estimate}` : null].filter(Boolean);
  lines.push(facts.join(" · "));
  lines.push(`Exit criterion: ${fm.exit ?? "(none recorded)"}`);
  const stamp = [fm.role ? `role ${fm.role}` : null, fm.tier ? `tier ${fm.tier}` : null, fm.effort ? `effort ${fm.effort}` : null].filter(Boolean);
  if (!stamp.length && fm.stamp) stamp.push(`stamp ${asList(fm.stamp).join(" ")}`);
  if (stamp.length) lines.push(`Stamp: ${stamp.join(", ")}`);
  if (asList(fm.paths).length) lines.push(`Paths: ${asList(fm.paths).join(", ")}`);
  const body = withoutSections(rec.body, ["Runs", "Result"]);
  if (body) lines.push("", body);
  return lines;
}

export function briefModel(ctx, id, { budget = DEFAULT_BUDGET } = {}) {
  const { state, project } = ctx;
  const rec = state.byId.get(id);
  if (!rec) throw new UsageError(`unknown id ${id}`);
  if (rec.fm.kind !== "task") throw new UsageError(`${id} is a ${rec.fm.kind}; lk brief is for tasks`);
  const review = rec.fm.state === "review";
  const keys = [rec.fm.handle, id, rec.fm.phase];
  const plan = state.byId.get(rec.fm.plan);
  const bodies = plan ? planSections(plan.body, keys) : [];
  const parts = [
    { key: "task", title: null, lines: taskSection(rec) },
    { key: "start", title: review ? "Where to look" : "Where to start", lines: startSection(ctx, rec) },
    ...(review ? [{ key: "result", title: "Result of the builder", lines: resultSection(state, rec) }] : []),
    { key: "plan", title: "Plan context", lines: plan ? planSection(state, rec) : [] },
    { key: "plan-body", title: "Plan text for this task", lines: bodies.join("\n\n").split("\n") },
    { key: "dependencies", title: "Dependencies", lines: dependencySection(state, rec) },
    { key: "dependents", title: "Waiting on this task", lines: dependentSection(state, rec) },
    { key: "questions", title: "Questions", lines: questionSection(state, rec) },
    { key: "gaps", title: "Gaps", lines: gapSection(ctx, rec) },
    { key: "rules", title: "Rules for agents", lines: rulesSection(project) },
  ].filter((p) => p.lines.length && p.lines.some((l) => l !== ""));
  const render = (p) => (p.title ? `## ${p.title}\n\n${p.lines.join("\n")}` : p.lines.join("\n"));
  const join = (list, footer) => `${[...list.map(render), ...(footer ? [footer] : [])].join("\n\n")}\n`;
  const full = join(parts, null).length;
  const dropped = [];
  const footerFor = (list) => (list.length ? `Dropped to fit ${budget} characters: ${list.join(", ")}. To see them: lk brief ${id} --budget ${Math.ceil(full / 1000) * 1000}` : null);
  let kept = parts;
  for (const key of DROP_ORDER) {
    if (join(kept, footerFor(dropped)).length <= budget) break;
    if (!kept.some((p) => p.key === key)) continue;
    kept = kept.filter((p) => p.key !== key);
    dropped.push(key);
  }
  let footer = footerFor(dropped);
  const over = join(kept, footer).length > budget;
  if (over) footer = `${footer ? `${footer}. ` : ""}Over budget: the task, its exit criterion and the rules are never dropped.`;
  const text = join(kept, footer);
  return {
    id,
    state: rec.fm.state,
    review,
    budget,
    chars: text.length,
    task: { id, title: rec.fm.title, exit: rec.fm.exit ?? null, role: rec.fm.role ?? null, tier: rec.fm.tier ?? null, effort: rec.fm.effort ?? null, stamp: rec.fm.stamp ?? null, paths: asList(rec.fm.paths), estimate: rec.fm.estimate ?? null },
    sections: kept.map((p) => ({ key: p.key, title: p.title, text: render(p) })),
    dropped,
    text,
  };
}
