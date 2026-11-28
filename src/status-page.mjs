import fs from "node:fs";
import path from "node:path";
import { aheadLine } from "./branches.mjs";
import { readControls, pausedNow } from "./control.mjs";
import { UsageError } from "./errors.mjs";
import { NEEDS_TEXT } from "./hygiene.mjs";
import { hostsLines } from "./hosts.mjs";
import { bar, fmt, isLive, percentText, roughNote } from "./progress.mjs";
import { ago, plural } from "./term.mjs";
import { dashboardModel, LANDED_DAYS } from "./commands/overview.mjs";
import { digestItems, digestText } from "./commands/inbox.mjs";
import { resultsModel } from "./commands/results.mjs";

export const DEFAULT_OUT = "STATUS.md";
export const RESULT_DAYS = 7;
const RESERVED = ["items", "plans", "control", "activity", "counters.json"];
const GENERATED = /^Generated .*$/m;

export function checkOut(out) {
  const norm = path.posix.normalize(out.replaceAll("\\", "/"));
  if (path.isAbsolute(out) || norm.startsWith("../") || norm === ".." || !norm.endsWith(".md") || RESERVED.includes(norm.split("/")[0])) {
    throw new UsageError(`--out must be a .md path inside the store, outside ${RESERVED.join(", ")}`);
  }
  return norm;
}

// Times are absolute, never "3h ago", so a page written again an hour later with nothing
// changed is the same page; only the Generated line moves, and it is left out of the
// comparison.
const at = (iso) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "unknown time");

function lanesLines(m) {
  const out = [];
  const lines = hostsLines(m.lanesAndHosts, { ago });
  m.lanesAndHosts.machines.forEach((host, i) => {
    out.push(`- **${host.machine}**: ${lines[i].summary.replace(/ {2,}/g, " · ")}`);
    for (const a of host.actors) {
      const x = a.activity;
      let now;
      if (x && !x.stale) {
        const claim = a.current && !x.text.includes(a.current.id) ? `holds ${a.current.id}; ` : "";
        now = `${claim}${x.text} since ${at(x.since)}, heartbeat current`;
      } else if (a.current) {
        now = `${a.current.id} since ${at(m.claimedAt.get(a.current.id))}`;
      } else now = a.idleSince ? `idle since ${at(a.idleSince)}` : "idle";
      if (x?.stale) now += `, no heartbeat since ${at(x.heartbeat)}`;
      out.push(`  - ${a.actor}: ${now}`);
    }
  });
  return out;
}

export function statusPageModel(ctx, now = new Date()) {
  const m = dashboardModel({ ...ctx, lane: null }, now, { withHints: false });
  const since = new Date(now.getTime() - RESULT_DAYS * 86400000);
  const results = resultsModel(ctx.state, since, now);
  const open = ctx.state.records.filter((r) => ((r.fm.kind === "question" && r.fm.state === "open") || (r.fm.kind === "task" && r.fm.state === "needs-input")) && r.fm.waits_on === ctx.machine.user);
  const paused = readControls(ctx.store.dir).filter((c) => pausedNow(c, now.getTime()));
  return { ...m, paused, results, since, digest: digestItems(ctx.state, open), claimedAt: new Map(ctx.state.records.map((r) => [r.stem, r.fm.claimed_at ?? null])), machineName: ctx.machine.machine };
}

