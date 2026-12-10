import fs from "node:fs";
import path from "node:path";
import { heartbeatStale } from "./activity.mjs";
import { expandHome, laneActor } from "./config.mjs";
import { eligibleTasks } from "./eligibility.mjs";
import { GitError, GitTimeout, gitTry, gitTryAsync } from "./git.mjs";
import { buildEntries, countersText, orderedFm, recordText, updated } from "./items.mjs";
import { RECONCILE_ACTOR } from "./merged.mjs";
import { PROFILE_DIR, hasProfileName, profileRefusal } from "./profile.mjs";
import { weightOf } from "./progress.mjs";

const DAY = 86400000;

// The worker's sync of the portfolio checkout at `dir` (openPortfolio in portfolio.mjs), with
// clone and fetch as child processes the event loop does not wait on. It throws as that sync
// does; readPortfolio afterwards reads the checkout as it is.
export async function syncPortfolioAsync(spec, dir) {
  const must = async (args, cwd = dir) => {
    const r = await gitTryAsync(args, { cwd });
    if (r.timedOut) throw new GitTimeout(r.stderr);
    if (r.code !== 0) throw new GitError(args, r);
  };
  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await must(["clone", "--quiet", spec.remote, dir], undefined);
  }
  await must(["remote", "set-url", "origin", spec.remote]);
  await must(["fetch", "--quiet", "--prune", "origin"]);
  const ref = `origin/${spec.branch}`;
  if ((await gitTryAsync(["rev-parse", "--verify", "-q", ref], { cwd: dir })).code !== 0) return;
  await must(["checkout", "--quiet", "-B", spec.branch, ref]);
  await must(["reset", "--quiet", "--hard", ref]);
}

// The worker's local heartbeat (SPEC 8.10): one file on this machine, written by the loop of
// lk run at every pass and every runner.heartbeatSec while it waits, so a watchdog on the same
// host can tell a loop that stopped from one that waits on its remote.
export const localHeartbeatFile = (home) => path.join(home, "host", "heartbeat.json");

export function writeLocalHeartbeat(home, { now = new Date(), running = [] } = {}) {
  const file = localHeartbeatFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, at: now.toISOString(), running }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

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

const latest = (isos) => isos.filter(Boolean).sort().at(-1) ?? null;

