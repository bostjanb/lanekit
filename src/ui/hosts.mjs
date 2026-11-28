import { fleetLine } from "../hosts.mjs";
import { assignProject, hostLine, hostLines, pauseHost, projectLine, resumeHost, setLanes, unassignProject } from "../commands/host.mjs";
import { setProjectPriority } from "../commands/project-priority.mjs";
import { UsageError } from "../errors.mjs";
import { ago, fit, styler } from "../term.mjs";

const order = (projects) => [...projects].sort((a, b) => a.priority - b.priority || a.project.localeCompare(b.project)).map((p) => p.project);

// The priority that moves a project one row up (dir -1) or down (1) in the order a host
// works its projects: { value }, or { why } when no single value does it (rows that tie).
export function moveTarget(projects, name, dir) {
  const rows = order(projects);
  const at = rows.indexOf(name);
  const other = projects.find((p) => p.project === rows[at + dir]);
  if (at < 0 || !other) return { why: dir < 0 ? `${name} is the first project of the host` : `${name} is the last project of the host` };
  for (const value of dir < 0 ? [other.priority - 1, other.priority] : [other.priority + 1, other.priority]) {
    if (order(projects.map((p) => (p.project === name ? { ...p, priority: value } : p))).indexOf(name) === at + dir) return { value };
  }
  return { why: `${name} cannot move ${dir < 0 ? "up" : "down"} by one value: lk project priority ${name} <n> --host <host>` };
}

export const hostOfRef = (data, ref) => data.hosts?.hosts.find((h) => h.host === ref.id.split("/")[0]);

// The rows of the Hosts tab: each host, then its projects in the order the host works them.
export function hostTabRows(hosts, { width, colour }) {
  const s = styler(colour);
  if (!hosts) return [];
  if (hosts.error) return [{ text: s.dim(fit(hosts.error, width)), ref: null }];
  if (!hosts.hosts.length) return [{ text: s.dim("the portfolio names no host"), ref: null }];
  const rows = [];
  for (const h of hosts.hosts) {
    rows.push({ text: s.bold(fit(hostLine(h), width)), ref: { kind: "host", id: h.host } });
    const w = Math.max(...h.projects.map((p) => p.project.length), 0);
    for (const p of h.projects) rows.push({ text: fit(`  ${projectLine(p, w)}`, width), ref: { kind: "hproject", id: `${h.host}/${p.project}` } });
  }
  if (hosts.hosts.some((h) => h.projects.some((p) => p.ownPriority))) rows.push({ text: s.dim("* the host's own priority for the project"), ref: null });
  return rows;
}

export function hostDetail(data, ref) {
  const h = hostOfRef(data, ref);
  if (!h) throw new UsageError(`${ref.id} is no longer in the portfolio`);
  if (ref.kind === "host") return { title: `Host ${h.host}`, text: hostLines(h).join("\n") };
  const name = ref.id.split("/")[1];
  const p = h.projects.find((x) => x.project === name);
  if (!p) throw new UsageError(`${h.host} no longer works ${name}`);
  const lines = [`host      ${h.host}`, `project   ${p.project}`, `priority  ${p.priority}${p.ownPriority ? ` (the host's own; the portfolio's is ${p.portfolioPriority})` : ""}`, `lanes     ${p.lanes}`, `kind      ${p.kind}`];
  if (p.fleet) lines.push(`state     ${fleetLine(p.fleet, ago)}`);
  else if (p.paused) lines.push(`state     paused: ${p.paused.reason}`);
  return { title: `${h.host} / ${p.project}`, text: lines.join("\n") };
}

// One console action on the portfolio, through the function its command uses. Returns the
// line to show.
export function applyHostAction(ctx, action) {
  const { type, host, project } = action;
  if (type === "hostPause") return pauseHost(ctx, host, project, { reason: action.reason.trim() || "paused" });
  if (type === "hostResume") return resumeHost(ctx, host, project);
  if (type === "hostMove") return setProjectPriority(ctx, project, action.value, host);
  if (type === "hostAssign") return assignProject(ctx, host, project, { lanes: action.lanes });
  if (type === "hostRemove") return unassignProject(ctx, host, project);
  if (type === "hostLanes") return setLanes(ctx, host, project, action.value);
  throw new UsageError(`unknown action ${type}`);
}
