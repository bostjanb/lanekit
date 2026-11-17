import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UsageError } from "./errors.mjs";

const IGNORED = ["integrationBranch", "gate", "services", "stamps"];
const KNOWN = ["project", "idPrefix", "store", "gaps", ...IGNORED];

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
  return {
    project: json.project,
    idPrefix: json.idPrefix,
    store: { remote: json.store.remote, branch: json.store.branch ?? "main" },
    gaps,
    root: path.dirname(file),
  };
}

export function loadMachine() {
  const file =
    process.env.LANEKIT_MACHINE ?? path.join(os.homedir(), ".config", "lanekit", "machine.json");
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
  return { actor: nonEmptyString(json.actor) ? json.actor : os.hostname() };
}

export function lanekitHome() {
  return process.env.LANEKIT_HOME ?? path.join(os.homedir(), ".local", "share", "lanekit");
}
