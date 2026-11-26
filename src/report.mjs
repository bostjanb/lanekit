import { eligibleTasks } from "./eligibility.mjs";
import { gapSummary } from "./gaps.mjs";
import { holders, staleReviews } from "./hygiene.mjs";
import { bar, calloutText, fmt, comparePlans, overall, planProgress, roughNote } from "./progress.mjs";
import { checkTotals, readStored } from "./result.mjs";
import { hostsLines, lanesAndHosts } from "./hosts.mjs";
import { ago } from "./term.mjs";

const DAY = 86400000;
const NEXT = 3;
const SENTENCE =
  "The forecast divides the remaining work by the average work landed per day over the last 14 days and shows a range from 1.3 times to 0.7 times that speed; with fewer than three recent landings no date is shown.";

export function sinceDefault(now = new Date()) {
  return new Date(now.getTime() - 7 * DAY).toISOString().slice(0, 10);
}

function forecastLine(f, client) {
  if (!f.ok) return f.reason === "nothing remaining" ? "nothing remaining" : "no forecast yet";
  const range = f.from === f.to ? f.from : `${f.from} to ${f.to}`;
  const text = client ? `expected ${range}` : `ETA ${range}`;
  return f.waitingWeight > 0 ? `${text} (${calloutText(f)})` : text;
}

const slim = ({ done, inFlight, total, percent, nothingPlanned }) => ({ done, inFlight, total, percent, nothingPlanned });

