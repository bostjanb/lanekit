import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UsageError } from "./errors.mjs";

const KNOWN = ["project", "idPrefix", "store", "gaps", "integrationBranch", "lane", "gate", "services", "stamps"];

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

function stringList(file, name, v) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => !nonEmptyString(x))) {
    throw new UsageError(`${file}: "${name}" must be a list of non-empty strings`);
  }
  return v;
}

function plainObject(file, name, v) {
  if (v === undefined) return {};
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new UsageError(`${file}: "${name}" must be an object`);
  return v;
}

export function expandHome(p) {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

export function loadProject(projectDir, cwd) {
  const start = path.resolve(projectDir ?? cwd);
  const file = findUp(start, "lanekit.json");
  if (!file) throw new UsageError(`no lanekit.json found from ${start}`);
  let json;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(`${file}: ${e.message}`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new UsageError(`${file}: must be a JSON object`);
  }
  for (const key of Object.keys(json)) {
    if (!KNOWN.includes(key)) throw new UsageError(`${file}: unknown top-level key "${key}"`);
  }
  if (!nonEmptyString(json.project)) throw new UsageError(`${file}: "project" is required`);
  if (!nonEmptyString(json.idPrefix) || !/^[A-Z][A-Z0-9]*$/.test(json.idPrefix)) {
    throw new UsageError(`${file}: "idPrefix" is required and must be uppercase letters and digits`);
  }
  if (!json.store || !nonEmptyString(json.store.remote)) {
    throw new UsageError(`${file}: "store.remote" is required`);
  }
  if (json.store.branch !== undefined && !nonEmptyString(json.store.branch)) {
    throw new UsageError(`${file}: "store.branch" must be a non-empty string`);
  }
  let gaps = null;
  if (json.gaps !== undefined) {
    if (!json.gaps || !nonEmptyString(json.gaps.dir) || !nonEmptyString(json.gaps.prefix)) {
      throw new UsageError(`${file}: "gaps" needs "dir" and "prefix"`);
    }
    gaps = { dir: json.gaps.dir, prefix: json.gaps.prefix };
  }
  if (json.integrationBranch !== undefined && !nonEmptyString(json.integrationBranch)) {
    throw new UsageError(`${file}: "integrationBranch" must be a non-empty string`);
  }
  const lane = plainObject(file, "lane", json.lane);
  const services = plainObject(file, "services", json.services);
  return {
    project: json.project,
    integrationBranch: json.integrationBranch ?? null,
    lane: { setup: stringList(file, "lane.setup", lane.setup), copy: stringList(file, "lane.copy", lane.copy) },
    gate: stringList(file, "gate", json.gate),
    services: { up: stringList(file, "services.up", services.up), down: stringList(file, "services.down", services.down) },
    idPrefix: json.idPrefix,
    store: { remote: json.store.remote, branch: json.store.branch ?? "main" },
    gaps,
    root: path.dirname(file),
  };
}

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

export function loadMachine() {
  const json = readMachineJson();
  const max = json.maxActiveLanes;
  if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
    throw new UsageError(`${machineFile()}: "maxActiveLanes" must be a positive integer`);
  }
  return {
    machine: nonEmptyString(json.machine) ? json.machine : os.hostname(),
    actor: nonEmptyString(json.actor) ? json.actor : os.hostname(),
    user: nonEmptyString(json.user) ? json.user : "user",
    maxActiveLanes: max ?? null,
    lanes: Array.isArray(json.lanes) ? json.lanes : [],
    projects: Array.isArray(json.projects) ? json.projects : [],
  };
}

export function saveLanes(lanes) {
  const json = readMachineJson();
  json.lanes = lanes;
  const file = machineFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}

function real(p) {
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
