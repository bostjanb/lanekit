import { UsageError } from "./errors.mjs";
import { live } from "./exec.mjs";

const UNITS = { s: 1, m: 60, h: 3600, d: 86400 };

// "90s", "45m", "2h", "1h30m", "1d": seconds, or a usage error.
export function parseDuration(text) {
  const parts = /^(?:\d+[smhd])+$/.test(text) ? [...text.matchAll(/(\d+)([smhd])/g)] : [];
  const sec = parts.reduce((n, [, count, unit]) => n + Number(count) * UNITS[unit], 0);
  if (sec <= 0) throw new UsageError(`--for ${text}: use a duration such as 90m, 2h or 1h30m`);
  return sec;
}

// "18:30" is the next 18:30 on the local clock; "2026-11-30T06:00" (local, or with a zone) is
// that moment. Milliseconds since the epoch, or a usage error.
export function parseUntil(text, now = Date.now()) {
  const clock = /^(\d{1,2}):(\d{2})$/.exec(text);
  let at;
  if (clock) {
    const [h, m] = [Number(clock[1]), Number(clock[2])];
    if (h > 23 || m > 59) throw new UsageError(`--until ${text}: not a time of day`);
    const day = new Date(now);
    day.setHours(h, m, 0, 0);
    at = day.getTime() <= now ? day.setDate(day.getDate() + 1) : day.getTime();
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
    at = Date.parse(text);
  }
  if (!Number.isFinite(at)) throw new UsageError(`--until ${text}: use HH:MM or a date and time such as 2026-11-30T06:00`);
  if (at <= now) throw new UsageError(`--until ${text} is already past`);
  return at;
}

function names(values, key) {
  const list = (values[key] ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  return list.length ? [...new Set(list)] : null;
}

// How far one run of the worker goes: the projects and plans it takes from, how many tasks
// it takes, and when it stops. Time and the count only stop it from taking more; a task
// that runs goes on to its end, as after one Ctrl-C.
export function makeScope(values, now = Date.now) {
  const projects = names(values, "project");
  const plans = names(values, "plan");
  const tasks = values.tasks === undefined ? null : Number(values.tasks);
  if (tasks !== null && (!Number.isInteger(tasks) || tasks < 1)) throw new UsageError(`--tasks ${values.tasks}: use a whole number of 1 or more`);
  if (values.for !== undefined && values.until !== undefined) throw new UsageError("--for and --until exclude each other");
  let deadline = null;
  if (values.for !== undefined) deadline = now() + parseDuration(values.for) * 1000;
  if (values.until !== undefined) deadline = parseUntil(values.until, now());
  const scope = {
    projects,
    plans: plans && new Set(plans),
    tasks,
    deadline,
    taken: 0,
    expired: () => deadline !== null && now() >= deadline,
    full: () => tasks !== null && scope.taken >= tasks,
    // Nothing new starts, not even the continuation of a task.
    closed: () => live.finishing || live.stopping || scope.expired(),
    // The run is at its end when nothing runs.
    ending: () => scope.closed() || scope.full(),
    why: () => (live.finishing || live.stopping ? "interrupted; the running tasks ended" : scope.expired() ? "time is up" : `${tasks} task(s) taken (--tasks ${tasks})`),
    // How long to wait for the next poll: not past the deadline.
    wait: (pollSec) => (deadline === null || scope.expired() ? pollSec : Math.min(pollSec, Math.max(0, (deadline - now()) / 1000))),
  };
  return scope;
}

export function checkProjects(scope, known) {
  const missing = (scope.projects ?? []).filter((p) => !known.includes(p));
  if (missing.length) throw new UsageError(`--project ${missing.join(", ")}: not served here; known: ${known.join(", ")}`);
}

// The plans that exist in the served projects: a name in none of them is a typo, not an
// empty queue. A plan of a registered project that is not served (no run block or no land
// branch) is named with that project and what it lacks. `unserved` is [{ name, lacks, plans }].
export function checkPlans(scope, planIds, unserved = []) {
  const missing = [...(scope.plans ?? [])].filter((p) => !planIds.includes(p));
  if (!missing.length) return;
  const why = (p) => {
    const notes = unserved.filter((u) => u.plans.includes(p)).map((u) => `${p} is a plan of ${u.name}, which is not served: it has ${u.lacks}`);
    return notes.length ? notes.join("; ") : missing.length > 1 ? `${p}: no such plan` : "no such plan";
  };
  const unknown = missing.some((p) => !unserved.some((u) => u.plans.includes(p)));
  const tail = unknown ? `; known: ${planIds.join(", ") || "none"}` : "";
  throw new UsageError(`--plan ${missing.join(", ")}: ${missing.map(why).join("; ")}${tail}`);
}

// What a project lacks to be served, or null when it lacks nothing.
export function lacksOf(project) {
  const lacks = [!project.run && "no run block", !project.landBranch && "no land branch"].filter(Boolean);
  return lacks.length ? lacks.join(" and ") : null;
}

export const plansOf = (state) => state.records.filter((r) => r.fm.kind === "plan").map((r) => r.stem);
