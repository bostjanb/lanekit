import fs from "node:fs";
import path from "node:path";
import { liveActivities } from "../activity.mjs";
import { aheadLine, workAhead } from "../branches.mjs";
import { pausedNow } from "../control.mjs";
import { pauseFor, pauseOf, readPortfolio } from "../portfolio.mjs";
import { eligibleTasks } from "../eligibility.mjs";
import { gitTry } from "../git.mjs";
import { gapSummary } from "../gaps.mjs";
import { hintFacts, hints } from "../hints.mjs";
import { holders } from "../hygiene.mjs";
import { fleetHosts, fleetLine, hostsLines, lanesAndHosts, probeLanes, profileHosts } from "../hosts.mjs";
import { readJournal, runFiles } from "../journal.mjs";
import { bar, comparePlans, fmt, isLive, landedWithin, overall, percentText, planProgress, roughNote } from "../progress.mjs";
import { ago, colourWanted, fit, pad, paintBar, plural, styler, widthOf } from "../term.mjs";
import { resolveModel } from "../tiers.mjs";
import { run as inbox } from "./inbox.mjs";

export const meta = {
  usage: "lk",
  summary: "Dashboard: who is working on what, plan progress, what needs you, what is next",
  mode: "read",
  options: {},
};

const SHOWN = 10;
const NEEDS = 5;
const NEXT = 3;
const OTHERS = 5;
const BLOCKING_SHOWN = 5;
const PLANS_SHOWN = 6;
const BRIEF_CLAIMS = 5;
const BRIEF_WIDTH = 160;
export const LANDED_DAYS = 7;

function slim(p) {
  const { phases, waiting, ...rest } = p;
  return { ...rest, waiting: waiting.map((w) => ({ who: w.who, count: w.count })), phases: phases.map(({ waiting: _w, ...x }) => x) };
}

function othersWaiting(state, user) {
  const by = new Map();
  for (const r of inbox({ state, values: {} }).json) {
    if (r.waits_on === user) continue;
    const who = r.waits_on ?? "unassigned";
    const g = by.get(who) ?? { who, count: 0, blocks: 0 };
    g.count += 1;
    g.blocks += r.dependents;
    by.set(who, g);
  }
  return [...by.values()].sort((a, b) => b.blocks - a.blocks || b.count - a.count || a.who.localeCompare(b.who)).slice(0, OTHERS);
}

// Review is counted per actor, oldest first: one line each, however many tasks wait there.
function reviewByActor(held) {
  const by = new Map();
  for (const h of held) {
    const g = by.get(h.actor) ?? { actor: h.actor, count: 0, attention: 0, oldestAgeMs: null, oldestSince: null };
    g.count += 1;
    if (h.result.needs.length) g.attention += 1;
    if (h.ageMs !== null && (g.oldestAgeMs === null || h.ageMs > g.oldestAgeMs)) Object.assign(g, { oldestAgeMs: h.ageMs, oldestSince: h.claimedAt });
    by.set(h.actor, g);
  }
  return [...by.values()].sort((a, b) => (b.oldestAgeMs ?? -1) - (a.oldestAgeMs ?? -1) || a.actor.localeCompare(b.actor));
}

function syncAge(store, now) {
  try {
    return Math.max(0, now.getTime() - fs.statSync(path.join(store.dir, ".git", "lanekit-synced")).mtimeMs);
  } catch {
    return null;
  }
}

