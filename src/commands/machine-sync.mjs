import fs from "node:fs";
import path from "node:path";
import { defaultBranches, expandHome, forgetProject, loadMachine, loadProject, machineFile, oldWorkspaceFile, readObject, saveProject, STORE_CONFIG, useStoreConfig, workspaceFile } from "../config.mjs";
import { shortHost } from "../detect.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { openPortfolio } from "../portfolio.mjs";
import { hasProfileName, useProfile } from "../profile.mjs";
import { createStore } from "../store.mjs";
import { run as laneCreate } from "./lane-create.mjs";

const USAGE = "lk machine sync [--portfolio <remote>] [--branch <branch>] [--root <dir>] [--name <machine>]";

export const meta = {
  usage: USAGE,
  summary: "Set this machine up from the portfolio: a workspace and lanes for each project it assigns here, recorded as the host's workspaces",
  mode: "none",
  noProject: true,
  options: { portfolio: { type: "string" }, branch: { type: "string" }, root: { type: "string" }, name: { type: "string" } },
};

const REMOTE = /^[a-z][a-z0-9+.-]*:\/\/|^[^/@\s]+@[^/\s:]+:/i;
const LANE_NAMES = "abcdefghijklmnopqrstuvwxyz";

function edit(change) {
  const file = machineFile();
  const json = fs.existsSync(file) ? readObject(file) : {};
  change(json);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

// The workspace of one project: the one this machine registers already, else
// <root>/<name> with a clone of the repository as its checkout.
function workspaceOf(entry, registered, root) {
  if (registered) return path.resolve(expandHome(registered.path));
  const workspace = path.join(root, entry.name);
  const code = path.join(workspace, "code");
  const wsFile = workspaceFile(workspace);
  if (!fs.existsSync(code)) {
    fs.mkdirSync(workspace, { recursive: true });
    git(["clone", "--quiet", entry.repository, code]);
  } else if (gitTry(["rev-parse", "--git-dir"], { cwd: code }).code !== 0) throw new Refused(`${code} exists and is not a checkout`);
  if (!fs.existsSync(wsFile) && !fs.existsSync(oldWorkspaceFile(workspace))) {
    fs.writeFileSync(wsFile, `${JSON.stringify({ project: entry.name, store: entry.store }, null, 2)}\n`);
  }
  return code;
}

function setUp(ctx, entry, works, root) {
  const registered = loadMachine().projects.find((p) => p.name === entry.name);
  const dir = workspaceOf(entry, registered, root);
  const project = loadProject(dir, dir);
  if (project.project !== entry.name) throw new Refused(`${dir} is project ${project.project}`);
  const store = createStore(project, ctx.home);
  store.sync();
  if (!fs.existsSync(path.join(store.dir, STORE_CONFIG)) && project.source === "workspace") throw new Refused(`its store holds no ${STORE_CONFIG}: set the project up with lk init first`);
  useStoreConfig(project, store.dir);
  const name = loadMachine().machine;
  if (useProfile(loadMachine(), project, store.dir, {}) === null) {
    throw new Refused(`its store has no profile for ${name}: lk config set --machine ${name} lanes <n> in that project, then lk machine sync again`);
  }
  const record = { name: entry.name, path: dir, priority: works.priority, ...(entry.group ? { group: entry.group } : {}) };
  saveProject(record);
  edit((json) => {
    if (Array.isArray(json.projects) && json.projects.some((p) => p.name === entry.name)) json.projects = json.projects.map((p) => (p.name === entry.name ? record : p));
  });
  defaultBranches(project, [project.root]);
  const created = [];
  for (;;) {
    const machine = loadMachine();
    const mine = machine.lanes.filter((l) => l.project === entry.name).map((l) => l.name);
    if (mine.length >= works.lanes) return { name: entry.name, path: dir, lanes: mine, created };
    const next = [...LANE_NAMES].find((n) => !mine.includes(n));
    if (!next) throw new Refused(`no lane name is left for lane ${mine.length + 1}`);
    useProfile(machine, project, store.dir, {});
    created.push(laneCreate({ project, machine, values: { kind: works.kind }, positionals: [next] }).json.name);
  }
}

export function run(ctx) {
  const { values } = ctx;
  if (ctx.positionals.length) throw new UsageError(`usage: ${USAGE}`);
  const known = ctx.machine.portfolio;
  if (!values.portfolio && !known) throw new UsageError("lk machine sync needs --portfolio <remote> the first time; the machine file remembers it");
  const remote = values.portfolio ? (REMOTE.test(values.portfolio) ? values.portfolio : path.resolve(expandHome(values.portfolio))) : known.remote;
  const spec = {
    remote,
    branch: values.branch ?? known?.branch ?? "main",
    root: path.resolve(expandHome(values.root ?? known?.root ?? "~/lanekit")),
  };
  const file = machineFile();
  const named = fs.existsSync(file) ? readObject(file).machine : undefined;
  const name = values.name ?? named ?? shortHost();
  if (!hasProfileName(name)) throw new UsageError(`${name} is not a machine name: use letters, digits, ".", "_" and "-"`);
  if (named !== undefined && name !== named) throw new Refused(`this machine is ${named} in ${file}; a machine keeps its name`);
  const repo = openPortfolio(spec, ctx.home);
  repo.sync();
  const portfolio = repo.read();
  const host = portfolio.hosts[name];
  if (!host) throw new Refused(`the portfolio names no host ${name}; its hosts: ${Object.keys(portfolio.hosts).join(", ") || "none"}`);
  edit((json) => {
    json.machine = name;
    json.portfolio = spec;
  });

  const projects = [];
  const skipped = [];
  const assigned = portfolio.projects.filter((p) => host.projects[p.name]).sort((a, b) => host.projects[a.name].priority - host.projects[b.name].priority || a.name.localeCompare(b.name));
  for (const entry of assigned) {
    try {
      projects.push(setUp(ctx, entry, host.projects[entry.name], spec.root));
    } catch (e) {
      skipped.push({ name: entry.name, why: e.message.split("\n")[0] });
    }
  }
  // Generated: of the portfolio's projects the host keeps the ones that are ready here and
  // no other; a project the portfolio does not name stays as it is.
  const ready = new Set(projects.map((p) => p.name));
  const inPortfolio = new Set(portfolio.projects.map((p) => p.name));
  const left = [];
  for (const p of loadMachine().projects) {
    if (!inPortfolio.has(p.name) || ready.has(p.name)) continue;
    if (!skipped.some((s) => s.name === p.name)) left.push(p.name);
    forgetProject(p.name);
  }
  const lines = [
    `${name}: ${projects.length} of ${assigned.length} assigned project(s) ready, from the portfolio at ${remote}`,
    ...projects.map((p) => `  ${p.name}: ${p.path}, lanes ${p.lanes.join(", ") || "none"}${p.created.length ? ` (created ${p.created.join(", ")})` : ""}`),
    ...skipped.map((s) => `  ${s.name}: not worked here: ${s.why}`),
    ...left.map((n) => `  ${n}: no longer assigned here; its workspace and lanes stay`),
  ];
  return { text: lines.join("\n"), json: { machine: name, portfolio: remote, root: spec.root, projects, skipped, left }, exit: skipped.length ? 2 : 0 };
}
