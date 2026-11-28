import { asList, isResolved } from "./items.mjs";

const DAY = 86400000;
export const WINDOW_DAYS = 14;
export const MIN_LANDINGS = 3;
const FAST = 1.3;
const SLOW = 0.7;

const MIN_CLASS = 3;
const CAP_HOURS = 48;
const HOUR = 3600000;
const cache = new WeakMap();

const median = (xs) => {
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

export const sizeClass = (rec) =>
  rec.fm.role !== undefined || rec.fm.tier !== undefined ? `${rec.fm.role ?? "none"}/${rec.fm.tier ?? "none"}` : asList(rec.fm.stamp).join(" ") || "none";

function explicit(rec) {
  const n = Number(rec.fm.estimate);
  return rec.fm.estimate !== undefined && Number.isFinite(n) && n > 0 ? n : null;
}

export function weights(state) {
  const hit = cache.get(state);
  if (hit && hit.records === state.records) return hit.map;
  const classes = new Map();
  const all = [];
  for (const r of state.records) {
    if (r.fm.kind !== "task" || r.fm.state !== "landed") continue;
    const from = Date.parse(r.fm.claimed_at ?? "");
    const to = Date.parse(r.fm.landed_at ?? "");
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue;
    const hours = Math.min(CAP_HOURS, (to - from) / HOUR);
    all.push(hours);
    const key = sizeClass(r);
    classes.set(key, [...(classes.get(key) ?? []), hours]);
  }
  const base = all.length ? median(all) : 0;
  const map = new Map();
  for (const r of state.records) {
    if (r.fm.kind !== "task") continue;
    const own = explicit(r);
    if (own !== null) {
      map.set(r.stem, { weight: own, source: "explicit" });
      continue;
    }
    const sample = classes.get(sizeClass(r)) ?? [];
    const w = sample.length >= MIN_CLASS && base > 0 ? median(sample) / base : 0;
    map.set(r.stem, w > 0 ? { weight: w, source: "calibrated" } : { weight: 1, source: "default" });
  }
  cache.set(state, { records: state.records, map });
  return map;
}

export function weightOf(state, rec) {
  return weights(state).get(rec.stem)?.weight ?? 1;
}

export function isInternal(state, rec) {
  return rec.fm.internal === "true" || state.byId.get(rec.fm.plan)?.fm.internal === "true";
}

export function bar(done, inFlight, total, width) {
  if (!(total > 0) || width < 1) return "░".repeat(Math.max(0, width));
  let full = done >= total ? width : Math.round((done / total) * width);
  if (done > 0 && full === 0) full = 1;
  if (done < total) full = Math.min(full, width - 1);
  let upTo = full;
  if (inFlight > 0) {
    upTo = done + inFlight >= total ? width : Math.round(((done + inFlight) / total) * width);
    upTo = Math.min(Math.max(upTo, full + 1), width);
  }
  return "█".repeat(full) + "▓".repeat(upTo - full) + "░".repeat(width - upTo);
}

const cell = () => ({ weight: 0, count: 0 });

function classify(state, rec) {
  const s = rec.fm.state;
  if (s === "landed") return "done";
  if (s === "claimed" || s === "review" || s === "needs-input") return "inFlight";
  if (s !== "open") return null;
  const waiting = rec.fm.waits_on || asList(rec.fm.depends_on).some((d) => !isResolved(state, d));
  return waiting ? "blocked" : "todo";
}

function openAncestors(state, rec) {
  const found = [];
  const seen = new Set();
  const visit = (r) => {
    for (const dep of asList(r.fm.depends_on)) {
      if (seen.has(dep) || isResolved(state, dep)) continue;
      seen.add(dep);
      const d = state.byId.get(dep);
      if (!d) continue;
      if (d.fm.kind === "question" && d.fm.state === "open") found.push(d);
      visit(d);
    }
  };
  visit(rec);
  return found;
}

function waitingEntry(rec) {
  return { id: rec.stem, title: rec.fm.title, summary: rec.fm.summary ?? null, kind: rec.fm.kind, who: rec.fm.waits_on ?? "unassigned", internal: rec.fm.internal === "true" };
}

export function summarise(state, tasks, questions = []) {
  const g = { sources: { explicit: 0, calibrated: 0, default: 0 }, done: cell(), inFlight: cell(), todo: cell(), blocked: cell(), blockedOnAnswers: cell(), unestimated: 0 };
  const waiting = new Map();
  const wait = (rec) => waiting.has(rec.stem) || waiting.set(rec.stem, waitingEntry(rec));
  for (const q of questions) if (q.fm.state === "open") wait(q);
  for (const rec of tasks) {
    const kind = classify(state, rec);
    if (kind === null) continue;
    const { weight: w, source } = weights(state).get(rec.stem) ?? { weight: 1, source: "default" };
    g.sources[source] += 1;
    g[kind].weight += w;
    g[kind].count += 1;
    if (rec.fm.estimate === undefined) g.unestimated += 1;
    if (kind === "done") continue;
    if (rec.fm.state === "needs-input" || (kind === "blocked" && rec.fm.waits_on)) wait(rec);
    const open = openAncestors(state, rec);
    for (const q of open) wait(q);
    if (kind === "blocked" && (rec.fm.waits_on || open.length)) {
      g.blockedOnAnswers.weight += w;
      g.blockedOnAnswers.count += 1;
    }
  }
  g.total = { weight: g.done.weight + g.inFlight.weight + g.todo.weight + g.blocked.weight, count: g.done.count + g.inFlight.count + g.todo.count + g.blocked.count };
  g.remaining = { weight: g.total.weight - g.done.weight, count: g.total.count - g.done.count };
  const left = g.inFlight.weight + g.todo.weight + g.blocked.weight;
  if (left === 0 && g.total.count > 0) g.remaining = cell();
  g.nothingPlanned = g.total.count === 0;
  g.percent = g.nothingPlanned ? 0 : left === 0 ? 100 : Math.floor((100 * g.done.weight) / g.total.weight);
  const byWho = new Map();
  for (const e of waiting.values()) byWho.set(e.who, [...(byWho.get(e.who) ?? []), e]);
  g.waiting = [...byWho.entries()]
    .map(([who, items]) => ({ who, count: items.length, items }))
    .sort((a, b) => b.count - a.count || a.who.localeCompare(b.who));
  return g;
}

export function velocity(state, now = new Date()) {
  const from = now.getTime() - WINDOW_DAYS * DAY;
  let weight = 0;
  let landings = 0;
  for (const r of state.records) {
    if (r.fm.kind !== "task" || r.fm.state !== "landed") continue;
    const at = Date.parse(r.fm.landed_at ?? "");
    if (!Number.isFinite(at) || at < from || at > now.getTime()) continue;
    weight += weightOf(state, r);
    landings += 1;
  }
  return { landings, weight, perDay: weight / WINDOW_DAYS };
}

const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function forecast(group, vel, now = new Date()) {
  if (group.remaining.weight <= 0) return { ok: false, reason: "nothing remaining" };
  if (vel.landings < MIN_LANDINGS || !(vel.perDay > 0)) return { ok: false, reason: "no forecast yet" };
  const days = (rate) => group.remaining.weight / (vel.perDay * rate);
  const blocked = group.blockedOnAnswers.weight;
  return {
    ok: true,
    from: dateOf(now.getTime() + days(FAST) * DAY),
    to: dateOf(now.getTime() + days(SLOW) * DAY),
    waitingWeight: blocked,
    remainingWeight: group.remaining.weight,
  };
}

export function forecastText(f, { callout = true } = {}) {
  if (!f.ok) return f.reason === "nothing remaining" ? "nothing remaining" : "no forecast yet";
  const base = f.from === f.to ? `ETA ${f.from}` : `ETA ${f.from} to ${f.to}`;
  return f.waitingWeight > 0 && callout ? `${base} (${calloutText(f)})` : base;
}

export function calloutText(f) {
  return `${fmt(f.waitingWeight)} of the remaining ${fmt(f.remainingWeight)} wait on answers`;
}

export function fmt(n) {
  return String(Math.round(n * 100) / 100);
}

export function roughNote(g) {
  const total = g.sources.explicit + g.sources.calibrated + g.sources.default;
  return g.sources.default * 2 > total ? `estimates are rough: ${g.sources.default} of ${total} items have no size yet` : null;
}

export function percentText(g) {
  return g.nothingPlanned ? "nothing planned" : `${g.percent}%`;
}

export function comparePlans(a, b, activeFirst = false) {
  if (activeFirst) {
    const byState = Number(b.state === "active") - Number(a.state === "active");
    if (byState) return byState;
  }
  const pa = a.priority ?? Infinity;
  const pb = b.priority ?? Infinity;
  if (pa !== pb) return pa < pb ? -1 : 1;
  return a.key.localeCompare(b.key);
}

function phaseGroups(state, plan, tasks, questions) {
  const order = asList(plan.fm.phases);
  const keys = [...order];
  if (tasks.some((r) => !order.includes(r.fm.phase))) keys.push(null);
  const phases = [];
  for (const key of keys) {
    const inPhase = tasks.filter((r) => (order.includes(r.fm.phase) ? r.fm.phase : null) === key);
    if (!inPhase.length) continue;
    const qs = questions.filter((q) => key !== null && q.fm.phase === key);
    phases.push({ phase: key, ...summarise(state, inPhase, qs) });
  }
  return phases;
}

export function planProgress(state, now = new Date()) {
  const vel = velocity(state, now);
  const tasks = state.records.filter((r) => r.fm.kind === "task");
  const questions = state.records.filter((r) => r.fm.kind === "question");
  const plans = state.records
    .filter((r) => r.fm.kind === "plan")
    .map((p) => {
      const mine = tasks.filter((r) => r.fm.plan === p.stem);
      const qs = questions.filter((q) => q.fm.plan === p.stem);
      const group = summarise(state, mine, qs);
      return {
        key: p.stem,
        title: p.fm.title,
        state: p.fm.state,
        summary: p.fm.summary ?? null,
        internal: p.fm.internal === "true",
        priority: /^-?\d+$/.test(p.fm.priority ?? "") ? Number(p.fm.priority) : null,
        ...group,
        forecast: forecast(group, vel, now),
        phases: phaseGroups(state, p, mine, qs),
      };
    });
  return { velocity: vel, plans };
}

// Tasks landed in the last `days` days.
export function landedWithin(state, days, now = new Date()) {
  const from = now.getTime() - days * 86400000;
  return state.records.filter((r) => r.fm.kind === "task" && r.fm.state === "landed" && Date.parse(r.fm.landed_at ?? "") >= from && Date.parse(r.fm.landed_at) <= now.getTime()).length;
}

export const isLive = (plan) => plan.state !== "done" && plan.state !== "dropped";

export function overall(state, plans, now = new Date()) {
  const keys = new Set(plans.map((p) => p.key));
  const tasks = state.records.filter((r) => r.fm.kind === "task" && keys.has(r.fm.plan));
  const group = summarise(state, tasks);
  return { ...group, forecast: forecast(group, velocity(state, now), now) };
}