export function dashboardModel(ctx, now = new Date(), { withHints = true } = {}) {
  const { state, lane, actor, machine, store, home, project } = ctx;
  const held = holders(state, now);
  const claimed = lane ? (held.find((h) => h.actor === actor && h.state === "claimed") ?? null) : null;
  const progress = planProgress(state, now);
  const plans = progress.plans.sort((a, b) => comparePlans(a, b, true));
  const control = pauseOf(machine, home, store.dir);
  const paused = pausedNow(control) ? control : null;
  const runs = machine.lanes
    .filter((l) => l.project === project.project)
    .map((l) => ({ name: l.name, journal: readJournal(runFiles(home, project.project, l.name).journal) }))
    .filter((r) => r.journal)
    .map((r) => ({ lane: r.name, id: r.journal.id, phase: r.journal.phase }));
  const { integrationBranch, landBranch } = project;
  let ahead = null;
  let bundles = null;
  if (landBranch && integrationBranch && landBranch !== integrationBranch) {
    const cwd = lane ? lane.path : project.root;
    const r = gitTry(["rev-list", "--count", `origin/${integrationBranch}..origin/${landBranch}`], { cwd });
    ahead = r.code === 0 ? Number(r.stdout.trim()) : null;
    bundles = ahead === null ? null : workAhead(cwd, integrationBranch, landBranch, now.getTime());
  }
  const mail = inbox({ state, values: { who: machine.user } });
  const next = eligibleTasks(state, lane ? (lane.kind ?? "dev") : undefined)
    .slice(0, NEXT)
    .map((r) => ({
      id: r.stem,
      title: r.fm.title,
      tier: r.fm.tier ?? null,
      role: r.fm.role ?? null,
      effort: r.fm.effort ?? null,
      noModel: project.run ? resolveModel(project, r).why : null,
    }));
  const hostModel = lanesAndHosts(state, now, liveActivities(store.dir, machine, project.project), probeLanes(machine, project.project));
  return {
    now,
    project: project.project,
    machine: machine.machine,
    syncAgeMs: syncAge(store, now),
    paused,
    landAhead: ahead,
    landBundles: bundles,
    landBranch: landBranch ?? null,
    integrationBranch: integrationBranch ?? null,
    runs,
    lane: lane ? { name: lane.name, kind: lane.kind ?? "dev", item: claimed?.id ?? null, title: claimed?.title ?? null } : null,
    working: held.filter((h) => h.state === "claimed"),
    review: reviewByActor(held.filter((h) => h.state === "review")),
    landed: landedWithin(state, LANDED_DAYS, now),
    hints: withHints ? hints(hintFacts(ctx, mail.json.length)) : [],
    plans,
    overall: overall(state, plans.filter(isLive), now),
    velocity: progress.velocity,
    inbox: { total: mail.json.length, items: mail.json.slice(0, SHOWN) },
    needsYou: mail.json.slice(0, NEEDS),
    waitingOnOthers: othersWaiting(state, machine.user),
    gaps: project.gaps ? gapSummary(project, now) : null,
    nextUp: next,
    lanesAndHosts: hostModel,
    fleet: fleetHosts(hostModel, profileHosts(store.dir), now, { paused: pauseFor(readPortfolio(machine, home), store.dir, project.project) }),
    user: machine.user,
  };
}

function isStuck(p) {
  return p.todo.count === 0 && p.inFlight.count === 0 && p.remaining.count > 0;
}

function waitingLine(p) {
  return `waiting on ${p.waiting.map((w) => `${w.who} (${w.count})`).join(", ")}`;
}

function columns(out, rows, width, s, mark) {
  const right = Math.max(0, ...rows.map(([, r]) => [...r].length)) + 2;
  const left = Math.max(8, width - right);
  for (const [title, r, id] of rows) {
    mark("item", id);
    out.push(`${pad(fit(title, left), left)}${s.dim(`  ${r}`)}`);
  }
}

