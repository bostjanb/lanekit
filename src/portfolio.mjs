import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PRIORITY, expandHome, int, loadProject, onlyKeys, plainObject, readObject, useStoreConfig } from "./config.mjs";
import { pausedNow, readControl } from "./control.mjs";
import { eligibleTasks } from "./eligibility.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { git, gitTry } from "./git.mjs";
import { blockingCount } from "./gaps.mjs";
import { liveActivities } from "./activity.mjs";
import { fleetHosts, lanesAndHosts, profileHosts, stuckWork } from "./hosts.mjs";
import { claimedTasks, machineClaims } from "./lanes.mjs";
import { hasProfileName, readProfile } from "./profile.mjs";
import { isLive, overall, planProgress } from "./progress.mjs";
import { createStore } from "./store.mjs";

export function decideStart({ self, others, active, cap }) {
  if (cap === null || cap === undefined) return { action: "start" };
  if (active >= cap) return { action: "wait", active, cap };
  if (active + 1 < cap) return { action: "start" };
  const ahead = others
    .filter((o) => o.priority < self.priority && o.eligible > 0 && o.freeLanes > 0)
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))[0];
  return ahead ? { action: "yield", to: ahead.name } : { action: "start" };
}

export function readProject(entry, home, { offline = false } = {}) {
  try {
    const dir = expandHome(entry.path);
    const project = loadProject(dir, dir);
    const store = createStore(project, home);
    if (offline) store.requireCheckout();
    else store.sync();
    useStoreConfig(project, store.dir);
    return { ok: true, project, store, state: store.load({ strict: false }) };
  } catch (e) {
    return { ok: false, reason: e.message.split("\n")[0] };
  }
}

export function portfolioRows(machine, home, { offline = false, group, now = new Date() } = {}) {
  const portfolio = readPortfolio(machine, home, { sync: !offline });
  return machine.projects
    .filter((p) => group === undefined || p.group === group)
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
    .map((entry) => {
      const base = { name: entry.name, group: entry.group, priority: entry.priority };
      const read = readProject(entry, home, { offline });
      if (!read.ok) return { ...base, error: read.reason };
      const { state } = read;
      const plans = planProgress(state, now).plans.filter(isLive);
      const total = overall(state, plans, now);
      const mail = state.records.filter(
        (r) => r.fm.waits_on === machine.user && ((r.fm.kind === "question" && r.fm.state === "open") || (r.fm.kind === "task" && r.fm.state === "needs-input")),
      );
      return {
        ...base,
        percent: total.percent,
        nothingPlanned: total.nothingPlanned,
        done: total.done,
        inFlight: total.inFlight,
        total: total.total,
        waitingOnUser: mail.length,
        blockingGaps: read.project.gaps ? blockingCount(read.project) : null,
        next: eligibleTasks(state)[0]?.fm.title ?? null,
        ...projectFleet(read, entry.name, machine, portfolio, now),
      };
    });
}

export function startDecision(ctx, state, runnable) {
  const { machine, project, home } = ctx;
  const self = machine.projects.find((p) => p.name === project.project);
  if (!self || machine.maxActiveLanes === null) return { action: "start" };
  let active = machineClaims(state, machine).length;
  const others = [];
  for (const entry of machine.projects) {
    if (entry.name === self.name) continue;
    const read = readProject(entry, home);
    if (!read.ok) continue;
    active += machineClaims(read.state, machine).length;
    const name = read.project.project;
    const free = machine.lanes.filter(
      (l) => l.project === name && l.kind === "server" && claimedTasks(read.state, (by) => by === `${machine.machine}:${l.name}`).length === 0,
    ).length;
    const eligible = read.project.run ? eligibleTasks(read.state, "server").filter((r) => runnable(read.project, r)).length : 0;
    others.push({ name: entry.name, priority: entry.priority, eligible, freeLanes: free });
  }
  return decideStart({ self, others, active, cap: machine.maxActiveLanes });
}

export const PORTFOLIO_FILE = "portfolio.json";
export const STORE_BRANCH = "lanekit/store";
const MAX_RETRIES = 3;
const text = (v) => typeof v === "string" && v !== "";

function parsePause(file, at, value) {
  const p = plainObject(file, at, value);
  onlyKeys(file, at, p, ["until", "reason"]);
  if (p.until !== undefined && p.until !== null && (typeof p.until !== "string" || Number.isNaN(Date.parse(p.until)))) throw new UsageError(`${file}: "${at}.until" must be a time or null`);
  if (!text(p.reason)) throw new UsageError(`${file}: "${at}.reason" must be a non-empty string`);
  return { pausedUntil: p.until ?? null, reason: p.reason };
}

