import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENT } from "./agents/index.mjs";
import { UsageError } from "./errors.mjs";
import { gitTry } from "./git.mjs";
import { readWorkspaces, stateFile, writeWorkspaces } from "./machine-state.mjs";
import { DEFAULT_EFFORTS, DEFAULT_TIERS } from "./tiers.mjs";
import { MIN_VERSION_FORMAT } from "./version.mjs";

const KNOWN = ["project", "idPrefix", "store", "gaps", "branches", "integrationBranch", "landBranch", "lane", "gate", "services", "stamps", "run", "agent", "precheck", "minVersion", "sets", "serialPaths", "bundle", "migrations"];

function findUp(start, name) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
    if (path.dirname(dir) === dir) return null;
  }
}

function nonEmptyString(v) {
  return typeof v === "string" && v !== "";
}

export function stringList(file, name, v) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => !nonEmptyString(x))) {
    throw new UsageError(`${file}: "${name}" must be a list of non-empty strings`);
  }
  return v;
}

export function plainObject(file, name, v) {
  if (v === undefined) return {};
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new UsageError(`${file}: "${name}" must be an object`);
  return v;
}

export function int(file, name, v, fallback, min) {
  if (v === undefined) return fallback;
  if (!Number.isInteger(v) || v < min) throw new UsageError(`${file}: "${name}" must be an integer >= ${min}`);
  return v;
}

function bool(file, name, v, fallback) {
  if (v === undefined) return fallback;
  if (typeof v !== "boolean") throw new UsageError(`${file}: "${name}" must be true or false`);
  return v;
}

export function number(file, name, v, fallback) {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new UsageError(`${file}: "${name}" must be a number >= 0`);
  return v;
}

function optionalString(file, name, v, fallback) {
  if (v === undefined) return fallback;
  if (!nonEmptyString(v)) throw new UsageError(`${file}: "${name}" must be a non-empty string`);
  return v;
}

function oneOf(file, name, v, allowed, fallback) {
  if (v === undefined) return fallback;
  if (!allowed.includes(v)) throw new UsageError(`${file}: "${name}" must be one of ${allowed.join(", ")}`);
  return v;
}

export function onlyKeys(file, name, obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new UsageError(`${file}: unknown key "${name}.${key}"`);
  }
}

// run.gate defaults to on without a bundle block and to off with one: then the bundle gate
// is the one full gate and a task goes to review on its precheck.
function parseRun(file, v, bundle) {
  if (v === undefined) return null;
  const run = plainObject(file, "run", v);
  onlyKeys(file, "run", run, ["models", "maxTurns", "implementPrompt", "reviewPrompt", "reviewModel", "reviewRounds", "attempts", "maxTasksPerDay", "stopAfterFailures", "unansweredPolicy", "whenIdle", "pollSec", "reconcile", "gate"]);
  const models = plainObject(file, "run.models", run.models);
  for (const [stamp, model] of Object.entries(models)) {
    if (!nonEmptyString(model)) throw new UsageError(`${file}: "run.models.${stamp}" must be a non-empty string`);
  }
  return {
    models,
    maxTurns: int(file, "run.maxTurns", run.maxTurns, 250, 1),
    implementPrompt: optionalString(file, "run.implementPrompt", run.implementPrompt, null),
    reviewPrompt: optionalString(file, "run.reviewPrompt", run.reviewPrompt, null),
    reviewModel: optionalString(file, "run.reviewModel", run.reviewModel, null),
    reviewRounds: int(file, "run.reviewRounds", run.reviewRounds, 2, 0),
    attempts: int(file, "run.attempts", run.attempts, 3, 1),
    maxTasksPerDay: int(file, "run.maxTasksPerDay", run.maxTasksPerDay, null, 1),
    stopAfterFailures: int(file, "run.stopAfterFailures", run.stopAfterFailures, null, 1),
    unansweredPolicy: oneOf(file, "run.unansweredPolicy", run.unansweredPolicy, ["next", "wait"], "next"),
    whenIdle: parseWhenIdle(file, run.whenIdle),
    pollSec: number(file, "run.pollSec", run.pollSec, 120),
    reconcile: bool(file, "run.reconcile", run.reconcile, false),
    gate: bool(file, "run.gate", run.gate, bundle === null),
  };
}

// run.whenIdle of the settings, or whenIdle of a machine profile under `name`, where a max
// of 0 turns the idle gap work off.
export function parseWhenIdle(file, v, name = "run.whenIdle", minMax = 1) {
  if (v === undefined) return null;
  const w = plainObject(file, name, v);
  onlyKeys(file, name, w, ["gaps"]);
  if (w.gaps === undefined) return null;
  const g = plainObject(file, `${name}.gaps`, w.gaps);
  onlyKeys(file, `${name}.gaps`, g, ["max", "severity", "paths", "tier"]);
  if (g.max === undefined) throw new UsageError(`${file}: "${name}.gaps.max" is required`);
  const severity = g.severity === undefined ? null : stringList(file, `${name}.gaps.severity`, g.severity);
  if (severity !== null && severity.length === 0) throw new UsageError(`${file}: "${name}.gaps.severity" must not be empty`);
  const paths = stringList(file, `${name}.gaps.paths`, g.paths);
  if (paths.some((p) => path.isAbsolute(p) || p.split("/").includes(".."))) throw new UsageError(`${file}: "${name}.gaps.paths" are paths inside the project`);
  return { gaps: { max: int(file, `${name}.gaps.max`, g.max, null, minMax), severity, paths, tier: optionalString(file, `${name}.gaps.tier`, g.tier, null) } };
}