const stamp = (now) => `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;

function headLine(m) {
  return [m.project, m.machine, stamp(m.now), m.syncAgeMs === null ? "not synced" : `synced ${ago(m.syncAgeMs)} ago`].join("  ·  ");
}

const mergeLine = (m) => aheadLine(m.landBranch, m.integrationBranch, m.landBundles) ?? (m.landAhead === 0 ? `nothing waiting to be merged into ${m.integrationBranch}` : `${plural(m.landAhead, "commit")} waiting to be merged into ${m.integrationBranch}`);
const reviewLine = (g) => `${g.count} in review${g.oldestAgeMs === null ? "" : `, oldest ${ago(g.oldestAgeMs)}`}${g.attention ? `, ${g.attention} ${g.attention === 1 ? "needs" : "need"} a look: lk results` : ""}`;
const landedLine = (m) => `landed in ${LANDED_DAYS} days: ${m.landed}`;

// A plan that is not marked done but has all its planned work landed.
const isComplete = (p) => !p.nothingPlanned && p.remaining.count === 0;

// The plans the dashboard does not list, in one line.
export function foldedPlans(m) {
  const live = m.plans.filter(isLive);
  const counts = [
    [m.plans.filter((p) => p.state === "done").length, "done"],
    [m.plans.filter((p) => p.state === "dropped").length, "dropped"],
    [live.filter(isComplete).length, "complete"],
    [live.filter((p) => p.nothingPlanned && p.state !== "draft").length, "with nothing planned"],
  ].filter(([n]) => n > 0);
  return counts.length ? `plans not listed: ${counts.map(([n, what]) => `${n} ${what}`).join(", ")} (lk plans)` : null;
}

// `refs`, when given, is a Map that receives what each row is about: line index -> { kind, id }.
export function renderDashboard(m, { width = 100, color = false, refs = null } = {}) {
  const s = styler(color);
  const out = [];
  const mark = (kind, id) => refs?.set(out.length, { kind, id });
  const heading = (t) => out.push("", s.bold(t));
  const dimLine = (t) => out.push(s.dim(fit(t, width)));
  out.push(s.bold(fit(headLine(m), width)));
  if (m.landAhead !== null && m.integrationBranch) dimLine(mergeLine(m));
  if (m.paused) out.push(s.yellow(fit(`paused ${m.paused.pausedUntil ? `until ${m.paused.pausedUntil}` : "until resumed"}: ${m.paused.reason}`, width)));
  if (m.lane) out.push(s.dim(fit(`you are in lane ${m.lane.name} (${m.lane.kind})${m.lane.item ? `, holding ${m.lane.item}` : ""}`, width)));
  for (const h of m.hints) out.push(s.yellow(fit(`hint: ${h}`, width)));

  heading("Now");
  if (!m.working.length && !m.review.length && !m.runs.length) dimLine("nobody holds a task");
  const actorW = Math.min(18, Math.max(0, ...[...m.working, ...m.review].map((h) => [...h.actor].length)));
  for (const h of m.working) {
    const age = h.ageMs === null ? "?" : ago(h.ageMs);
    const left = `${pad(h.actor, actorW)}  ${h.id}  `;
    const right = `${h.stackedOn.length ? `  stacked on ${h.stackedOn.join(", ")}` : ""}  ${age}${h.stale ? "  stale?" : ""}`;
    const title = fit(h.title, Math.max(8, width - [...left].length - [...right].length));
    mark("item", h.id);
    out.push(`${left}${title}${right}`.replace("stale?", s.red("stale?")));
    if (h.lastLog) out.push(s.dim(fit(`${" ".repeat(actorW + 2)}${h.lastLog}`, width)));
  }
  for (const g of m.review) out.push(fit(`${pad(g.actor, actorW)}  ${reviewLine(g)}`, width));
  for (const r of m.runs) dimLine(`run ${r.lane}: ${r.phase} ${r.id}`);

  const live = m.plans.filter(isLive);
  const drafts = live.filter((p) => p.state === "draft");
  const open = live.filter((p) => p.state !== "draft" && !isComplete(p) && !p.nothingPlanned);
  const rows = [...open.filter((p) => !isStuck(p)), ...open.filter(isStuck)];
  heading("Plans");
  if (!open.length && !drafts.length) dimLine("no plans in progress");
  const shown = rows.slice(0, PLANS_SHOWN);
  const keyW = Math.min(16, Math.max(7, ...shown.map((p) => [...p.key].length)));
  const barW = width < 80 ? 10 : 20;
  for (const p of shown) {
    const pts = p.total.weight === p.total.count ? "" : " pts";
    const parts = [
      pad(fit(p.key, keyW), keyW),
      bar(p.done.weight, p.inFlight.weight, p.total.weight, barW),
      `${String(p.percent).padStart(3)}%  ${fmt(p.done.weight)}/${fmt(p.total.weight)}${pts}`,
      p.inFlight.count ? `${p.inFlight.count} in flight` : "",
      isStuck(p) && !p.waiting.length ? `${plural(p.blocked.count, "task")} blocked` : "",
      p.waiting.length ? waitingLine(p) : "",
      p.state === "paused" || p.state === "waiting" ? "paused" : "",
      p.title && p.title !== p.key ? p.title : "",
    ];
    const line = paintBar(fit(parts.filter((x) => x !== "").join("  "), width), s);
    mark("plan", p.key);
    out.push(isStuck(p) ? s.dim(line) : line);
  }
  if (rows.length > shown.length) dimLine(`and ${plural(rows.length - shown.length, "more plan")}: lk plans`);
  for (const p of drafts) mark("plan", p.key), dimLine(`draft  ${p.key}${p.title && p.title !== p.key ? `  ${p.title}` : ""}  needs planning`);
  if (live.length) {
    const o = m.overall;
    out.push(paintBar(fit(`${pad("overall", keyW)}  ${bar(o.done.weight, o.inFlight.weight, o.total.weight, barW)}  ${String(o.percent).padStart(3)}%  ${landedLine(m)}`, width), s));
    const rough = roughNote(o);
    if (rough) dimLine(rough);
  } else dimLine(landedLine(m));
  const folded = foldedPlans(m);
  if (folded) dimLine(folded);

  heading(`Needs you${m.inbox.total ? ` (${m.inbox.total})` : ""}`);
  if (!m.needsYou.length) dimLine("nothing is waiting for you");
  columns(out, m.needsYou.map((q) => [q.title, `${q.id}${q.dependents ? `  blocks ${q.dependents}` : ""}`, q.id]), width, s, mark);

  const others = m.waitingOnOthers ?? [];
  if (others.length) dimLine(`waiting on others: ${others.map((o) => `${o.who} ${o.count} (blocks ${o.blocks})`).join(", ")}`);

  if (m.gaps) {
    const g = m.gaps;
    heading("Gaps");
    if (!g.open) dimLine(g.unreadable ? `no readable open gaps; ${plural(g.unreadable, "file")} unreadable` : "no open gaps");
    else {
      const parts = [`${g.open} open: ${Object.entries(g.bySeverity).filter(([, n]) => n > 0).map(([sev, n]) => `${n} ${sev}`).join(", ")}`];
      if (g.notReverified) parts.push(`${g.notReverified} not re-verified`);
      if (g.unreadable) parts.push(`${g.unreadable} unreadable`);
      out.push(fit(parts.join("  ·  "), width));
      if (g.trend) dimLine(`last ${g.trend.days} days: ${g.trend.opened} opened, ${g.trend.closed} closed`);
      for (const b of g.blocking.slice(0, BLOCKING_SHOWN)) out.push(fit(`  ${b.id}  ${b.sentence}`, width));
      if (g.blocking.length > BLOCKING_SHOWN) dimLine(`  and ${g.blocking.length - BLOCKING_SHOWN} more blocking`);
    }
  }

  heading("Next up");
  if (!m.nextUp.length) dimLine("no eligible tasks");
  const hosts = hostsLines(m.lanesAndHosts, { ago });
  columns(out, m.nextUp.map((t) => [t.title, [t.id, t.tier, t.noModel ? `not startable by the runner: ${t.noModel}` : null].filter(Boolean).join("  "), t.id]), width, s, mark);
  if (m.fleet?.length) {
    heading("Hosts");
    const w = Math.min(20, Math.max(...m.fleet.map((h) => [...h.host].length)));
    for (const h of m.fleet) out.push(fit(`${pad(h.host, w)}  ${fleetLine(h, ago)}`, width));
  }
  if (hosts.length) {
    heading("Lanes and hosts");
    const w = Math.min(20, Math.max(...hosts.flatMap((h) => [[...h.machine].length, ...h.actors.map((a) => [...a.actor].length + 2)])));
    for (const h of hosts) {
      out.push(fit(`${pad(h.machine, w)}  ${h.summary}`, width));
      for (const a of h.actors) dimLine(`  ${pad(a.actor, w - 2)}  ${a.now}  ${a.stat}`);
    }
  }
  return out.join("\n");
}

// A few lines for an agent, under 2 KB: where it is, what it holds, what is next.
export function renderBrief(m) {
  const line = (t) => fit(t, BRIEF_WIDTH);
  const out = [line(headLine(m))];
  if (m.lane) out.push(line(`lane ${m.lane.name} (${m.lane.kind}): ${m.lane.item ? `holding ${m.lane.item} ${m.lane.title}` : "no claimed task"}`));
  if (m.paused) out.push(line(`paused ${m.paused.pausedUntil ? `until ${m.paused.pausedUntil}` : "until resumed"}: ${m.paused.reason}`));
  const inReview = m.review.reduce((n, g) => n + g.count, 0);
  out.push(line(`now: ${m.working.length} claimed, ${inReview} in review; needs you: ${m.inbox.total}; ${landedLine(m)}`));
  const claims = m.working.slice(0, BRIEF_CLAIMS).map((h) => `${h.actor} ${h.id}${h.ageMs === null ? "" : ` ${ago(h.ageMs)}`}${h.stale ? " stale?" : ""}`);
  if (m.working.length > BRIEF_CLAIMS) claims.push(`and ${m.working.length - BRIEF_CLAIMS} more`);
  if (claims.length) out.push(line(`claimed: ${claims.join("; ")}`));
  out.push(...(m.nextUp.length ? m.nextUp.map((t) => line(`next: ${t.id}${t.tier ? ` [${t.tier}]` : ""} ${t.title}`)) : ["next: no eligible tasks"]));
  out.push(...m.hints.map((h) => line(`hint: ${h}`)));
  return out.join("\n");
}

export function dashboardJson(ctx, m) {
  const progressOf = new Map(m.plans.map((p) => [p.key, slim(p)]));
  const plans = ctx.state.records
    .filter((r) => r.fm.kind === "plan")
    .sort((a, b) => a.stem.localeCompare(b.stem))
    .map((p) => {
      const items = ctx.state.records.filter((r) => r.fm.kind !== "plan" && r.fm.plan === p.stem);
      const n = (s) => items.filter((r) => r.fm.state === s).length;
      return { plan: p.stem, state: p.fm.state, open: n("open"), claimed: n("claimed"), review: n("review"), progress: progressOf.get(p.stem) };
    });
  return {
    project: m.project,
    machine: m.machine,
    syncAgeMs: m.syncAgeMs,
    paused: m.paused,
    landAhead: m.landAhead,
    landBundles: m.landBundles,
    runs: m.runs,
    lane: m.lane,
    plans,
    inbox: m.inbox,
    working: m.working,
    review: m.review,
    landed: m.landed,
    hints: m.hints,
    overall: slim({ ...m.overall, phases: [] }),
    velocity: m.velocity,
    needsYou: m.needsYou,
    waitingOnOthers: m.waitingOnOthers,
    gaps: m.gaps,
    nextUp: m.nextUp,
    lanesAndHosts: m.lanesAndHosts,
    fleet: m.fleet,
  };
}

export function run(ctx) {
  const m = dashboardModel(ctx);
  return { text: renderDashboard(m, { width: widthOf(), color: colourWanted() }), json: dashboardJson(ctx, m) };
}
