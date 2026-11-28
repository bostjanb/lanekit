import { readActivities } from "../activity.mjs";
import { pausedNow } from "../control.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { fleetLine } from "../hosts.mjs";
import { workerLane } from "../lanes.mjs";
import { projectFleet, readPortfolio, readProject } from "../portfolio.mjs";
import { ago } from "../term.mjs";
import { pauseOptions, setHostPause } from "./pause.mjs";
import { portfolioOf } from "./project-priority.mjs";

const USAGE = [
  "lk host list [--project <p>]",
  "lk host pause|resume <host> [--project <p>] [--until <ISO time>] [--reason <text>]",
  "lk host assign|unassign <host> --project <p> [--lanes <n>] [--kind dev|server]",
  "lk host lanes <host> <n> --project <p>",
].join("\n  ");

export const meta = {
  usage: USAGE,
  summary: "The hosts of the portfolio: list them with their state and projects, pause or resume a host or one project on it, assign a project to a host or take it off, set the lanes a host works a project with; each change is one portfolio commit",
  mode: "none",
  noProject: true,
  options: { until: { type: "string" }, reason: { type: "string" }, lanes: { type: "string" }, kind: { type: "string" } },
};

const byPriority = (a, b) => a.priority - b.priority || a.project.localeCompare(b.project);

function whole(text, what) {
  if (!/^\d+$/.test(text ?? "") || Number(text) < 1) throw new UsageError(`${what} ${text ?? "is empty"}: use a whole number of 1 or more`);
  return Number(text);
}

// What the portfolio and the stores say about every host: its state over the projects this
// machine has a store for, and its projects in the order the host works them. { error, hosts }.
export function hostModel(machine, home, { offline = false, now = new Date() } = {}) {
  const portfolio = readPortfolio(machine, home, { sync: !offline });
  if (portfolio === null) return null;
  if (portfolio.error) return { error: portfolio.error, hosts: [] };
  const fleets = new Map();
  for (const entry of machine.projects) {
    if (!portfolio.projects.some((p) => p.name === entry.name)) continue;
    const read = readProject(entry, home, { offline });
    if (read.ok) fleets.set(entry.name, new Map(projectFleet(read, entry.name, machine, portfolio, now).hosts.map((h) => [h.host, h])));
  }
  const hosts = Object.keys(portfolio.hosts).sort().map((host) => {
    const entry = portfolio.hosts[host];
    const projects = Object.entries(entry.projects)
      .map(([project, w]) => {
        const row = fleets.get(project)?.get(host) ?? null;
        const own = w.paused && row === null ? { until: w.paused.pausedUntil, reason: w.paused.reason } : null;
        return {
          project,
          priority: w.priority,
          ownPriority: w.ownPriority,
          portfolioPriority: portfolio.projects.find((p) => p.name === project).priority,
          lanes: w.lanes,
          kind: w.kind,
          state: row?.state ?? (own ? "paused" : null),
          paused: row?.paused ?? own,
          fleet: row,
        };
      })
      .sort(byPriority);
    const seen = projects.filter((p) => p.fleet && p.fleet.state !== "no profile");
    const fresh = seen.filter((p) => p.fleet.heartbeatAgeMs !== null);
    const working = seen.find((p) => p.fleet.state === "working");
    const hostPause = entry.paused && pausedNow(entry.paused, now.getTime()) ? { until: entry.paused.pausedUntil, reason: entry.paused.reason } : null;
    let state = "idle";
    if (hostPause || (projects.length && projects.every((p) => p.state === "paused"))) state = "paused";
    else if (working) state = "working";
    else if (seen.some((p) => p.fleet.state === "no heartbeat") && !fresh.length) state = "no heartbeat";
    else if (projects.length && !seen.length) state = projects.some((p) => p.fleet) ? "no profile" : "unknown";
    const idle = seen.map((p) => p.fleet.idleMs).filter((v) => v !== null);
    return {
      host,
      state,
      current: working?.fleet.current ? { ...working.fleet.current, project: working.project } : null,
      claims: seen.reduce((n, p) => n + p.fleet.claims, 0),
      activity: working?.fleet.activity ?? null,
      heartbeat: seen.map((p) => p.fleet.heartbeat).filter(Boolean).sort().at(-1) ?? null,
      heartbeatAgeMs: fresh.length ? Math.min(...fresh.map((p) => p.fleet.heartbeatAgeMs)) : null,
      idleSince: null,
      idleMs: state === "idle" && idle.length ? Math.min(...idle) : null,
      paused: hostPause ?? (state === "paused" ? projects[0].paused : null),
      projects,
    };
  });
  return { error: null, hosts };
}

export const hostLine = (h) => `${h.host}  ${h.state === "unknown" ? "unknown  none of its projects has a store on this machine" : fleetLine(h, ago)}`;

export function projectLine(p, width = 0) {
  const state = p.fleet ? fleetLine(p.fleet, ago) : p.paused ? `paused  ${p.paused.until ? `until ${p.paused.until}: ` : ""}${p.paused.reason}` : "";
  return `${p.project.padEnd(width)}  priority ${p.priority}${p.ownPriority ? "*" : ""}  ${p.lanes} ${p.lanes === 1 ? "lane" : "lanes"}  ${p.kind}${state ? `  ${state}` : ""}`;
}

export function hostLines(h) {
  const width = Math.max(0, ...h.projects.map((p) => p.project.length));
  return [hostLine(h), ...h.projects.map((p) => `  ${projectLine(p, width)}`)];
}