// The keys of a whenIdle.gaps rule that name things of the gap register and the tiers.
export function checkWhenIdle(file, whenIdle, gaps, agent, name = "run.whenIdle") {
  const rule = whenIdle?.gaps;
  if (!rule) return;
  if (!gaps) throw new UsageError(`${file}: "${name}.gaps" needs a "gaps" register`);
  rule.severity ??= gaps.severities;
  for (const sev of rule.severity) if (!gaps.severities.includes(sev)) throw new UsageError(`${file}: "${name}.gaps.severity" names ${sev}, which is not in "gaps.severities"`);
  if (rule.tier !== null && !agent.tiers.includes(rule.tier)) throw new UsageError(`${file}: "${name}.gaps.tier" names ${rule.tier}, which is not in "agent.tiers"`);
}

function heartbeatSec(file, v) {
  const sec = int(file, "runner.heartbeatSec", v, 600, 60);
  if (sec > 600) throw new UsageError(`${file}: "runner.heartbeatSec" must be at most 600: a heartbeat older than 20 minutes reads no heartbeat`);
  return sec;
}

function parseRunner(file, v) {
  const runner = plainObject(file, "runner", v);
  onlyKeys(file, "runner", runner, ["agent", "bin", "claude", "wrap", "minFreeMemMb", "minFreeDiskGb", "idleSleepSec", "limitSleepSec", "heartbeatSec", "heavy"]);
  const claude = optionalString(file, "runner.claude", runner.claude, null);
  const bin = optionalString(file, "runner.bin", runner.bin, null);
  if (claude !== null && bin !== null && claude !== bin) {
    throw new UsageError(`${file}: "runner.claude" is a deprecated alias of "runner.bin" and the two differ; keep "runner.bin" only`);
  }
  return {
    agent: optionalString(file, "runner.agent", runner.agent, DEFAULT_AGENT),
    bin: bin ?? claude,
    wrap: optionalString(file, "runner.wrap", runner.wrap, ""),
    heavy: stringList(file, "runner.heavy", runner.heavy),
    minFreeMemMb: number(file, "runner.minFreeMemMb", runner.minFreeMemMb, 1500),
    minFreeDiskGb: number(file, "runner.minFreeDiskGb", runner.minFreeDiskGb, 5),
    idleSleepSec: number(file, "runner.idleSleepSec", runner.idleSleepSec, 300),
    limitSleepSec: number(file, "runner.limitSleepSec", runner.limitSleepSec, 1800),
    heartbeatSec: heartbeatSec(file, runner.heartbeatSec),
  };
}

function nameList(file, name, v, fallback) {
  const list = v === undefined ? fallback : stringList(file, name, v);
  if (list.length === 0 || new Set(list).size !== list.length || list.some((x) => !/^[a-z][a-z0-9-]*$/.test(x))) {
    throw new UsageError(`${file}: "${name}" must be a non-empty list of distinct lowercase names`);
  }
  return list;
}

function parseAgent(file, v, base, where = "the project") {
  const agent = plainObject(file, "agent", v);
  onlyKeys(file, "agent", agent, ["rules", "tiers", "efforts", "models"]);
  const tiers = nameList(file, "agent.tiers", agent.tiers, DEFAULT_TIERS);
  const efforts = nameList(file, "agent.efforts", agent.efforts, DEFAULT_EFFORTS);
  const models = plainObject(file, "agent.models", agent.models);
  for (const [tier, model] of Object.entries(models)) {
    if (tier !== "default" && !tiers.includes(tier)) throw new UsageError(`${file}: "agent.models.${tier}" is not in "agent.tiers"`);
    if (!nonEmptyString(model)) throw new UsageError(`${file}: "agent.models.${tier}" must be a non-empty string`);
  }
  const rules = optionalString(file, "agent.rules", agent.rules, null);
  if (rules !== null && (path.isAbsolute(rules) || path.relative(base, path.resolve(base, rules)).startsWith(".."))) {
    throw new UsageError(`${file}: "agent.rules" must be a path inside ${where}`);
  }
  return { tiers, efforts, models, rules, configured: v !== undefined };
}

export const GAP_SECTIONS = ["Gap", "Safe to do anyway", "Closed by", "What proved it", "Detail"];
export const GAP_LIMIT_KEYS = ["gap", "safeToDoAnyway", "closedBy", "whatProvedIt", "detail"];
const GAP_DEFAULT_SEVERITIES = ["blocking", "deferred", "watch"];

function parseGaps(file, v) {
  if (v === undefined) return null;
  const g = plainObject(file, "gaps", v);
  if (!nonEmptyString(g.dir) || !nonEmptyString(g.prefix)) throw new UsageError(`${file}: "gaps" needs "dir" and "prefix"`);
  onlyKeys(file, "gaps", g, ["dir", "prefix", "severities", "blocking", "limits", "staleDays", "tags", "surfaceMustExist", "surfaceNotIgnored", "idMinDigits", "closedRequires", "strictFiles", "allow"]);
  const severities = g.severities === undefined ? GAP_DEFAULT_SEVERITIES : stringList(file, "gaps.severities", g.severities);
  if (severities.length === 0 || new Set(severities).size !== severities.length || severities.some((x) => !/^[a-z][a-z0-9-]*$/.test(x))) {
    throw new UsageError(`${file}: "gaps.severities" must be a non-empty list of distinct lowercase names`);
  }
  const blocking = g.blocking === undefined ? severities.filter((x) => x === "blocking") : stringList(file, "gaps.blocking", g.blocking);
  for (const b of blocking) if (!severities.includes(b)) throw new UsageError(`${file}: "gaps.blocking" names ${b}, which is not in "gaps.severities"`);
  const limits = plainObject(file, "gaps.limits", g.limits);
  onlyKeys(file, "gaps.limits", limits, GAP_LIMIT_KEYS);
  for (const [name, n] of Object.entries(limits)) int(file, `gaps.limits.${name}`, n, 0, 1);
  const closedRequires = stringList(file, "gaps.closedRequires", g.closedRequires);
  for (const name of closedRequires) {
    if (!GAP_SECTIONS.includes(name)) throw new UsageError(`${file}: "gaps.closedRequires" names ${name}, which is not a section (${GAP_SECTIONS.join(", ")})`);
  }
  const strictFiles = bool(file, "gaps.strictFiles", g.strictFiles, false);
  if (g.allow !== undefined && !strictFiles) throw new UsageError(`${file}: "gaps.allow" needs "gaps.strictFiles": true`);
  const allow = g.allow === undefined ? ["README.md"] : stringList(file, "gaps.allow", g.allow);
  if (allow.some((n) => n.includes("/"))) throw new UsageError(`${file}: "gaps.allow" lists file names, not paths`);
  return {
    dir: g.dir,
    prefix: g.prefix,
    severities,
    blocking,
    limits,
    staleDays: int(file, "gaps.staleDays", g.staleDays, 60, 1),
    tags: g.tags === undefined ? null : stringList(file, "gaps.tags", g.tags),
    surfaceMustExist: bool(file, "gaps.surfaceMustExist", g.surfaceMustExist, false),
    surfaceNotIgnored: bool(file, "gaps.surfaceNotIgnored", g.surfaceNotIgnored, false),
    idMinDigits: int(file, "gaps.idMinDigits", g.idMinDigits, null, 1),
    closedRequires,
    strictFiles,
    allow: strictFiles ? allow : [],
  };
}