// portfolio.json of a portfolio repository: the projects of one owner or organisation and
// the hosts that work them. It names repositories and stores and holds no item text.
export function parsePortfolio(file, json) {
  const top = plainObject(file, "portfolio", json);
  onlyKeys(file, "portfolio", top, ["projects", "hosts"]);
  if (top.projects !== undefined && !Array.isArray(top.projects)) throw new UsageError(`${file}: "projects" must be a list`);
  const projects = (top.projects ?? []).map((entry, i) => {
    const at = `projects[${i}]`;
    const e = plainObject(file, at, entry);
    onlyKeys(file, at, e, ["name", "repository", "store", "priority", "group"]);
    for (const key of ["name", "repository"]) if (!text(e[key])) throw new UsageError(`${file}: "${at}.${key}" must be a non-empty string`);
    if (!hasProfileName(e.name)) throw new UsageError(`${file}: "${at}.name" is ${JSON.stringify(e.name)}: use letters, digits, ".", "_" and "-"`);
    if (e.group !== undefined && !text(e.group)) throw new UsageError(`${file}: "${at}.group" must be a non-empty string`);
    const store = plainObject(file, `${at}.store`, e.store);
    onlyKeys(file, `${at}.store`, store, ["remote", "branch"]);
    for (const key of ["remote", "branch"]) if (store[key] !== undefined && !text(store[key])) throw new UsageError(`${file}: "${at}.store.${key}" must be a non-empty string`);
    return {
      name: e.name,
      repository: e.repository,
      store: store.remote === undefined ? { remote: e.repository, branch: store.branch ?? STORE_BRANCH } : { remote: store.remote, branch: store.branch ?? "main" },
      priority: int(file, `${at}.priority`, e.priority, DEFAULT_PRIORITY, Number.MIN_SAFE_INTEGER),
      group: e.group ?? null,
    };
  });
  const byName = new Map();
  for (const p of projects) {
    if (byName.has(p.name)) throw new UsageError(`${file}: project ${p.name} is listed twice`);
    byName.set(p.name, p);
  }
  const hosts = {};
  for (const [name, entry] of Object.entries(plainObject(file, "hosts", top.hosts))) {
    const at = `hosts.${name}`;
    if (!hasProfileName(name)) throw new UsageError(`${file}: host ${JSON.stringify(name)} is not a machine name: use letters, digits, ".", "_" and "-"`);
    const h = plainObject(file, at, entry);
    onlyKeys(file, at, h, ["projects", "paused"]);
    const works = {};
    for (const [project, value] of Object.entries(plainObject(file, `${at}.projects`, h.projects))) {
      const pat = `${at}.projects.${project}`;
      if (!byName.has(project)) throw new UsageError(`${file}: "${pat}" names a project that "projects" does not list`);
      const w = plainObject(file, pat, value);
      onlyKeys(file, pat, w, ["lanes", "kind", "priority", "paused"]);
      if (w.kind !== undefined && !["dev", "server"].includes(w.kind)) throw new UsageError(`${file}: "${pat}.kind" must be dev or server`);
      const own = int(file, `${pat}.priority`, w.priority, null, Number.MIN_SAFE_INTEGER);
      works[project] = {
        lanes: int(file, `${pat}.lanes`, w.lanes, 1, 1),
        kind: w.kind ?? "dev",
        priority: own ?? byName.get(project).priority,
        ownPriority: own !== null,
        ...(w.paused === undefined ? {} : { paused: parsePause(file, `${pat}.paused`, w.paused) }),
      };
    }
    const paused = h.paused === undefined ? null : parsePause(file, `${at}.paused`, h.paused);
    hosts[name] = { projects: works, paused };
  }
  return { projects, hosts };
}

