import { liveActivities } from "../activity.mjs";
import { pausedNow, readControl } from "../control.mjs";
import { eligibleTasks } from "../eligibility.mjs";
import { gitTry } from "../git.mjs";
import { gapSummary } from "../gaps.mjs";
import { holders } from "../hygiene.mjs";
import { hostsLines, lanesAndHosts, probeLanes } from "../hosts.mjs";
import { readJournal, runFiles } from "../journal.mjs";
import { bar, calloutText, comparePlans, fmt, forecastText, isLive, overall, percentText, planProgress, roughNote } from "../progress.mjs";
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

export function dashboardModel(ctx, now = new Date()) {
  const { state, lane, actor, machine, store, home, project } = ctx;
  const claimed = lane ? (holders(state, now).find((h) => h.actor === actor && h.state === "claimed") ?? null) : null;
  const progress = planProgress(state, now);
  const plans = progress.plans.sort((a, b) => comparePlans(a, b, true));
  const control = readControl(store.dir, machine.machine);
  const paused = pausedNow(control) ? control : null;
  const runs = machine.lanes
    .filter((l) => l.project === project.project)
    .map((l) => ({ name: l.name, journal: readJournal(runFiles(home, project.project, l.name).journal) }))
    .filter((r) => r.journal)
    .map((r) => ({ lane: r.name, id: r.journal.id, phase: r.journal.phase }));
  const { integrationBranch, landBranch } = project;
  let ahead = null;
  if (landBranch && integrationBranch && landBranch !== integrationBranch) {
    const r = gitTry(["rev-list", "--count", `origin/${integrationBranch}..origin/${landBranch}`], { cwd: lane ? lane.path : project.root });
    ahead = r.code === 0 ? Number(r.stdout.trim()) : null;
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
  return {
    now,
    project: project.project,
    paused,
    landAhead: ahead,
    landBranch: landBranch ?? null,
    integrationBranch: integrationBranch ?? null,
    runs,
    lane: lane ? { name: lane.name, kind: lane.kind ?? "dev", item: claimed?.id ?? null } : null,
    working: holders(state, now),
    plans,
    overall: overall(state, plans.filter(isLive), now),
    velocity: progress.velocity,
    inbox: { total: mail.json.length, items: mail.json.slice(0, SHOWN) },
    needsYou: mail.json.slice(0, NEEDS),
    waitingOnOthers: othersWaiting(state, machine.user),
    gaps: project.gaps ? gapSummary(project, now) : null,
    nextUp: next,
    lanesAndHosts: lanesAndHosts(state, now, liveActivities(store.dir, machine, project.project), probeLanes(machine, project.project)),
    user: machine.user,
  };
}

function isStuck(p) {
  return p.todo.count === 0 && p.inFlight.count === 0 && p.remaining.count > 0;
}

function waitingLine(p) {
  return `waiting on ${p.waiting.map((w) => `${w.who} (${w.count})`).join(", ")}`;
}

function columns(out, rows, width, s) {
  const right = Math.max(0, ...rows.map(([, r]) => [...r].length)) + 2;
  const left = Math.max(8, width - right);
  for (const [title, r] of rows) out.push(`${pad(fit(title, left), left)}${s.dim(`  ${r}`)}`);
}

export function renderDashboard(m, { width = 100, color = false } = {}) {
  const s = styler(color);
  const out = [];
  const heading = (t) => out.push("", s.bold(t));
  const dimLine = (t) => out.push(s.dim(fit(t, width)));
  const head = [m.project];
  if (m.landAhead !== null && m.integrationBranch) {
    head.push(m.landAhead === 0 ? `nothing waiting to be merged into ${m.integrationBranch}` : `${plural(m.landAhead, "commit")} waiting to be merged into ${m.integrationBranch}`);
  }
  out.push(s.bold(fit(head.join("  ·  "), width)));
  if (m.paused) out.push(s.yellow(fit(`paused ${m.paused.pausedUntil ? `until ${m.paused.pausedUntil}` : "until resumed"}: ${m.paused.reason}`, width)));
  if (m.lane) out.push(s.dim(fit(`you are in lane ${m.lane.name} (${m.lane.kind})${m.lane.item ? `, holding ${m.lane.item}` : ""}`, width)));

  heading("Now");
  if (!m.working.length && !m.runs.length) dimLine("nobody holds a task");
  const actorW = Math.min(18, Math.max(0, ...m.working.map((h) => [...h.actor].length)));
  for (const h of m.working) {
    const age = h.ageMs === null ? "?" : ago(h.ageMs);
    const left = `${pad(h.actor, actorW)}  ${h.id}  `;
    const stack = h.stackedOn.length ? `  stacked on ${h.stackedOn.join(", ")}` : "";
    const notes = h.result ? [h.result.red ? "red" : null, h.result.openQuestions ? plural(h.result.openQuestions, "question") : null, h.result.unverified ? "unverified" : null, h.result.needs.includes("no-result") ? "no result" : null].filter(Boolean) : [];
    const right = `${stack}${notes.length ? `  ${notes.join(", ")}` : ""}  ${h.state === "review" ? "review " : ""}${age}${h.stale ? "  stale?" : ""}`;
    const title = fit(h.title, Math.max(8, width - [...left].length - [...right].length));
    out.push(`${left}${title}${right}`.replace("stale?", s.red("stale?")));
    if (h.lastLog) out.push(s.dim(fit(`${" ".repeat(actorW + 2)}${h.lastLog}`, width)));
  }
  for (const r of m.runs) dimLine(`run ${r.lane}: ${r.phase} ${r.id}`);

  const live = m.plans.filter(isLive);
  const stuck = live.filter(isStuck);
  const moving = live.filter((p) => !isStuck(p));
  heading("Plans");
  if (!live.length) dimLine("no plans in progress");
  const keyW = Math.min(16, Math.max(7, ...live.map((p) => [...p.key].length)));
  const barW = width < 80 ? 10 : 20;
  for (const p of moving) {
    const pts = p.total.weight === p.total.count ? "" : " pts";
    const parts = [
      pad(fit(p.key, keyW), keyW),
      bar(p.done.weight, p.inFlight.weight, p.total.weight, barW),
      p.nothingPlanned ? "nothing planned" : `${String(p.percent).padStart(3)}%  ${fmt(p.done.weight)}/${fmt(p.total.weight)}${pts}`,
      p.inFlight.count ? `${p.inFlight.count} in flight` : "",
      p.nothingPlanned ? "" : forecastText(p.forecast, { callout: false }),
    ];
    out.push(paintBar(fit(parts.filter((x) => x !== "").join("  "), width), s));
    if (p.title && p.title !== p.key) out.push(fit(`${" ".repeat(keyW + 2)}${p.title}`, width));
    if (p.waiting.length) out.push(s.dim(fit(`${" ".repeat(keyW + 2)}${[waitingLine(p), p.forecast.ok && p.forecast.waitingWeight > 0 ? calloutText(p.forecast) : ""].filter(Boolean).join("; ")}`, width)));
  }
  if (stuck.length) {
    out.push("", s.dim("Waiting"));
    for (const p of stuck) out.push(s.dim(fit(`  ${pad(fit(p.key, keyW), keyW)}  ${percentText(p)}  ${p.waiting.length ? waitingLine(p) : plural(p.blocked.count, "task") + " blocked"}`, width)));
  }
  if (live.length) {
    const o = m.overall;
    out.push(paintBar(fit(`${pad("overall", keyW)}  ${bar(o.done.weight, o.inFlight.weight, o.total.weight, barW)}  ${String(o.percent).padStart(3)}%  ${forecastText(o.forecast, { callout: false })}`, width), s));
    if (o.forecast.ok && o.forecast.waitingWeight > 0) dimLine(`${" ".repeat(keyW + 2)}${calloutText(o.forecast)}`);
    const rough = roughNote(o);
    if (rough) dimLine(rough);
  }

  heading(`Needs you${m.inbox.total ? ` (${m.inbox.total})` : ""}`);
  if (!m.needsYou.length) dimLine("nothing is waiting for you");
  columns(out, m.needsYou.map((q) => [q.title, `${q.id}${q.dependents ? `  blocks ${q.dependents}` : ""}`]), width, s);

  const others = m.waitingOnOthers ?? [];
  if (others.length) {
    out.push("", s.dim("Waiting on others"));
    for (const o of others) dimLine(`  ${o.who}  ${plural(o.count, "item")}, blocks ${o.blocks}`);
  }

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
  columns(out, m.nextUp.map((t) => [t.title, [t.id, t.tier, t.noModel ? `not startable by the runner: ${t.noModel}` : null].filter(Boolean).join("  ")]), width, s);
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

export function run(ctx) {
  const m = dashboardModel(ctx);
  const text = renderDashboard(m, { width: widthOf(), color: colourWanted() });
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
    text,
    json: {
      project: m.project,
      paused: m.paused,
      landAhead: m.landAhead,
      runs: m.runs,
      lane: m.lane,
      plans,
      inbox: m.inbox,
      working: m.working,
      overall: slim({ ...m.overall, phases: [] }),
      velocity: m.velocity,
      needsYou: m.needsYou,
      waitingOnOthers: m.waitingOnOthers,
      gaps: m.gaps,
      nextUp: m.nextUp,
      lanesAndHosts: m.lanesAndHosts,
    },
  };
}