export const DEFAULT_LANE_TEMPLATE = "{parent}/{dir}-lane-{lane}";
const PLACEHOLDERS = ["parent", "project", "dir", "lane"];

function parsePathTemplate(file, v) {
  const t = optionalString(file, "lane.pathTemplate", v, DEFAULT_LANE_TEMPLATE);
  for (const [, name] of t.matchAll(/\{([^}]*)\}/g)) {
    if (!PLACEHOLDERS.includes(name)) throw new UsageError(`${file}: "lane.pathTemplate" has an unknown placeholder {${name}}; known: ${PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}`);
  }
  if (!t.includes("{lane}")) throw new UsageError(`${file}: "lane.pathTemplate" must contain {lane}`);
  return t;
}

export const DEFAULT_PRIORITY = 100;

function parseProjects(file, v) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new UsageError(`${file}: "projects" must be a list`);
  const names = new Set();
  return v.map((entry, i) => {
    const at = `projects[${i}]`;
    const e = plainObject(file, at, entry);
    if (!nonEmptyString(e.name)) throw new UsageError(`${file}: "${at}.name" must be a non-empty string`);
    if (!nonEmptyString(e.path)) throw new UsageError(`${file}: "${at}.path" must be a non-empty string`);
    if (names.has(e.name)) throw new UsageError(`${file}: project ${e.name} is listed twice`);
    names.add(e.name);
    return { ...e, priority: int(file, `${at}.priority`, e.priority, DEFAULT_PRIORITY, Number.MIN_SAFE_INTEGER), group: optionalString(file, `${at}.group`, e.group, null) };
  });
}

export function expandHome(p) {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

export const STORE_CONFIG = "config/project.json";
export const AGENTS_DIR = "config/agents";
const OLD_WORKSPACE_FILE = path.join(".lanekit", "workspace.json");
const WORKSPACE_KEYS = ["project", "store", "checkout", "lanes"];

// The workspace file of a folder: lanekit.json at its root.
export function workspaceFile(dir) {
  return path.join(dir, "lanekit.json");
}

// The workspace file of lk 0.10 and earlier, still read.
export function oldWorkspaceFile(dir) {
  return path.join(dir, OLD_WORKSPACE_FILE);
}

// A lanekit.json that holds only the keys of the workspace file is one. Any other key makes
// it the settings of a project, which always name idPrefix, so the two never overlap.
export const isWorkspaceJson = (json) => Object.keys(json).every((key) => WORKSPACE_KEYS.includes(key));

// The nearest pointer to the project, walking up: a lanekit.json (`kind` "workspace" or
// "settings"), or the old workspace file (`kind` "old").
function locate(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const file = workspaceFile(dir);
    if (fs.existsSync(file)) {
      const json = readObject(file);
      return { file, dir, json, kind: isWorkspaceJson(json) ? "workspace" : "settings" };
    }
    const old = oldWorkspaceFile(dir);
    if (fs.existsSync(old)) return { file: old, dir, json: readObject(old), kind: "old" };
    if (path.dirname(dir) === dir) return null;
  }
}