export function renderStatusPage(m) {
  const out = [`# ${m.project} status`, "", `Generated ${at(m.now.toISOString())} by ${m.machineName}.`];
  const section = (title, lines, none) => out.push("", `## ${title}`, "", ...(lines.length ? lines : [none]));
  const head = [];
  const bundled = aheadLine(m.landBranch, m.integrationBranch, m.landBundles);
  if (bundled) head.push(`${bundled}.`);
  else if (m.landAhead !== null && m.integrationBranch) head.push(m.landAhead === 0 ? `Nothing waiting to be merged into ${m.integrationBranch}.` : `${plural(m.landAhead, "commit")} waiting to be merged into ${m.integrationBranch}.`);
  for (const c of m.paused) head.push(`**${c.machine} is paused ${c.pausedUntil ? `until ${at(c.pausedUntil)}` : "until resumed"}**: ${c.reason}.`);
  if (head.length) out.push("", ...head);

  section(
    "Now",
    [
      ...m.working.map((h) => `- ${h.id} ${h.title} · ${h.actor} · claimed since ${at(h.claimedAt)}${h.stale ? " · stale?" : ""}${h.stackedOn.length ? ` · stacked on ${h.stackedOn.join(", ")}` : ""}`),
      ...m.review.map((g) => `- ${g.actor} · ${g.count} in review${g.oldestSince ? `, oldest since ${at(g.oldestSince)}` : ""}${g.attention ? `, ${g.attention} ${g.attention === 1 ? "needs" : "need"} a look` : ""}`),
    ],
    "Nobody holds a task.",
  );

  const live = m.plans.filter(isLive);
  const drafts = live.filter((p) => p.state === "draft");
  const plans = live.filter((p) => p.state !== "draft").map((p) => {
    const lines = [`- **${p.key}** \`${bar(p.done.weight, p.inFlight.weight, p.total.weight, 10)}\` ${percentText(p)}${p.nothingPlanned ? "" : ` · ${fmt(p.done.weight)}/${fmt(p.total.weight)}`}${p.inFlight.count ? ` · ${p.inFlight.count} in flight` : ""}`];
    if (p.title && p.title !== p.key) lines.push(`  ${p.title}`);
    if (p.state === "paused" || p.state === "waiting") lines.push("  Paused");
    if (p.waiting.length) lines.push(`  Waiting on ${p.waiting.map((w) => `${w.who} (${w.count})`).join(", ")}`);
    return lines.join("\n");
  });
  if (live.length) {
    const o = m.overall;
    plans.push(`- **overall** \`${bar(o.done.weight, o.inFlight.weight, o.total.weight, 10)}\` ${o.percent}%`);
    if (roughNote(o)) plans.push(`  _${roughNote(o)}_`);
  }
  for (const p of drafts) plans.push(`- Draft **${p.key}**${p.title && p.title !== p.key ? `: ${p.title}` : ""}, needs planning`);
  const finished = ["done", "dropped"].map((state) => [m.plans.filter((p) => p.state === state).length, state]).filter(([n]) => n > 0);
  if (finished.length) plans.push(`- Plans finished: ${finished.map(([n, state]) => `${n} ${state}`).join(", ")}`);
  plans.push(`- Landed in ${LANDED_DAYS} days: ${m.landed}`);
  section("Plans", plans, "");

  out.push("", `## Needs ${m.user}${m.digest.length ? ` (${m.digest.length})` : ""}`, "", digestText(m.digest, { ids: true }).replace(/\n+Reply with .*$/, ""));
  if (m.waitingOnOthers.length) section("Waiting on others", m.waitingOnOthers.map((o) => `- ${o.who}: ${plural(o.count, "item")}, blocks ${o.blocks}`), "");

  const attention = m.results.filter((t) => t.needs.length);
  const clean = m.results.length - attention.length;
  const results = attention.map((t) => `- ${t.id} ${t.title} · ${t.state} · needs: ${t.needs.map((n) => NEEDS_TEXT[n]).join(", ")}`);
  if (clean) results.push(`- ${plural(clean, "more task")} finished cleanly`);
  section(`Results of the last ${RESULT_DAYS} days`, results, "Nothing reached review or landed.");

  if (m.gaps) {
    const g = m.gaps;
    const lines = [];
    if (!g.open) lines.push("No open gaps.");
    else {
      lines.push(`${g.open} open: ${Object.entries(g.bySeverity).filter(([, n]) => n > 0).map(([sev, n]) => `${n} ${sev}`).join(", ")}${g.notReverified ? `; ${g.notReverified} not re-verified` : ""}.`);
      if (g.blocking.length) lines.push("", ...g.blocking.map((b) => `- ${b.id} ${b.sentence}`));
    }
    section("Gaps", lines, "");
  }

  section("Next up", m.nextUp.map((t) => `- ${t.id} ${t.title}${t.tier ? ` · ${t.tier}` : ""}${t.noModel ? ` · not startable by the runner: ${t.noModel}` : ""}`), "No eligible tasks.");
  section("Lanes and hosts", lanesLines(m), "No lane has worked yet.");
  out.push("", "---", "", "Written by `lk status-page`. Times are UTC.");
  return `${out.join("\n")}\n`;
}

export const comparable = (text) => text.replace(GENERATED, "");

// One store commit when the page changed apart from its Generated line, none otherwise.
export function writeStatusPage(ctx, out = DEFAULT_OUT, now = new Date()) {
  const file = checkOut(out);
  const text = renderStatusPage(statusPageModel(ctx, now));
  let old = null;
  try {
    old = fs.readFileSync(path.join(ctx.store.dir, file), "utf8");
  } catch {}
  if (old !== null && comparable(old) === comparable(text)) return { file, written: false };
  ctx.store.write(() => ({ writes: { [file]: text }, message: `status: ${file}`, result: null }));
  return { file, written: true };
}