// The checkout of the portfolio repository that the machine file names. It is never edited
// by hand: a sync puts it at the remote branch, a write is one pushed commit.
export function openPortfolio(spec, home) {
  const dir = path.join(home, "portfolio");
  const file = path.join(dir, PORTFOLIO_FILE);
  const ref = `origin/${spec.branch}`;
  const run = (args) => git(args, { cwd: dir });

  function sync() {
    if (!fs.existsSync(path.join(dir, ".git"))) {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      git(["clone", "--quiet", spec.remote, dir]);
    }
    run(["remote", "set-url", "origin", spec.remote]);
    run(["fetch", "--quiet", "--prune", "origin"]);
    if (gitTry(["rev-parse", "--verify", "-q", ref], { cwd: dir }).code !== 0) {
      throw new UsageError(`the portfolio at ${spec.remote} has no branch ${spec.branch}: commit a ${PORTFOLIO_FILE} there`);
    }
    run(["checkout", "--quiet", "-B", spec.branch, ref]);
    run(["reset", "--quiet", "--hard", ref]);
  }

  function read() {
    if (!fs.existsSync(file)) throw new UsageError(`the portfolio at ${spec.remote} (${spec.branch}) holds no ${PORTFOLIO_FILE}`);
    return parsePortfolio(file, readObject(file));
  }

  // `change` edits the JSON of the file in place; false when it changed nothing.
  function write(change, message) {
    for (let i = 0; i < MAX_RETRIES; i++) {
      sync();
      const json = readObject(file);
      change(json);
      parsePortfolio(file, json);
      fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
      run(["add", PORTFOLIO_FILE]);
      if (gitTry(["diff", "--cached", "--quiet"], { cwd: dir }).code === 0) return false;
      run(["commit", "--quiet", "-m", message.replace(/\s*\n\s*/g, " ")]);
      if (gitTry(["push", "--quiet", "origin", `HEAD:refs/heads/${spec.branch}`], { cwd: dir }).code === 0) return true;
    }
    throw new Refused(`the portfolio at ${spec.remote} could not be pushed after ${MAX_RETRIES} tries`);
  }

  return { dir, file, sync, read, write };
}

// The portfolio the machine file names, as read from its checkout: null without one, `error`
// when it cannot be read. A sync that fails leaves the last checkout in charge.
export function readPortfolio(machine, home, { sync = false } = {}) {
  if (!machine.portfolio) return null;
  const repo = openPortfolio(machine.portfolio, home);
  if (sync) {
    try {
      repo.sync();
    } catch {
      // offline: the checkout as it is
    }
  }
  try {
    const { hosts, projects } = repo.read();
    return { error: null, hosts, projects };
  } catch (e) {
    return { error: e.message.split("\n")[0], hosts: {}, projects: [] };
  }
}

// What the portfolio says about this host: null without a portfolio.
export function hostView(machine, home, opts = {}) {
  const portfolio = readPortfolio(machine, home, opts);
  if (portfolio === null) return null;
  if (portfolio.error) return { error: portfolio.error, paused: null, projects: {} };
  const host = portfolio.hosts[machine.machine];
  if (!host) return { error: `the portfolio names no host ${machine.machine}`, paused: null, projects: {} };
  return { error: null, paused: host.paused && pausedNow(host.paused) ? host.paused : null, projects: host.projects };
}

// Why the worker of this host leaves the project alone, null when it works it: the
// portfolio assigns the host there and the project's store has its profile.
export function notWorked(view, machine, name) {
  if (view === null) return null;
  if (view.error) return view.error;
  if (!view.projects[name]) return `the portfolio does not assign ${name} to ${machine.machine}`;
  if (machine.profile === null) return `the store of ${name} has no profile for ${machine.machine}`;
  const { paused } = view.projects[name];
  if (paused && pausedNow(paused)) return `${name} is paused on ${machine.machine}: ${paused.reason}`;
  return null;
}

// The pause in force for this host in one project: the portfolio's, else the store's.
export function pauseOf(machine, home, storeDir, view = hostView(machine, home)) {
  return view?.paused ?? readControl(storeDir, machine.machine);
}

// The pause in force for any host of a project: the portfolio's for the host, the portfolio's
// for the host in this project, else the store's.
export function pauseFor(portfolio, storeDir, project) {
  return (host) => {
    const own = portfolio?.hosts[host]?.paused;
    if (own && pausedNow(own)) return own;
    const here = portfolio?.hosts[host]?.projects[project]?.paused;
    if (here && pausedNow(here)) return here;
    const control = readControl(storeDir, host);
    return pausedNow(control) ? control : null;
  };
}

// The hosts that work a project and how they stand (SPEC 10.7): with a portfolio the hosts it
// assigns there, else every host the store has a profile for. `stuck` lists the eligible
// tasks that none of them may take.
export function projectFleet(read, name, machine, portfolio, now) {
  const { project, store, state } = read;
  const profiled = profileHosts(store.dir);
  const assigned = portfolio && !portfolio.error ? Object.keys(portfolio.hosts).filter((h) => portfolio.hosts[h].projects[name]).sort() : null;
  const names = assigned ?? profiled;
  const model = lanesAndHosts(state, now, liveActivities(store.dir, machine, project.project));
  const hosts = fleetHosts(model, names, now, { paused: pauseFor(portfolio, store.dir, name), hasProfile: (h) => profiled.includes(h) });
  const profiles = names.map((host) => {
    try {
      return { host, profile: profiled.includes(host) ? readProfile(store.dir, host, project) : null };
    } catch {
      return { host, profile: null };
    }
  });
  return { hosts, stuck: assigned || names.length ? stuckWork(state, profiles) : [] };
}