export function readObject(file, text) {
  let json;
  try {
    json = JSON.parse(text ?? fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(`${file}: ${e.message}`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new UsageError(`${file}: must be a JSON object`);
  }
  return json;
}

function parseStore(file, v) {
  if (!v || !nonEmptyString(v.remote)) throw new UsageError(`${file}: "store.remote" is required`);
  if (v.branch !== undefined && !nonEmptyString(v.branch)) throw new UsageError(`${file}: "store.branch" must be a non-empty string`);
  return { remote: v.remote, branch: v.branch ?? "main" };
}

// branches.base and branches.work, with integrationBranch and landBranch read as their old
// names. `keys` holds the name each one was configured under, null when it was not.
function parseBranches(file, json) {
  for (const old of ["integrationBranch", "landBranch"]) {
    if (json[old] !== undefined && !nonEmptyString(json[old])) throw new UsageError(`${file}: "${old}" must be a non-empty string`);
  }
  const b = plainObject(file, "branches", json.branches);
  onlyKeys(file, "branches", b, ["base", "work", "deleteMerged", "archiveTags"]);
  const pick = (name, old) => {
    const v = optionalString(file, `branches.${name}`, b[name], null);
    if (v !== null && json[old] !== undefined && json[old] !== v) throw new UsageError(`${file}: "branches.${name}" and "${old}" (its old name) differ; keep "branches.${name}" only`);
    return v !== null ? { value: v, key: `branches.${name}` } : json[old] !== undefined ? { value: json[old], key: old } : { value: null, key: null };
  };
  const base = pick("base", "integrationBranch");
  const work = pick("work", "landBranch");
  const options = { deleteMerged: bool(file, "branches.deleteMerged", b.deleteMerged, false), archiveTags: bool(file, "branches.archiveTags", b.archiveTags, false) };
  if (options.deleteMerged && base.key !== "branches.base") throw new UsageError(`${file}: "branches.deleteMerged" needs "branches.base" set explicitly, under that name`);
  return { base: base.value, work: work.value ?? base.value, keys: { base: base.key, work: work.key }, options };
}

// The named check sets a machine profile may run in place of the full gate and precheck.
function parseSets(file, v) {
  const sets = plainObject(file, "sets", v);
  const out = {};
  for (const [name, set] of Object.entries(sets)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || name === "full") throw new UsageError(`${file}: "sets.${name}" must have a lowercase name other than full`);
    const s = plainObject(file, `sets.${name}`, set);
    onlyKeys(file, `sets.${name}`, s, ["gate", "precheck"]);
    out[name] = {};
    for (const key of ["gate", "precheck"]) if (s[key] !== undefined) out[name][key] = stringList(file, `sets.${name}.${key}`, s[key]);
  }
  return out;
}

function parseSerialPaths(file, v) {
  const paths = stringList(file, "serialPaths", v);
  if (paths.some((p) => path.isAbsolute(p) || p.split("/").includes(".."))) throw new UsageError(`${file}: "serialPaths" are paths inside the project`);
  return paths;
}

// When the worker bundles by itself; null when the project does not say, and then it never does.
// incomingGate is what a bundle runs after it was built again on a work branch that moved under its gate
// (empty: the full gate), maxPushRetries how often one bundle does that; 0 is never. maxStack
// is on how many tasks in review an idle lane of the worker may stack a task (SPEC 8.3); 0,
// the default, is never: an lk older than the key refuses a project that sets it.
function parseBundle(file, v) {
  if (v === undefined) return null;
  const b = plainObject(file, "bundle", v);
  onlyKeys(file, "bundle", b, ["min", "maxGates", "maxWaitHours", "incomingGate", "maxPushRetries", "maxStack"]);
  return {
    min: int(file, "bundle.min", b.min, 3, 1),
    maxGates: int(file, "bundle.maxGates", b.maxGates, 4, 1),
    maxWaitHours: int(file, "bundle.maxWaitHours", b.maxWaitHours, 24, 1),
    incomingGate: stringList(file, "bundle.incomingGate", b.incomingGate),
    maxPushRetries: int(file, "bundle.maxPushRetries", b.maxPushRetries, 3, 0),
    maxStack: int(file, "bundle.maxStack", b.maxStack, 0, 0),
  };
}

function nullable(v) {
  return v === null ? undefined : v;
}

// A glob of one path or ref: `*` and `?` stay inside one segment.
export function globRegex(glob) {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]");
  return new RegExp(`^${body}$`);
}

function regexSource(file, name, v, fallback, groups) {
  const src = optionalString(file, name, nullable(v), fallback);
  if (src === null) return null;
  try {
    new RegExp(src);
  } catch (e) {
    throw new UsageError(`${file}: "${name}" is not a valid regular expression: ${e.message}`);
  }
  if (groups !== undefined && new RegExp(`${src}|`).exec("").length - 1 !== groups) {
    throw new UsageError(`${file}: "${name}" must have exactly one capture group, the order key`);
  }
  return src;
}

const outsideProject = (p) => path.posix.isAbsolute(p) || p === ".." || p.startsWith("../");

export const MIGRATIONS_UNITS = "^(\\d+)_";
const CHAIN_KEYS = ["name", "dir", "group", "units", "ledgers"];

// The chains of the migrations settings, or of the output of chainsCommand (`keys` then
// leaves out units). A `*` in dir is one segment; `{n}` in name is the segment of the n-th `*`.
export function parseChains(file, name, v, keys = CHAIN_KEYS) {
  if (!Array.isArray(v) || v.length === 0) throw new UsageError(`${file}: "${name}" must be a non-empty list`);
  const dirs = new Map();
  return v.map((entry, i) => {
    const at = `${name}[${i}]`;
    const c = plainObject(file, at, entry);
    onlyKeys(file, at, c, keys);
    if (!nonEmptyString(c.name)) throw new UsageError(`${file}: "${at}.name" must be a non-empty string`);
    if (!nonEmptyString(c.dir)) throw new UsageError(`${file}: "${at}.dir" must be a non-empty string`);
    const dir = path.posix.normalize(c.dir).replace(/\/$/, "");
    if (dir === "." || outsideProject(dir)) throw new UsageError(`${file}: "${at}.dir" must be a folder inside the project`);
    const stars = dir.split("*").length - 1;
    for (const [, n] of c.name.matchAll(/\{(\d+)\}/g)) {
      if (Number(n) < 1 || Number(n) > stars) throw new UsageError(`${file}: "${at}.name" uses {${n}}, but "${at}.dir" has ${stars} *`);
    }
    if (stars > 0 && !/\{\d+\}/.test(c.name)) throw new UsageError(`${file}: "${at}.name" must use {1}, the segment * matched, or every match gets the same name`);
    if (dirs.has(dir)) throw new UsageError(`${file}: "${at}.dir" is the dir of ${dirs.get(dir)} too: one chain per directory`);
    dirs.set(dir, at);
    const ledgers = stringList(file, `${at}.ledgers`, nullable(c.ledgers));
    for (const l of ledgers) {
      if (path.posix.isAbsolute(l) || outsideProject(path.posix.normalize(path.posix.join(dir, l)))) throw new UsageError(`${file}: "${at}.ledgers" names ${l}, which is outside the project`);
    }
    return { name: c.name, dir, group: optionalString(file, `${at}.group`, nullable(c.group), null), units: regexSource(file, `${at}.units`, c.units, null, 1), ledgers };
  });
}