const medianOf = (xs) => {
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length === 0 ? null : v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

export function costTable(state, from) {
  const rows = state.records.filter((r) => r.fm.kind === "task" && r.fm.state === "landed" && r.fm.agent_runs !== undefined && Date.parse(r.fm.landed_at ?? "") >= from);
  if (rows.length === 0) return null;
  const group = (keyOf) => {
    const by = new Map();
    for (const r of rows) by.set(keyOf(r), [...(by.get(keyOf(r)) ?? []), r]);
    return [...by]
      .sort(([a], [b]) => (a === "(none)") - (b === "(none)") || a.localeCompare(b))
      .map(([key, list]) => {
        const priced = list.filter((r) => r.fm.agent_cost !== undefined);
        const units = new Set(priced.map((r) => r.fm.agent_cost_unit ?? "unknown"));
        return { key, items: list.length, medianTurns: medianOf(list.map((r) => Number(r.fm.agent_turns ?? 0))), medianCost: medianOf(priced.map((r) => Number(r.fm.agent_cost))), unit: units.size === 0 ? null : units.size === 1 ? [...units][0] : "mixed", reported: priced.length };
      });
  };
  return { byTier: group((r) => r.fm.tier ?? "(none)"), byRole: group((r) => r.fm.role ?? "(none)") };
}

const costCell = (c) => (c.medianCost === null ? "not reported by the agent" : `${fmt(c.medianCost)} ${c.unit}`);

export function reportModel(state, { audience = "team", since, planKey, now = new Date(), gaps = null, activities = [], checkouts = [] }) {
  const client = audience === "client";
  const from = Date.parse(since);
  const tasks = state.records.filter((r) => r.fm.kind === "task");
  const eligible = eligibleTasks(state);
  const label = (r) => (client ? (r.fm.summary ?? r.fm.title) : r.fm.title);
  const hidden = (r) => client && (r.fm.internal === "true" || state.byId.get(r.fm.plan)?.fm.internal === "true");
  const shown = (list) => list.filter((r) => !hidden(r));
  const entry = (r) => (client ? { title: label(r) } : { id: r.stem, title: label(r), actor: r.fm.claimed_by ?? null, state: r.fm.state, stackedOn: r.fm.stacked_on ?? [] });
  const delivery = (r) => {
    const e = entry(r);
    const stored = client ? null : readStored(r.body);
    if (stored && (stored.built.length || stored.checks.length)) Object.assign(e, { built: stored.built, checks: stored.checks.length ? checkTotals(stored) : null });
    return e;
  };
  const progress = planProgress(state, now);
  const visible = progress.plans.filter((p) => p.state !== "dropped" && !(client && p.internal) && (planKey === undefined || p.key === planKey));
  const kept = new Set();
  const plans = visible
    .sort((a, b) => comparePlans(a, b))
    .map((p) => {
      const mine = tasks.filter((r) => r.fm.plan === p.key);
      const delivered = mine.filter((r) => r.fm.state === "landed" && Date.parse(r.fm.landed_at ?? "") >= from);
      const waiting = p.waiting
        .filter((w) => !client || (w.who !== "user" && w.who !== "unassigned"))
        .map((w) => ({ who: w.who, items: w.items.filter((i) => !(client && i.internal)).map((i) => ({ ...(client ? {} : { id: i.id }), title: client ? (i.summary ?? i.title) : i.title })) }))
        .filter((w) => w.items.length);
      return {
        key: client ? undefined : p.key,
        title: p.title,
        state: p.state,
        summary: p.summary,
        group: slim(p),
        delivered: shown(delivered).map(delivery),
        deliveredCount: delivered.length,
        inProgress: shown(mine.filter((r) => ["claimed", "review", "needs-input"].includes(r.fm.state))).map(entry),
        next: shown(eligible.filter((r) => r.fm.plan === p.key)).slice(0, NEXT).map(entry),
        waiting,
        forecast: forecastLine(p.forecast, client),
        shown: p.state !== "done" || delivered.length > 0,
        planKey: p.key,
      };
    })
    .filter((p) => p.shown);
  for (const p of plans) kept.add(p.planKey);
  const total = overall(state, visible.filter((p) => kept.has(p.key)), now);
  const model = { audience, project: state.config.project ?? null, generated: now.toISOString().slice(0, 10), since, overall: slim(total), overallForecast: forecastLine(total.forecast, client), rough: roughNote(total), plans, sentence: SENTENCE };
  if (gaps) {
    const blocking = gaps.blocking.map((b) => (client ? { sentence: b.sentence } : { id: b.id, sentence: b.sentence, surface: b.surface }));
    model.gaps = { open: gaps.open, bySeverity: gaps.bySeverity, blocking, ...(client ? {} : { notReverified: gaps.notReverified, trend: gaps.trend }) };
  }
  if (!client) {
    model.cost = costTable(state, from);
    if (model.cost === null) delete model.cost;
    model.lanesAndHosts = lanesAndHosts(state, now, activities, checkouts);
    model.stale = holders(state, now).filter((h) => h.stale).map((h) => `${h.id} (${h.actor}, ${ago(h.ageMs)})`);
    model.staleReviews = staleReviews(state, now).map((h) => `${h.id} (${h.actor}, ${ago(h.ageMs)})`);
  }
  for (const p of model.plans) {
    delete p.shown;
    delete p.planKey;
  }
  return model;
}

const gapLine = (b) => (b.id ? `${b.id}: ${b.sentence} (${b.surface.join(", ")})` : b.sentence);

function gapFacts(g) {
  const facts = [];
  if (g.notReverified) facts.push(`${g.notReverified} not re-verified`);
  if (g.trend) facts.push(`${g.trend.opened} opened and ${g.trend.closed} closed in the last ${g.trend.days} days`);
  return facts.join("; ");
}

const pct = (g) => (g.nothingPlanned ? "nothing planned" : `${g.percent}%`);
const counts = (g) => `${g.done.count} of ${g.total.count} items`;
const doneLine = (e) => `${line(e)}${e.built?.length ? ` - built: ${e.built.join("; ")}` : ""}${e.checks ? ` - checks ${e.checks.passed}/${e.checks.total}` : ""}`;
const line = (e) => (e.id ? `${e.title} (${e.id}${e.actor ? `, ${e.actor}` : ""}${e.stackedOn?.length ? `, stacked on ${e.stackedOn.join(" ")}` : ""})` : e.title);

export function renderMarkdown(m, project) {
  const client = m.audience === "client";
  const out = [`# ${project} progress report`, "", `Generated ${m.generated}. Changes since ${m.since}.`, "", "## Overall", ""];
  out.push(`\`${bar(m.overall.done.weight, m.overall.inFlight.weight, m.overall.total.weight, 20)}\` ${pct(m.overall)} (${counts(m.overall)})`, "", `Forecast: ${m.overallForecast}`);
  if (m.rough) out.push("", `_${m.rough}_`);
  for (const p of m.plans) {
    out.push("", `## ${p.title}${p.key ? ` (${p.key})` : ""}`, "");
    if (p.summary) out.push(p.summary, "");
    out.push(`\`${bar(p.group.done.weight, p.group.inFlight.weight, p.group.total.weight, 20)}\` ${pct(p.group)} (${counts(p.group)})`, "", `Forecast: ${p.forecast}`);
    const list = (head, items, fmt = line) => items.length && out.push("", `**${head}**`, "", ...items.map((i) => `- ${fmt(i)}`));
    list(`Delivered since ${m.since}`, p.delivered, doneLine);
    list("In progress", p.inProgress);
    list("Next", p.next);
    if (p.waiting.length) {
      out.push("", "**Waiting on**", "");
      for (const w of p.waiting) for (const i of w.items) out.push(client ? `- Waiting on ${w.who}: ${i.title}` : `- ${w.who}: ${line(i)}`);
    }
  }
  if (m.gaps) {
    const g = m.gaps;
    out.push("", "## Gaps", "");
    if (client) out.push(`${g.open} open: ${Object.entries(g.bySeverity).filter(([, n]) => n > 0).map(([sev, n]) => `${n} ${sev}`).join(", ") || "none"}.`);
    else {
      out.push("| Severity | Open |", "| --- | --- |", ...Object.entries(g.bySeverity).map(([sev, n]) => `| ${sev} | ${n} |`));
      if (gapFacts(g)) out.push("", `${gapFacts(g)}.`);
    }
    if (g.blocking.length) out.push("", "**Blocking**", "", ...g.blocking.map((b) => `- ${gapLine(b)}`));
  }
  if (m.cost) {
    out.push("", "## Cost of delivered work", "", "Cost is what the agent reported; it may be absent.");
    for (const [head, rows] of [["Tier", m.cost.byTier], ["Role", m.cost.byRole]]) {
      out.push("", `| ${head} | Items | Median turns | Median cost |`, "| --- | --- | --- | --- |", ...rows.map((c) => `| ${c.key} | ${c.items} | ${fmt(c.medianTurns)} | ${costCell(c)} |`));
    }
  }
  if (!client) {
    out.push("", "## Lanes and hosts", "", "| Machine or lane | Now | History |", "| --- | --- | --- |");
    for (const h of hostsLines(m.lanesAndHosts, { ago })) {
      out.push(`| **${h.machine}** | ${h.summary.split("  ")[0]} | ${h.summary.split("  ").slice(1).join("  ")} |`);
      for (const a of h.actors) out.push(`| ${a.actor} | ${a.now} | ${a.stat} |`);
    }
  }
  if (!client && (m.stale.length || m.staleReviews.length)) {
    out.push("", "## Needs attention", "");
    for (const s of m.stale) out.push(`- Claim older than 24h: ${s}`);
    for (const s of m.staleReviews) out.push(`- Review older than 48h: ${s}`);
  }
  out.push("", "---", "", m.sentence);
  return `${out.join("\n")}\n`;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function cssBar(g) {
  const t = g.total.weight || 1;
  const d = (100 * g.done.weight) / t;
  const f = (100 * g.inFlight.weight) / t;
  return `<div class="bar" role="img" aria-label="${esc(pct(g))}"><span class="done" style="width:${d.toFixed(1)}%"></span><span class="flight" style="width:${f.toFixed(1)}%"></span></div>`;
}

const STYLE = `:root{--bg:#fff;--fg:#1a1d21;--muted:#5f6b7a;--line:#d9dee5;--done:#2f8f5b;--flight:#d9a62e;--rest:#e6eaef}
@media (prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e8ebee;--muted:#9aa5b1;--line:#2b3138;--done:#4cc38a;--flight:#e6b84a;--rest:#2b3138}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:52rem;margin:0 auto;padding:2rem 1rem}h1{margin:0}h2{margin:2rem 0 .25rem;font-size:1.25rem}
.meta,.note,footer{color:var(--muted);font-size:.9rem}.bar{display:flex;height:.9rem;background:var(--rest);border-radius:.45rem;overflow:hidden;margin:.5rem 0}
.done{background:var(--done)}.flight{background:var(--flight)}.pct{font-weight:600}h3{margin:1rem 0 .25rem;font-size:1rem}
ul{margin:0;padding-left:1.25rem}section{border-top:1px solid var(--line)}footer{border-top:1px solid var(--line);margin-top:2rem;padding-top:1rem}
@media print{@page{size:A4;margin:15mm}body{background:#fff;color:#000;font-size:11pt}section{break-inside:avoid}.bar,.done,.flight{print-color-adjust:exact;-webkit-print-color-adjust:exact}}`;

export function renderHtml(m, project) {
  const client = m.audience === "client";
  const list = (head, items, fmt = line) => (items.length ? `<h3>${esc(head)}</h3><ul>${items.map((i) => `<li>${esc(fmt(i))}</li>`).join("")}</ul>` : "");
  const sections = m.plans
    .map((p) => {
      const waiting = p.waiting.flatMap((w) => w.items.map((i) => (client ? `Waiting on ${w.who}: ${i.title}` : `${w.who}: ${line(i)}`)));
      return `<section><h2>${esc(p.title)}${p.key ? ` <span class="meta">${esc(p.key)}</span>` : ""}</h2>${p.summary ? `<p>${esc(p.summary)}</p>` : ""}${cssBar(p.group)}<p><span class="pct">${esc(pct(p.group))}</span> <span class="meta">${esc(counts(p.group))}. Forecast: ${esc(p.forecast)}</span></p>${list(`Delivered since ${m.since}`, p.delivered, doneLine)}${list("In progress", p.inProgress)}${list("Next", p.next)}${list("Waiting on", waiting, (x) => x)}</section>`;
    })
    .join("");
  const gaps = m.gaps
    ? `<section><h2>Gaps</h2><p>${esc(client ? `${m.gaps.open} open: ${Object.entries(m.gaps.bySeverity).filter(([, n]) => n > 0).map(([sev, n]) => `${n} ${sev}`).join(", ") || "none"}.` : Object.entries(m.gaps.bySeverity).map(([sev, n]) => `${n} ${sev}`).join(", ") + (gapFacts(m.gaps) ? `. ${gapFacts(m.gaps)}` : "") + ".")}</p>${list("Blocking", m.gaps.blocking, gapLine)}</section>`
    : "";
  const cost = m.cost ? `<section><h2>Cost of delivered work</h2><p class="note">Cost is what the agent reported; it may be absent.</p>${[["Tier", m.cost.byTier], ["Role", m.cost.byRole]].map(([head, rows]) => `<h3>${head}</h3><ul>${rows.map((c) => `<li>${esc(c.key)}: ${c.items} item(s), median turns ${esc(fmt(c.medianTurns))}, median cost ${esc(costCell(c))}</li>`).join("")}</ul>`).join("")}</section>` : "";
  const hosts = client ? "" : `<section><h2>Lanes and hosts</h2><ul>${hostsLines(m.lanesAndHosts, { ago }).map((h) => `<li>${esc(h.machine)}: ${esc(h.summary)}<ul>${h.actors.map((a) => `<li>${esc(a.actor)}: ${esc(a.now)}; ${esc(a.stat)}</li>`).join("")}</ul></li>`).join("")}</ul></section>`;
  const attention = !client && (m.stale.length || m.staleReviews.length) ? `<section><h2>Needs attention</h2><ul>${[...m.stale.map((s) => `Claim older than 24h: ${s}`), ...m.staleReviews.map((s) => `Review older than 48h: ${s}`)].map((s) => `<li>${esc(s)}</li>`).join("")}</ul></section>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(project)} progress report</title><style>${STYLE}</style></head>
<body><main><header><h1>${esc(project)}</h1><p class="meta">Progress report generated ${esc(m.generated)}. Changes since ${esc(m.since)}.</p></header>
<section><h2>Overall</h2>${cssBar(m.overall)}<p><span class="pct">${esc(pct(m.overall))}</span> <span class="meta">${esc(counts(m.overall))}. Forecast: ${esc(m.overallForecast)}</span></p>${m.rough ? `<p class="note">${esc(m.rough)}</p>` : ""}</section>
${sections}${gaps}${cost}${hosts}${attention}<footer>${esc(m.sentence)}</footer></main></body></html>
`;
}