// Who landed a task: the actor of the last `landed` line of its run log (SPEC 2.4). A lane
// that gates and lands another lane's review does work that `claimed_by` never shows.
const LANDED_RUN = /^- (\S+) (\S+) landed(?= |$)/gm;
function lander(r) {
  let last = null;
  for (const m of (r.body ?? "").matchAll(LANDED_RUN)) if (ms(m[1]) !== null) last = { at: ms(m[1]), actor: m[2] };
  return last;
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

// What each registered lane of this project holds on disk (SPEC 9.6): `missing`, `not-a-repo`,
// `working` (a dirty tree, or commits on no remote ref) or `clean`. Never an error.
export function probeLanes(machine, project) {
  return machine.lanes
    .filter((l) => l.project === project)
    .map((l) => {
      const cwd = expandHome(l.path);
      const actor = laneActor(machine, l);
      let status;
      try {
        status = gitTry(["status", "--porcelain"], { cwd });
      } catch {
        return { actor, state: "missing" };
      }
      if (status.code !== 0) return { actor, state: "not-a-repo" };
      const ahead = gitTry(["rev-list", "--count", "HEAD", "--not", "--remotes"], { cwd });
      const unpushed = ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0;
      return { actor, state: status.stdout.trim() !== "" || unpushed > 0 ? "working" : "clean" };
    });
}

function activityRow(a, now) {
  if (!a) return null;
  const age = (iso) => (iso === null ? null : Math.max(0, now.getTime() - Date.parse(iso)));
  return { text: a.activity, since: a.since, heartbeat: a.heartbeat, heartbeatSec: a.heartbeatSec, ageMs: age(a.since), heartbeatAgeMs: age(a.heartbeat), stale: heartbeatStale(a, now) };
}

// An actor is a row only while it is a lane: registered on this machine (`checkouts`), with a
// heartbeat record in `activities` (SPEC 8.10) or holding a claim. The claims history alone
// names retired lanes too; their work stays in the figures of their machine.
export function lanesAndHosts(state, now = new Date(), activities = [], checkouts = []) {
  const tasks = state.records.filter((r) => r.fm.kind === "task" && r.fm.claimed_by);
  const t = now.getTime();
  const totalWeight = state.records
    .filter((r) => r.fm.kind === "task" && r.fm.state === "landed" && ms(r.fm.landed_at) !== null && ms(r.fm.landed_at) >= t - 14 * DAY && ms(r.fm.landed_at) <= t)
    .reduce((w, r) => w + weightOf(state, r), 0);
  const byActor = new Map();
  for (const r of tasks) byActor.set(r.fm.claimed_by, [...(byActor.get(r.fm.claimed_by) ?? []), r]);
  const disk = new Map(checkouts.map((c) => [c.actor, c.state]));
  for (const actor of disk.keys()) if (!byActor.has(actor)) byActor.set(actor, []);
  const doing = new Map(activities.map((a) => [`${a.machine}:${a.lane}`, a]));
  for (const actor of doing.keys()) if (!byActor.has(actor)) byActor.set(actor, []);
  const forOthers = new Map();
  for (const r of state.records) {
    if (r.fm.kind !== "task" || r.fm.state !== "landed") continue;
    const by = lander(r);
    if (!by || by.actor === r.fm.claimed_by || by.actor === RECONCILE_ACTOR || by.at > t) continue;
    forOthers.set(by.actor, [...(forOthers.get(by.actor) ?? []), by.at]);
    if (!byActor.has(by.actor)) byActor.set(by.actor, []);
  }
  const machines = new Map();
  for (const [actor, mine] of [...byActor].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [machine, ...lane] = actor.split(":");
    const current = mine.find((r) => r.fm.state === "claimed") ?? null;
    const others = forOthers.get(actor) ?? [];
    const stamps = [...mine.flatMap((r) => [ms(r.fm.landed_at), ms(r.fm.review_at)]).filter((x) => x !== null), ...others];
    const claimedAt = current ? ms(current.fm.claimed_at) : null;
    const row = {
      actor,
      machine,
      lane: lane.length ? lane.join(":") : null,
      current: current ? { id: current.stem, title: current.fm.title, ageMs: claimedAt === null ? null : Math.max(0, t - claimedAt) } : null,
      idleSince: !current && stamps.length ? new Date(Math.max(...stamps)).toISOString() : null,
      activity: activityRow(doing.get(actor), now),
      checkout: disk.get(actor) ?? null,
      ...stats(state, mine, now, totalWeight),
      landedForOthers14: others.filter((x) => x >= t - 14 * DAY).length,
    };
    const m = machines.get(machine) ?? { machine, tasks: [], rows: [] };
    m.tasks.push(...mine);
    m.rows.push(row);
    machines.set(machine, m);
  }
  return {
    machines: [...machines.values()].map(({ machine, tasks: all, rows }) => ({
      machine,
      ...stats(state, all, now, totalWeight),
      idleSince: rows.some((a) => a.current) ? null : latest(rows.map((a) => a.idleSince)),
      landedForOthers14: rows.reduce((n, a) => n + a.landedForOthers14, 0),
      actors: rows.filter((a) => a.current || disk.has(a.actor) || doing.has(a.actor)),
    })),
  };
}

export function hostsLines(model, { ago, fmtShare = (s) => `${Math.round(s * 100)}%` }) {
  const dur = (v) => (v === null ? "n/a" : ago(v));
  const own = (x) => (x.history ? `7d ${x.landed7}  14d ${x.landed14}  claim to review ${dur(x.claimToReview)}  claim to landed ${dur(x.claimToLanded)}  share ${x.share === null ? "n/a" : fmtShare(x.share)}` : "no history yet");
  const stat = (x) => (x.landedForOthers14 ? `${own(x)}  landed for others 14d ${x.landedForOthers14}` : own(x));
  const claim = (a) => (a.current ? `${a.current.id}${a.current.ageMs === null ? "" : ` ${ago(a.current.ageMs)}`}` : a.idleSince ? `idle since ${a.idleSince.slice(0, 16).replace("T", " ")}` : "idle");
  const at = (iso) => iso.slice(0, 16).replace("T", " ");
  // The worker's heartbeat (SPEC 8.10). A stale one says so and the row falls back to the claim.
  const doing = (x) => {
    const since = x.ageMs === null ? "" : ` for ${ago(x.ageMs)}`;
    return `${x.text}${since}, heartbeat ${ago(x.heartbeatAgeMs ?? 0)} ago`;
  };
  const silent = (x) => `no heartbeat since ${at(x.heartbeat)}`;
  const gone = { missing: "path missing", "not-a-repo": "not a repo" };
  const now = (a) => {
    const beat = a.activity?.stale ? silent(a.activity) : null;
    if (!a.current && a.checkout === "working") return a.activity ? `working, unclaimed  ${beat ?? doing(a.activity)}` : "working, unclaimed";
    if (gone[a.checkout]) return `${claim(a)}; ${gone[a.checkout]}`;
    if (!a.activity) return claim(a);
    if (beat) return `${claim(a)}, ${beat}`;
    const text = doing(a.activity);
    return a.current && !a.activity.text.includes(a.current.id) ? `${claim(a)}  ${text}` : text;
  };
  return model.machines.map((m) => ({
    machine: m.machine,
    summary: `${m.working} working  ${stat(m)}`,
    actors: m.actors.map((a) => ({ actor: a.actor, now: now(a), stat: stat(a) })),
  }));
}

// Every host the store has a profile for.
export function profileHosts(storeDir) {
  try {
    return fs.readdirSync(path.join(storeDir, PROFILE_DIR)).filter((n) => n.endsWith(".json") && hasProfileName(n.slice(0, -5))).map((n) => n.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

// One row per named host, idle ones included, from the claims and heartbeat records of
// `model` (lanesAndHosts): `paused` (host -> pause or null) wins, then a heartbeat that went
// quiet, then a claim or a busy phase; else the host is idle (SPEC 10.7).
export function fleetHosts(model, names, now, { paused = () => null, hasProfile = () => true } = {}) {
  const machines = new Map(model.machines.map((m) => [m.machine, m]));
  return names.map((host) => {
    const mine = machines.get(host)?.actors ?? [];
    const claims = mine.filter((a) => a.current);
    const beats = mine.map((a) => a.activity).filter(Boolean);
    const fresh = beats.filter((b) => !b.stale);
    const newest = [...(fresh.length ? fresh : beats)].sort((a, b) => Date.parse(b.heartbeat ?? 0) - Date.parse(a.heartbeat ?? 0))[0] ?? null;
    const busy = fresh.find((b) => b.text !== "idle" && !b.text.startsWith("paused")) ?? null;
    const pause = paused(host);
    let state = "idle";
    if (!hasProfile(host)) state = "no profile";
    else if (pause) state = "paused";
    else if (beats.length && !fresh.length) state = "no heartbeat";
    else if (claims.length || busy) state = "working";
    const idleSince = machines.get(host)?.idleSince ?? null;
    return {
      host,
      state,
      current: claims[0]?.current ?? null,
      claims: claims.length,
      activity: busy?.text ?? null,
      heartbeat: newest?.heartbeat ?? null,
      heartbeatAgeMs: newest && !newest.stale ? newest.heartbeatAgeMs : null,
      idleSince,
      idleMs: idleSince === null ? null : Math.max(0, now.getTime() - Date.parse(idleSince)),
      paused: pause ? { until: pause.pausedUntil, reason: pause.reason } : null,
    };
  });
}

// `claims` of a row beyond the first show as `+n`; a quiet heartbeat names its last time.
export function fleetLine(h, ago) {
  const at = (iso) => iso.slice(0, 16).replace("T", " ");
  const beat = h.heartbeatAgeMs !== null ? `heartbeat ${ago(h.heartbeatAgeMs)} ago` : h.heartbeat ? `no heartbeat since ${at(h.heartbeat)}` : "no heartbeat";
  const task = h.current ? `${h.current.id}${h.current.ageMs === null ? "" : ` ${ago(h.current.ageMs)}`}${h.claims > 1 ? ` +${h.claims - 1}` : ""}` : null;
  const parts = {
    working: [h.state, task ?? h.activity, beat],
    idle: [h.state, h.idleMs === null ? null : `for ${ago(h.idleMs)}`, beat],
    paused: [h.state, `${h.paused?.until ? `until ${h.paused.until}: ` : ""}${h.paused?.reason ?? ""}`, beat],
    "no heartbeat": [task, beat],
    "no profile": [h.state],
  }[h.state];
  return parts.filter(Boolean).join("  ");
}

// How a profile's refusal reads in one hint: `needs gpu`, `tier deep`, `role review`.
function shortRefusal(why) {
  const needs = /^needs (.+?), which this machine's profile does not provide/.exec(why);
  if (needs) return `needs ${needs[1]}`;
  const takes = /takes (tier|role)s .*, not (.+)$/.exec(why);
  return takes ? `${takes[1]} ${takes[2]}` : why;
}

// The eligible tasks that none of `hosts` ([{ host, profile }], a missing profile is null)
// may take, each with why every host refuses: the profile's own reason, or no profile.
export function stuckWork(state, hosts) {
  const out = [];
  for (const task of eligibleTasks(state)) {
    const why = hosts.map(({ host, profile }) => ({ host, why: profile === null ? `no profile for ${host}` : profileRefusal(state.config, profile, task) }));
    if (why.every((w) => w.why !== null)) out.push({ id: task.stem, title: task.fm.title, why });
  }
  return out;
}

export function stuckHint(stuck, shown = 3) {
  if (!stuck.length) return null;
  const label = (t) => `${t.id} (${t.why.length ? [...new Set(t.why.map((w) => shortRefusal(w.why)))].join(", ") : "no host assigned"})`;
  const more = stuck.length > shown ? `, and ${stuck.length - shown} more` : "";
  return `${stuck.length === 1 ? "1 eligible task" : `${stuck.length} eligible tasks`} no assigned host may take: ${stuck.slice(0, shown).map(label).join(", ")}${more}`;
}

// A host is silent (SPEC 8.10) while it holds claims and the newest heartbeat of its lanes is
// older than this. A host with no heartbeat record at all is not judged: its claims are by hand.
export const SILENT_MS = 30 * 60 * 1000;
const SILENT_PREFIX = "host-silent-";
export const silentHandle = (host) => `${SILENT_PREFIX}${host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x"}`;
const LAST_BEAT = /^Last heartbeat: (\S+)$/m;

// Every host that holds claims or keeps a heartbeat record: Map host -> { claims, heartbeat },
// its claimed tasks (by one of its lanes or by the bare machine name) and the newest heartbeat
// of its lanes' records (null without one).
export function hostBeats(state, activities) {
  const out = new Map();
  const of = (host) => out.get(host) ?? out.set(host, { claims: [], heartbeat: null }).get(host);
  for (const r of state.records) {
    if (r.fm.kind !== "task" || r.fm.state !== "claimed" || !r.fm.claimed_by) continue;
    of(String(r.fm.claimed_by).split(":")[0]).claims.push(r);
  }
  for (const a of activities) {
    if (a.heartbeat === null) continue;
    const h = of(a.machine);
    if (h.heartbeat === null || a.heartbeat > h.heartbeat) h.heartbeat = a.heartbeat;
  }
  return out;
}

// Every host but `self` that holds claims while its newest heartbeat is older than SILENT_MS,
// with those claims and that heartbeat.
export function silentHosts(state, activities, self, now = new Date(), beats = hostBeats(state, activities)) {
  const out = [];
  for (const [host, { claims, heartbeat }] of [...beats].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (host === self || !claims.length || !heartbeat || now.getTime() - Date.parse(heartbeat) <= SILENT_MS) continue;
    out.push({ host, claims: claims.map((r) => ({ id: r.stem, title: r.fm.title })).sort((a, b) => a.id.localeCompare(b.id)), heartbeat });
  }
  return out;
}

const silentItems = (state) => state.records.filter((r) => r.fm.kind === "question" && r.fm.plan === undefined && String(r.fm.handle ?? "").startsWith(SILENT_PREFIX));

// The store writes that keep one owner inbox item per silent host. A silent host gets an open
// question unless it has an open one already or one, answered or dropped, for the same last
// heartbeat. An open item is `dropped` when its host is back: it holds no claims, or its newest
// heartbeat (`beats`, from hostBeats) is not the item's last heartbeat and does not read silent
// either. So an open item stays while its host still reads silent to the observer, with no new
// one per heartbeat, and an observer whose clock runs behind does not drop what another worker
// raised for the heartbeat that is still the newest, which would keep that silence from being
// raised again. The observer's own item is dropped: its worker runs. That is one item per
// silence only while the hosts' clocks agree (SPEC 8.10): a host reported because its clock is
// far behind drops the item at its own pass, and the observer raises the next for the newer
// heartbeat. `raised` names the new ones.
export function hostSilentWrites(state, silent, { owner, observer, beats = new Map() }) {
  const items = silentItems(state);
  const beatOf = (r) => LAST_BEAT.exec(r.body ?? "")?.[1] ?? null;
  const at = (iso) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
  const quiet = new Set(silent.map((s) => silentHandle(s.host)));
  const newest = new Map();
  for (const [host, b] of beats) if (host !== observer && b.claims.length && b.heartbeat) newest.set(silentHandle(host), b.heartbeat);
  const waits = (r) => r.fm.state === "open" && (quiet.has(r.fm.handle) || newest.get(r.fm.handle) === beatOf(r));
  const drop = items.filter((r) => r.fm.state === "open" && !waits(r)).map((r) => updated(r, { state: "dropped" }));
  const fresh = silent.filter((s) => !items.some((r) => r.fm.handle === silentHandle(s.host) && (waits(r) || beatOf(r) === s.heartbeat)));
  const writes = {};
  for (const r of drop) writes[r.file] = recordText(r);
  const raised = [];
  if (fresh.length) {
    const built = buildEntries(state, fresh.map((s) => ({
      kind: "question",
      title: `Host ${s.host} is silent: no heartbeat since ${at(s.heartbeat)} while it holds ${s.claims.map((c) => c.id).join(", ")}`,
      waits_on: owner,
      body: [
        `The worker on ${observer} saw no heartbeat from ${s.host} for more than ${SILENT_MS / 60000} minutes while ${s.host} holds claims. Check the host, or release its claims with lk release <id>. This item is dropped when the host's heartbeat returns or its claims end.`,
        "",
        ...s.claims.map((c) => `- ${c.id} ${c.title}`),
        "",
        `Last heartbeat: ${s.heartbeat}`,
      ].join("\n"),
    })));
    built.records.forEach((r, i) => {
      const rec = { ...r, fm: orderedFm({ ...r.fm, handle: silentHandle(fresh[i].host) }) };
      writes[rec.file] = recordText(rec);
      raised.push({ id: rec.stem, title: rec.fm.title, host: fresh[i].host });
    });
    writes["counters.json"] = countersText(built.counters);
  }
  return { writes, raised, dropped: drop.map((r) => r.stem) };
}