const KEY_FORMAT = /^%(0[1-9]\d*)?d$/;
const UTC_FORMAT = /^utc:(?:[^%]|%[YmdHMS%])*%[YmdHMS](?:[^%]|%[YmdHMS%])*$/;

// The `migrations` block (SPEC 7.4), null when absent. `branches` is what parseBranches read:
// the work branch may be neither the base branch nor protected when the work branch is squashed.
function parseMigrations(file, v, branches) {
  if (v === undefined) return null;
  const m = plainObject(file, "migrations", v);
  onlyKeys(file, "migrations", m, ["chains", "chainsCommand", "units", "keyFormat", "keep", "adapter", "fold", "squash", "workDatabases", "commands", "protect", "archiveTags", "squashName"]);
  const chainsCommand = optionalString(file, "migrations.chainsCommand", nullable(m.chainsCommand), null);
  if (nullable(m.chains) === undefined && chainsCommand === null) throw new UsageError(`${file}: "migrations" needs "chains" or "chainsCommand"`);
  if (nullable(m.chains) !== undefined && chainsCommand !== null) throw new UsageError(`${file}: "migrations.chains" and "migrations.chainsCommand" exclude each other`);
  const chains = chainsCommand === null ? parseChains(file, "migrations.chains", m.chains) : null;
  const keyFormat = optionalString(file, "migrations.keyFormat", nullable(m.keyFormat), null);
  if (keyFormat !== null && !KEY_FORMAT.test(keyFormat) && !UTC_FORMAT.test(keyFormat)) {
    throw new UsageError(`${file}: "migrations.keyFormat" must be %d, %0<N>d or utc:<strftime> with %Y %m %d %H %M %S`);
  }
  const keep = plainObject(file, "migrations.keep", nullable(m.keep));
  onlyKeys(file, "migrations.keep", keep, ["marker", "paths"]);
  const commands = plainObject(file, "migrations.commands", nullable(m.commands));
  onlyKeys(file, "migrations.commands", commands, ["fold", "squash", "verify", "rebaseline", "rebaselineShared"]);
  const command = (name) => optionalString(file, `migrations.commands.${name}`, nullable(commands[name]), null);
  const out = {
    chains,
    chainsCommand,
    units: regexSource(file, "migrations.units", m.units, MIGRATIONS_UNITS, 1),
    keyFormat,
    keep: { marker: optionalString(file, "migrations.keep.marker", nullable(keep.marker), "lanekit:keep"), paths: regexSource(file, "migrations.keep.paths", keep.paths, null) },
    adapter: oneOf(file, "migrations.adapter", nullable(m.adapter), ["command", "numbered"], "command"),
    fold: oneOf(file, "migrations.fold", nullable(m.fold), ["off", "bundle", "always"], "off"),
    squash: oneOf(file, "migrations.squash", nullable(m.squash), ["off", "bundle", "pack", "manual"], "off"),
    workDatabases: oneOf(file, "migrations.workDatabases", nullable(m.workDatabases), ["lanes", "shared"], null),
    commands: {
      fold: command("fold"),
      squash: command("squash"),
      verify: command("verify"),
      rebaseline: stringList(file, "migrations.commands.rebaseline", nullable(commands.rebaseline)),
      rebaselineShared: stringList(file, "migrations.commands.rebaselineShared", nullable(commands.rebaselineShared)),
    },
    protect: stringList(file, "migrations.protect", nullable(m.protect)),
    archiveTags: bool(file, "migrations.archiveTags", nullable(m.archiveTags), true),
    squashName: null,
  };
  out.squashName = optionalString(file, "migrations.squashName", nullable(m.squashName), out.squash === "bundle" ? "bundle_{short}" : "pack_{date}");
  for (const [, name] of out.squashName.matchAll(/\{([^}]*)\}/g)) {
    if (!["date", "short", "n"].includes(name)) throw new UsageError(`${file}: "migrations.squashName" has an unknown placeholder {${name}}; known: {date}, {short}, {n}`);
  }
  if (out.squashName.includes("/")) throw new UsageError(`${file}: "migrations.squashName" is a name, not a path`);
  for (const p of out.protect) if (p === "tag:") throw new UsageError(`${file}: "migrations.protect" has "tag:" without a glob`);
  const { fold, squash } = out;
  const needs = (key, what) => new UsageError(`${file}: "migrations.${key}": ${out[key]} needs ${what}`);
  if (out.adapter === "command" && fold !== "off" && out.commands.fold === null) throw needs("fold", `"migrations.commands.fold" (the command adapter)`);
  if (out.adapter === "command" && squash !== "off" && out.commands.squash === null) throw needs("squash", `"migrations.commands.squash" (the command adapter)`);
  if (squash !== "off" && out.commands.verify === null) throw needs("squash", `"migrations.commands.verify"`);
  if (squash === "bundle" && fold === "off") throw needs("squash", `"migrations.fold": bundle or always`);
  if (squash === "pack" || squash === "manual") {
    if (fold !== "always") throw needs("squash", `"migrations.fold": always`);
    if (out.workDatabases === null) throw needs("squash", `"migrations.workDatabases": lanes or shared`);
    if (branches.keys.base !== "branches.base") throw needs("squash", `"branches.base" set explicitly, under that name (the base branch is always protected)`);
    const work = branches.work;
    if (work === null || work === branches.base) throw needs("squash", `a work branch other than the base branch, which is always protected`);
    const held = out.protect.find((p) => !p.startsWith("tag:") && globRegex(p).test(work));
    if (held) throw new UsageError(`${file}: "migrations.protect" holds the work branch ${work} (${held}), which "migrations.squash": ${squash} rewrites`);
  }
  if (out.workDatabases === "shared" && out.commands.rebaselineShared.length === 0) throw needs("workDatabases", `"migrations.commands.rebaselineShared"`);
  return out;
}

