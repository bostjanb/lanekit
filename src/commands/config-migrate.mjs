import fs from "node:fs";
import path from "node:path";
import { AGENTS_DIR, isWorkspaceJson, oldWorkspaceFile, parseStoreConfig, readObject, samePath, STORE_CONFIG, workspaceFile } from "../config.mjs";
import { UsageError } from "../errors.mjs";

const USAGE = "lk config migrate [--workspace <dir>]";

export const meta = {
  usage: USAGE,
  summary: "Move the settings of lanekit.json into the store; write the workspace lanekit.json that finds the store",
  mode: "write",
  options: { workspace: { type: "string" } },
};

const AGENT_FILES = [["agent", "rules"], ["run", "implementPrompt"], ["run", "reviewPrompt"]];

// The store's config/project.json for the settings of a lanekit.json, and the files the
// settings name, moved to config/agents/ under their base names.
function storeFiles(project, from) {
  const { store: _store, ...json } = structuredClone(project.raw);
  const writes = {};
  const taken = new Map();
  for (const [block, key] of AGENT_FILES) {
    const rel = json[block]?.[key];
    if (rel === undefined) continue;
    const source = path.resolve(block === "agent" ? project.root : from, rel);
    const name = path.basename(rel);
    if (taken.has(name) && taken.get(name) !== source) throw new UsageError(`${block}.${key}: two files are named ${name}; rename one before the migration`);
    taken.set(name, source);
    try {
      writes[`${AGENTS_DIR}/${name}`] = fs.readFileSync(source, "utf8");
    } catch (e) {
      throw new UsageError(`${block}.${key}: cannot read ${rel}: ${e.message}`);
    }
    json[block][key] = name;
  }
  writes[STORE_CONFIG] = `${JSON.stringify(json, null, 2)}\n`;
  return writes;
}

// What a workspace lanekit.json at `file` already says besides the project and the store.
function keptKeys(file) {
  if (!fs.existsSync(file)) return {};
  const json = readObject(file);
  if (!isWorkspaceJson(json)) return {};
  const { project: _p, store: _s, ...rest } = json;
  return rest;
}

// Removes the old workspace file and its folder when nothing else is in it.
export function removeOld(file) {
  fs.rmSync(file);
  const dir = path.dirname(file);
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

export function run(ctx) {
  const { project, store, values, positionals } = ctx;
  if (positionals.length) throw new UsageError(`usage: ${USAGE}`);
  const lines = [];
  let moved = [];
  if (project.source === "file") {
    const writes = storeFiles(project, ctx.lane?.path ?? project.root);
    parseStoreConfig(store.dir, project, writes[STORE_CONFIG]);
    store.write(() => ({ writes, message: `config: migrate ${path.basename(project.file)} (${ctx.actor})`, result: null }));
    moved = Object.keys(writes).sort();
    lines.push(`the store holds the settings now: ${moved.join(", ")}`);
  } else {
    lines.push(`the store already holds the settings (${STORE_CONFIG})`);
  }
  const old = project.fileKind === "settings" ? project.file : null;
  const dir = values.workspace ? path.resolve(values.workspace) : project.workspace;
  let wrote = null;
  let removed = null;
  if (dir) {
    wrote = workspaceFile(dir);
    const kept = keptKeys(wrote);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(wrote, `${JSON.stringify({ project: project.project, store: project.store, ...kept }, null, 2)}\n`);
    lines.push(`wrote ${wrote}: lk finds the store from any folder below ${dir}`);
    const legacy = oldWorkspaceFile(dir);
    if (fs.existsSync(legacy)) {
      removeOld(legacy);
      removed = legacy;
      lines.push(`removed ${legacy}`);
    }
  }
  if (old && !(dir && samePath(old, wrote))) {
    lines.push(`${old} is no longer read: remove it from the repository in a commit${dir ? "" : ", and name a workspace folder for the lanes with --workspace <dir>"}`);
  }
  return { text: lines.join("\n"), json: { moved, workspace: wrote, removed } };
}
