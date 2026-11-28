import { Refused, UsageError } from "../errors.mjs";
import { openPortfolio } from "../portfolio.mjs";

const USAGE = "lk project priority <project> <n|none> [--host <host>]";

export const meta = {
  usage: USAGE,
  summary: "Set a project's priority in the portfolio, or with --host that host's own priority for it (none removes it); lower is more important",
  mode: "none",
  noProject: true,
  options: { host: { type: "string" } },
};

export function portfolioOf(ctx) {
  if (!ctx.machine.portfolio) throw new UsageError("this machine's file names no portfolio: lk machine sync --portfolio <remote>");
  return openPortfolio(ctx.machine.portfolio, ctx.home);
}

// value null removes a host's own priority. One portfolio commit; returns the line to show.
export function setProjectPriority(ctx, project, value, host) {
  if (value === null && host === undefined) throw new UsageError("none removes a host's own priority: name the host with --host");
  const message = host === undefined ? `priority(${project}): ${value}` : `priority(${host}/${project}): ${value ?? "none"}`;
  portfolioOf(ctx).write((json) => {
    if (host === undefined) {
      const entry = json.projects?.find((p) => p.name === project);
      if (!entry) throw new Refused(`the portfolio lists no project ${project}`);
      entry.priority = value;
      return;
    }
    if (!json.hosts?.[host]) throw new Refused(`the portfolio names no host ${host}`);
    const works = json.hosts[host].projects?.[project];
    if (!works) throw new Refused(`${host} does not work ${project} in the portfolio`);
    if (value === null) delete works.priority;
    else works.priority = value;
  }, message);
  if (host === undefined) return `${project} priority ${value}`;
  return value === null ? `${project} has no own priority on ${host}` : `${project} priority ${value} on ${host}`;
}

export function run(ctx) {
  const [project, text, ...extra] = ctx.positionals;
  if (!project || text === undefined || extra.length) throw new UsageError(`usage: ${USAGE}`);
  if (ctx.values.offline) throw new UsageError("--offline is for read commands only");
  if (text !== "none" && !/^-?\d+$/.test(text)) throw new UsageError(`priority ${text}: use a whole number, or none with --host`);
  const value = text === "none" ? null : Number(text);
  const host = ctx.values.host;
  const said = setProjectPriority(ctx, project, value, host);
  return { text: said, json: { project, host: host ?? null, priority: value } };
}