// The settings of a project, from the JSON of a lanekit.json or of the store's
// config/project.json. `agentsBase` is where agent.rules and the prompts are resolved.
function parseSettings(file, json, agentsBase, where) {
  for (const key of Object.keys(json)) {
    if (!KNOWN.includes(key)) throw new UsageError(`${file}: unknown top-level key "${key}"`);
  }
  if (!nonEmptyString(json.project)) throw new UsageError(`${file}: "project" is required`);
  if (!nonEmptyString(json.idPrefix) || !/^[A-Z][A-Z0-9]*$/.test(json.idPrefix)) {
    throw new UsageError(`${file}: "idPrefix" is required and must be uppercase letters and digits`);
  }
  const gaps = parseGaps(file, json.gaps);
  if (json.minVersion !== undefined && !(typeof json.minVersion === "string" && MIN_VERSION_FORMAT.test(json.minVersion))) {
    throw new UsageError(`${file}: "minVersion" must be a version like 0.9.0`);
  }
  const branches = parseBranches(file, json);
  const lane = plainObject(file, "lane", json.lane);
  const services = plainObject(file, "services", json.services);
  const bundle = parseBundle(file, json.bundle);
  const run = parseRun(file, json.run, bundle);
  const agent = parseAgent(file, json.agent, agentsBase, where);
  checkWhenIdle(file, run?.whenIdle, gaps, agent);
  return {
    project: json.project,
    minVersion: json.minVersion ?? null,
    integrationBranch: branches.base,
    landBranch: branches.work,
    branchKeys: branches.keys,
    branches: branches.options,
    lane: { setup: stringList(file, "lane.setup", lane.setup), copy: stringList(file, "lane.copy", lane.copy), pathTemplate: parsePathTemplate(file, lane.pathTemplate) },
    gate: stringList(file, "gate", json.gate),
    precheck: stringList(file, "precheck", json.precheck),
    sets: parseSets(file, json.sets),
    serialPaths: parseSerialPaths(file, json.serialPaths),
    bundle,
    migrations: parseMigrations(file, json.migrations, branches),
    run,
    agent,
    services: { up: stringList(file, "services.up", services.up), down: stringList(file, "services.down", services.down) },
    idPrefix: json.idPrefix,
    gaps,
    raw: json,
  };
}

const insideRepo = (dir) => findUp(dir, ".git") !== null;

const LANE_KINDS = ["dev", "server"];

// The lanes of a workspace that differ from a plain dev lane at lanes/<name>:
// { <name>: { kind, own, worker, path, ignored } }.
function parseLocalLanes(file, v) {
  const lanes = plainObject(file, "lanes", v);
  const out = {};
  for (const [name, entry] of Object.entries(lanes)) {
    if (!/^[a-z0-9]+$/.test(name)) throw new UsageError(`${file}: lane name "${name}" must match ^[a-z0-9]+$`);
    const at = `lanes.${name}`;
    const e = plainObject(file, at, entry);
    onlyKeys(file, at, e, ["kind", "own", "worker", "path", "ignored"]);
    const own = bool(file, `${at}.own`, e.own, false);
    const worker = bool(file, `${at}.worker`, e.worker, false);
    if (worker && !own) throw new UsageError(`${file}: "${at}.worker" is for the project's own checkout ("own": true)`);
    out[name] = { kind: oneOf(file, `${at}.kind`, e.kind, LANE_KINDS, "dev"), own, worker, path: optionalString(file, `${at}.path`, e.path, null), ignored: bool(file, `${at}.ignored`, e.ignored, false) };
  }
  return out;
}

// Where the project is: from a lanekit.json with settings, all of them (source "file"); from a
// workspace file, only the project name, the store, the folders and the lane exceptions
// (source "workspace"), and useStoreConfig reads the settings from the store. `fileKind` says
// which file it was: "settings", "workspace" or "old" (.lanekit/workspace.json).
//   root       the main checkout of the project (a workspace: <workspace>/<checkout>, "code" by
//              default; the workspace folder when that does not exist)
//   checkout   where repository paths resolve, such as the gap register: the folder of the
//              lanekit.json or the main checkout, null when there is none; bin/lk.mjs sets it
//              to the current lane
//   workspace  the workspace folder, null for a lanekit.json inside a repository
export function loadProject(projectDir, cwd) {
  const start = path.resolve(projectDir ?? cwd);
  const found = locate(start);
  if (!found) throw new UsageError(`no lanekit.json or ${OLD_WORKSPACE_FILE} found from ${start}`);
  const { file, dir, json, kind } = found;
  if (kind === "settings") {
    const store = parseStore(file, json.store);
    return { ...parseSettings(file, json, dir), store, root: dir, checkout: dir, workspace: insideRepo(dir) ? null : dir, file, source: "file", fileKind: kind, agentsDir: null, localLanes: {} };
  }
  onlyKeys(file, "workspace", json, kind === "old" ? ["project", "store", "checkout"] : WORKSPACE_KEYS);
  if (!nonEmptyString(json.project)) throw new UsageError(`${file}: "project" is required`);
  const checkout = optionalString(file, "checkout", json.checkout, "code");
  const main = path.resolve(dir, checkout);
  const has = fs.existsSync(main);
  const local = { project: json.project, store: parseStore(file, json.store), localLanes: parseLocalLanes(file, json.lanes) };
  return { ...local, root: has ? main : dir, checkout: has ? main : null, workspace: dir, file, source: "workspace", fileKind: kind, workspaceJson: json, agentsDir: null };
}

// project.checkout; a project built without it (not by loadProject) uses root.
export const checkoutOf = (project) => (project.checkout === undefined ? project.root : project.checkout);