// The most lanes the host is known to have for the project, null when nothing tells: this
// machine's own lanes, or for another host the lanes it keeps a heartbeat record for in the
// project's store. A project this machine has no store for says nothing.
export function knownLanes(ctx, host, project) {
  if (host === ctx.machine.machine) {
    const n = ctx.machine.lanes.filter((l) => l.project === project && workerLane(l)).length;
    return n || null;
  }
  const entry = ctx.machine.projects.find((p) => p.name === project);
  if (!entry) return null;
  const read = readProject(entry, ctx.home);
  if (!read.ok) return null;
  return readActivities(read.store.dir).filter((a) => a.machine === host).length || null;
}

function hostOf(json, host) {
  const h = json.hosts?.[host];
  if (!h) throw new Refused(`the portfolio names no host ${host}`);
  return h;
}

function worked(json, host, project) {
  const w = hostOf(json, host).projects?.[project];
  if (!w) throw new Refused(`${host} does not work ${project} in the portfolio`);
  return w;
}

const pausedText = (until) => (until ? `until ${until}` : "until resumed");

// Each of these is one portfolio commit and returns the line to show.
export function pauseHost(ctx, host, project, { until = null, reason = "paused" } = {}) {
  if (project === undefined) {
    setHostPause(ctx, host, { until, reason }, `pause(${host}): ${reason}`);
    return `${host} paused ${pausedText(until)} for all its projects`;
  }
  portfolioOf(ctx).write((json) => {
    worked(json, host, project).paused = { until, reason };
  }, `pause(${host}/${project}): ${reason}`);
  return `${host} paused in ${project} ${pausedText(until)}`;
}

export function resumeHost(ctx, host, project) {
  if (project === undefined) {
    setHostPause(ctx, host, null, `resume(${host})`);
    return `${host} resumed for all its projects`;
  }
  portfolioOf(ctx).write((json) => {
    delete worked(json, host, project).paused;
  }, `resume(${host}/${project})`);
  return `${host} resumed in ${project}`;
}

export function assignProject(ctx, host, project, { lanes = 1, kind } = {}) {
  if (kind !== undefined && !["dev", "server"].includes(kind)) throw new UsageError(`--kind ${kind}: use dev or server`);
  portfolioOf(ctx).write((json) => {
    const h = hostOf(json, host);
    if (!json.projects?.some((p) => p.name === project)) throw new Refused(`the portfolio lists no project ${project}`);
    if (h.projects?.[project]) throw new Refused(`${host} works ${project} already: lk host lanes ${host} <n> --project ${project}`);
    h.projects = { ...h.projects, [project]: { lanes, ...(kind ? { kind } : {}) } };
  }, `assign(${host}): ${project}`);
  return `${host} works ${project} with ${lanes} ${lanes === 1 ? "lane" : "lanes"}`;
}

export function unassignProject(ctx, host, project) {
  portfolioOf(ctx).write((json) => {
    worked(json, host, project);
    delete json.hosts[host].projects[project];
  }, `unassign(${host}): ${project}`);
  return `${host} no longer works ${project}`;
}

export function setLanes(ctx, host, project, n) {
  const known = knownLanes(ctx, host, project);
  if (known !== null && n > known) throw new Refused(`lanes ${n} is more than the ${known} ${known === 1 ? "lane" : "lanes"} ${host} has for ${project}`);
  portfolioOf(ctx).write((json) => {
    worked(json, host, project).lanes = n;
  }, `lanes(${host}/${project}): ${n}`);
  return `${host} works ${project} with ${n} ${n === 1 ? "lane" : "lanes"}`;
}

export function run(ctx) {
  const { values, positionals } = ctx;
  const [verb, host, ...rest] = positionals;
  const project = values.project;
  const usage = () => new UsageError(`usage: ${USAGE}`);
  if (!ctx.machine.portfolio) throw new UsageError("this machine's file names no portfolio: lk machine sync --portfolio <remote>");
  if (verb === "list") {
    if (host !== undefined) throw usage();
    const rows = hostModel(ctx.machine, ctx.home, { offline: values.offline === true });
    const hosts = project === undefined ? rows.hosts : rows.hosts.filter((h) => h.projects.some((p) => p.project === project));
    if (rows.error) throw new Refused(rows.error);
    return {
      text: hosts.length ? hosts.flatMap(hostLines).join("\n") : "the portfolio names no host",
      json: { hosts: hosts.map(({ projects, ...h }) => ({ ...h, projects: projects.map(({ fleet, ...p }) => p) })) },
    };
  }
  if (values.offline) throw new UsageError("--offline is for list only");
  const needProject = () => {
    if (project === undefined) throw new UsageError(`lk host ${verb} needs --project <p>`);
    return project;
  };
  if (!host || (verb === "lanes" ? rest.length !== 1 : rest.length)) throw usage();
  let text;
  if (verb === "pause") text = pauseHost(ctx, host, project, pauseOptions(values));
  else if (verb === "resume") text = resumeHost(ctx, host, project);
  else if (verb === "assign") text = assignProject(ctx, host, needProject(), { lanes: values.lanes === undefined ? 1 : whole(values.lanes, "--lanes"), kind: values.kind });
  else if (verb === "unassign") text = unassignProject(ctx, host, needProject());
  else if (verb === "lanes") text = setLanes(ctx, host, needProject(), whole(rest[0], "lanes"));
  else throw usage();
  return { text, json: { host, project: project ?? null, verb } };
}
