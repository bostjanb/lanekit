import { heartbeatStale } from "./activity.mjs";
import { weightOf } from "./progress.mjs";

const DAY = 86400000;
export const MIN_DATED = 3;

const ms = (v) => {
  const t = Date.parse(v ?? "");
  return Number.isFinite(t) ? t : null;
};

function median(xs) {
  if (xs.length < MIN_DATED) return null;
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function stats(state, tasks, now, totalWeight) {
  const t = now.getTime();
  const landed = tasks.filter((r) => r.fm.state === "landed" && ms(r.fm.landed_at) !== null);
  const within = (days) => landed.filter((r) => ms(r.fm.landed_at) >= t - days * DAY && ms(r.fm.landed_at) <= t);
  const span = (a, b) => {
    const x = ms(a);
    const y = ms(b);
    return x !== null && y !== null && y >= x ? y - x : null;
  };
  const claims = tasks.filter((r) => r.fm.state === "claimed");
  const history = landed.length >= MIN_DATED;
  const weight = within(14).reduce((w, r) => w + weightOf(state, r), 0);
  return {
    working: claims.length,
    history,
    landed7: history ? within(7).length : null,
    landed14: history ? within(14).length : null,
    claimToReview: history ? median(tasks.map((r) => span(r.fm.claimed_at, r.fm.review_at)).filter((x) => x !== null)) : null,
    claimToLanded: history ? median(landed.map((r) => span(r.fm.claimed_at, r.fm.landed_at)).filter((x) => x !== null)) : null,
    share: history && totalWeight > 0 ? weight / totalWeight : null,
  };
}

function activityRow(a, now) {
  if (!a) return null;
  const age = (iso) => (iso === null ? null : Math.max(0, now.getTime() - Date.parse(iso)));
  return { text: a.activity, since: a.since, heartbeat: a.heartbeat, heartbeatSec: a.heartbeatSec, ageMs: age(a.since), heartbeatAgeMs: age(a.heartbeat), stale: heartbeatStale(a, now) };
}

// `activities` are the lane activity records of the store (SPEC 8.10); a lane with a record
// and no task yet still gets a row.
export function lanesAndHosts(state, now = new Date(), activities = []) {
  const tasks = state.records.filter((r) => r.fm.kind === "task" && r.fm.claimed_by);
  const t = now.getTime();
  const totalWeight = state.records
    .filter((r) => r.fm.kind === "task" && r.fm.state === "landed" && ms(r.fm.landed_at) !== null && ms(r.fm.landed_at) >= t - 14 * DAY && ms(r.fm.landed_at) <= t)
    .reduce((w, r) => w + weightOf(state, r), 0);
  const byActor = new Map();
  for (const r of tasks) byActor.set(r.fm.claimed_by, [...(byActor.get(r.fm.claimed_by) ?? []), r]);
  const doing = new Map(activities.map((a) => [`${a.machine}:${a.lane}`, a]));
  for (const actor of doing.keys()) if (!byActor.has(actor)) byActor.set(actor, []);
  const machines = new Map();
  for (const [actor, mine] of [...byActor].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [machine, ...lane] = actor.split(":");
    const current = mine.find((r) => r.fm.state === "claimed") ?? null;
    const stamps = mine.flatMap((r) => [ms(r.fm.landed_at), ms(r.fm.review_at)]).filter((x) => x !== null);
    const claimedAt = current ? ms(current.fm.claimed_at) : null;
    const row = {
      actor,
      machine,
      lane: lane.length ? lane.join(":") : null,
      current: current ? { id: current.stem, title: current.fm.title, ageMs: claimedAt === null ? null : Math.max(0, t - claimedAt) } : null,
      idleSince: !current && stamps.length ? new Date(Math.max(...stamps)).toISOString() : null,
      activity: activityRow(doing.get(actor), now),
      ...stats(state, mine, now, totalWeight),
    };
    const m = machines.get(machine) ?? { machine, tasks: [], actors: [] };
    m.tasks.push(...mine);
    m.actors.push(row);
    machines.set(machine, m);
  }
  return {
    machines: [...machines.values()].map(({ tasks: all, ...m }) => ({ machine: m.machine, ...stats(state, all, now, totalWeight), actors: m.actors })),
  };
}

export function hostsLines(model, { ago, fmtShare = (s) => `${Math.round(s * 100)}%` }) {
  const dur = (v) => (v === null ? "n/a" : ago(v));
  const stat = (x) => (x.history ? `7d ${x.landed7}  14d ${x.landed14}  claim to review ${dur(x.claimToReview)}  claim to landed ${dur(x.claimToLanded)}  share ${x.share === null ? "n/a" : fmtShare(x.share)}` : "no history yet");
  const claim = (a) => (a.current ? `${a.current.id}${a.current.ageMs === null ? "" : ` ${ago(a.current.ageMs)}`}` : a.idleSince ? `idle since ${a.idleSince.slice(0, 16).replace("T", " ")}` : "idle");
  const at = (iso) => iso.slice(0, 16).replace("T", " ");
  const doing = (x) => {
    const since = x.ageMs === null ? "" : ` for ${ago(x.ageMs)}`;
    if (x.stale) return `${x.text}${since}, no heartbeat since ${at(x.heartbeat)}`;
    return x.heartbeatSec === null || x.heartbeatAgeMs === null ? `${x.text}${since}` : `${x.text}${since}, heartbeat ${ago(x.heartbeatAgeMs)} ago`;
  };
  const now = (a) => {
    if (!a.activity) return claim(a);
    const text = doing(a.activity);
    return a.current && !a.activity.text.includes(a.current.id) ? `${claim(a)}  ${text}` : text;
  };
  return model.machines.map((m) => ({
    machine: m.machine,
    summary: `${m.working} working  ${stat(m)}`,
    actors: m.actors.map((a) => ({ actor: a.actor, now: now(a), stat: stat(a) })),
  }));
}