// The main checkout of the project, or null: a workspace folder is not one.
export function mainCheckout(project) {
  return project.workspace && samePath(project.root, project.workspace) ? null : project.root;
}

// The checkouts of the project's lanes on this machine that exist, in the order of the machine file.
export function laneCheckouts(project, machine = loadMachine()) {
  return addWorkspaceLanes(machine, project).lanes.filter((l) => l.project === project.project).map((l) => expandHome(l.path)).filter((dir) => fs.existsSync(dir));
}

// Where the gap register is read (SPEC 12.5): { cwd, ref }. In the checkout (project.checkout),
// its working tree, or with `fetched` origin/<landBranch> as last fetched when the checkout has
// that ref. Without a checkout, origin/<landBranch> in the first lane of the project that has
// it; cwd is null when none has.
export function registerSource(project, { fetched = false } = {}) {
  const ref = project.landBranch ? `refs/remotes/origin/${project.landBranch}` : null;
  const has = (dir) => ref !== null && gitTry(["rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: dir }).code === 0;
  const checkout = checkoutOf(project);
  if (checkout) return { cwd: checkout, ref: fetched && has(checkout) ? ref : null };
  const lane = laneCheckouts(project).find(has) ?? null;
  return { cwd: lane, ref: lane === null ? null : ref };
}

export function parseStoreConfig(storeDir, project, text) {
  const file = path.join(storeDir, STORE_CONFIG);
  const json = readObject(file, text);
  if (json.store !== undefined) throw new UsageError(`${file}: "store" is not a setting of the store: ${project.file} names it`);
  const settings = parseSettings(file, json, path.join(storeDir, AGENTS_DIR), AGENTS_DIR);
  if (settings.project !== project.project) throw new UsageError(`${file}: "project" is ${settings.project}, but ${project.file} names ${project.project}`);
  return settings;
}

// The settings of the store win once it holds config/project.json: every machine then reads
// the same ones, whether or not its checkout still has a lanekit.json. Changes `project` in
// place, because the store object holds it.
export function useStoreConfig(project, storeDir) {
  const file = path.join(storeDir, STORE_CONFIG);
  if (!fs.existsSync(file)) {
    if (project.source === "workspace") throw new UsageError(`${project.file} names the store, but the store holds no ${STORE_CONFIG}: run lk config migrate where a lanekit.json still holds the settings`);
    return project;
  }
  return Object.assign(project, parseStoreConfig(storeDir, project), { source: "store", configFile: file, agentsDir: path.join(storeDir, AGENTS_DIR) });
}

// Without a configured base branch, the default branch of the remote (origin/HEAD), read
// from the first of `dirs` that is a checkout; the work branch follows it.
export function defaultBranches(project, dirs) {
  if (project.integrationBranch !== null) return;
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    const r = gitTry(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], { cwd: dir });
    if (r.code !== 0) continue;
    project.integrationBranch = r.stdout.trim().replace(/^origin\//, "");
    project.landBranch ??= project.integrationBranch;
    return;
  }
}

// Where a setting is changed, for messages.
export function howToSet(project, key, value) {
  return project.source === "store" ? `lk config set ${key} ${value}` : `set "${key}" in ${project.file}`;
}

export const branchKey = (project, role) => project.branchKeys[role] ?? `branches.${role}`;

export function machineFile() {
  return process.env.LANEKIT_MACHINE ?? path.join(os.homedir(), ".config", "lanekit", "machine.json");
}

function readMachineJson() {
  const file = machineFile();
  let json = {};
  if (fs.existsSync(file)) {
    try {
      json = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new UsageError(`${file}: ${e.message}`);
    }
    if (json === null || typeof json !== "object" || Array.isArray(json)) {
      throw new UsageError(`${file}: must be a JSON object`);
    }
  }
  return json;
}

// The lanes of a workspace whose file is a workspace lanekit.json (SPEC 6.1): each git
// checkout lanes/<name>, and each entry of its "lanes" with a path, by name; kind, own and
// worker from that entry. An entry with "ignored": true is no lane.
export function workspaceLanes(project) {
  if (project.fileKind !== "workspace") return [];
  const local = project.localLanes;
  const folder = path.join(project.workspace, "lanes");
  const names = new Set(Object.keys(local).filter((name) => local[name].path !== null));
  if (fs.existsSync(folder)) {
    for (const name of fs.readdirSync(folder)) if (/^[a-z0-9]+$/.test(name) && fs.existsSync(path.join(folder, name, ".git"))) names.add(name);
  }
  return [...names]
    .sort()
    .filter((name) => !local[name]?.ignored)
    .map((name) => {
      const e = local[name] ?? { kind: "dev", own: false, worker: false, path: null };
      const dir = e.path === null ? path.join(folder, name) : path.resolve(project.workspace, expandHome(e.path));
      return { project: project.project, name, path: dir, kind: e.kind, ...(e.own ? { own: true } : {}), ...(e.worker ? { worker: true } : {}), registered: "workspace" };
    });
}

// Adds to machine.lanes the workspace lanes of `project` that the machine file does not name.
export function addWorkspaceLanes(machine, project) {
  const named = new Set(machine.lanes.filter((l) => l.project === project.project).map((l) => l.name));
  machine.lanes.push(...workspaceLanes(project).filter((l) => !named.has(l.name)));
  return machine;
}

// The entry of a lane in the workspace lanekit.json: what differs from a dev lane at
// lanes/<name>, with a path relative to the workspace when it is inside it.
export function laneEntry(project, { name, path: dir, kind = "dev", own = false, worker = false }) {
  const e = {};
  if (!samePath(dir, path.join(project.workspace, "lanes", name))) {
    const rel = path.relative(real(project.workspace), real(dir));
    e.path = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : dir;
  }
  if (kind !== "dev") e.kind = kind;
  if (own) e.own = true;
  if (worker) e.worker = true;
  return e;
}

// Rewrites "lanes" of the workspace lanekit.json with `change(lanes)`, which edits the copy
// it is given; an empty result removes the key.
export function editWorkspaceLanes(project, change) {
  const file = workspaceFile(project.workspace);
  const json = readObject(file);
  const lanes = { ...(json.lanes ?? {}) };
  change(lanes);
  if (Object.keys(lanes).length) json.lanes = lanes;
  else delete json.lanes;
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  project.localLanes = parseLocalLanes(file, json.lanes);
}

// The machine file's lanes of a project in a workspace with a lanekit.json move into that
// file (SPEC 6.1). Returns the names moved.
export function migrateLanes(project) {
  if (project.fileKind !== "workspace") return [];
  const all = readMachineJson().lanes;
  const listed = Array.isArray(all) ? all : [];
  const mine = listed.filter((l) => l.project === project.project);
  if (mine.length === 0) return [];
  editWorkspaceLanes(project, (lanes) => {
    for (const l of mine) {
      const e = laneEntry(project, { ...l, path: expandHome(l.path) });
      if (Object.keys(e).length) lanes[l.name] = e;
      else delete lanes[l.name];
    }
  });
  saveLanes(listed.filter((l) => l.project !== project.project));
  return mine.map((l) => l.name);
}

// The lanes of each project the machine file registers come from its workspace too.
function withWorkspaces(machine) {
  for (const entry of machine.projects) {
    try {
      const dir = expandHome(entry.path);
      const project = loadProject(dir, dir);
      if (project.project === entry.name) addWorkspaceLanes(machine, project);
    } catch {
      // a project that cannot be read has only the lanes of the machine file
    }
  }
  return machine;
}

// The workspaces of this host (SPEC 10.1) are lk's state under the lanekit home. The
// "projects" of the machine file are copied into it, the file winning while it lists one.
function hostProjects(json) {
  const listed = Array.isArray(json.projects) ? json.projects : [];
  parseProjects(machineFile(), json.projects);
  const home = lanekitHome();
  const recorded = readWorkspaces(home);
  const merged = recorded.filter((p) => p && typeof p === "object");
  let changed = merged.length !== recorded.length;
  for (const entry of listed) {
    const i = merged.findIndex((p) => p.name === entry.name);
    if (i === -1) merged.push(entry);
    else if (JSON.stringify(merged[i]) !== JSON.stringify(entry)) merged[i] = entry;
    else continue;
    changed = true;
  }
  if (changed) writeWorkspaces(home, merged);
  return parseProjects(stateFile(home), merged);
}

export function loadMachine() {
  const json = readMachineJson();
  const max = json.maxActiveLanes;
  if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
    throw new UsageError(`${machineFile()}: "maxActiveLanes" must be a positive integer`);
  }
  return withWorkspaces({
    machine: nonEmptyString(json.machine) ? json.machine : os.hostname(),
    actor: nonEmptyString(json.actor) ? json.actor : os.hostname(),
    user: nonEmptyString(json.user) ? json.user : "user",
    maxActiveLanes: max ?? null,
    runner: parseRunner(machineFile(), json.runner),
    lanes: Array.isArray(json.lanes) ? [...json.lanes] : [],
    projects: hostProjects(json),
    portfolio: parsePortfolioRef(machineFile(), json.portfolio),
    fileLanes: Array.isArray(json.lanes) ? json.lanes : [],
  });
}

function parsePortfolioRef(file, v) {
  if (v === undefined) return null;
  const p = plainObject(file, "portfolio", v);
  onlyKeys(file, "portfolio", p, ["remote", "branch", "root"]);
  if (!nonEmptyString(p.remote)) throw new UsageError(`${file}: "portfolio.remote" must be a non-empty string`);
  return { remote: p.remote, branch: optionalString(file, "portfolio.branch", p.branch, "main"), root: optionalString(file, "portfolio.root", p.root, "~/lanekit") };
}

export function saveLanes(lanes) {
  const json = readMachineJson();
  json.lanes = lanes;
  const file = machineFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

// Records the workspace of a project on this host, replacing the entry of that name.
export function saveProject(entry) {
  const home = lanekitHome();
  writeWorkspaces(home, [...readWorkspaces(home).filter((p) => p?.name !== entry.name), entry]);
}

// Forgets a project on this host: its workspace entry, and its entry in the machine file.
export function forgetProject(name) {
  const home = lanekitHome();
  writeWorkspaces(home, readWorkspaces(home).filter((p) => p?.name !== name));
  const json = readMachineJson();
  if (!Array.isArray(json.projects) || !json.projects.some((p) => p.name === name)) return;
  json.projects = json.projects.filter((p) => p.name !== name);
  fs.writeFileSync(machineFile(), `${JSON.stringify(json, null, 2)}\n`);
}

// A workspace lk runs in is recorded as one of this host's, unless the host knows the
// project already. Returns the entry recorded, or null.
export function recordWorkspace(machine, project) {
  if (!["workspace", "old"].includes(project.fileKind)) return null;
  if (machine.projects.some((p) => p.name === project.project)) return null;
  const entry = { name: project.project, path: project.root };
  saveProject(entry);
  machine.projects.push({ ...entry, priority: DEFAULT_PRIORITY, group: null });
  return entry;
}

export function real(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function samePath(a, b) {
  return real(a) === real(b);
}

export function currentLane(project, machine, cwd) {
  const here = real(cwd);
  for (const lane of machine.lanes) {
    if (lane.project !== project.project) continue;
    const dir = expandHome(lane.path);
    const rel = path.relative(real(dir), here);
    if (!(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) return { ...lane, path: dir };
  }
  return null;
}

export function laneActor(machine, lane) {
  return `${machine.machine}:${lane.name}`;
}

export function lanekitHome() {
  return process.env.LANEKIT_HOME ?? path.join(os.homedir(), ".local", "share", "lanekit");
}
