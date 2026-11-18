import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PRIORITY, expandHome, loadMachine, loadProject, saveProject } from "../config.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { git } from "../git.mjs";
import { createStore } from "../store.mjs";
import { run as storeInit } from "./store-init.mjs";

export const meta = {
  usage: "lk init --project <name> --prefix <PFX> --store <git remote or local path> [--integration <branch>] [--priority <n>] [--group <label>]",
  summary: "Write lanekit.json in this repo, initialise its store and register it in machine.json",
  mode: "none",
  noProject: true,
  options: { prefix: { type: "string" }, store: { type: "string" }, integration: { type: "string" }, priority: { type: "string" }, group: { type: "string" } },
};

const REMOTE = /^[a-z][a-z0-9+.-]*:\/\/|^[^/@\s]+@[^/\s:]+:/i;

function resolveStore(spec) {
  if (REMOTE.test(spec)) return spec;
  const dir = path.resolve(expandHome(spec));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "--bare", "--quiet", "-b", "main", dir]);
  }
  return dir;
}

export async function run(ctx) {
  const { values } = ctx;
  const name = values.project;
  if (!name || !values.prefix || !values.store) throw new UsageError("usage: lk init --project <name> --prefix <PFX> --store <remote or path>");
  if (ctx.positionals.length) throw new UsageError("lk init takes no arguments");
  const priority = values.priority === undefined ? undefined : Number(values.priority);
  if (priority !== undefined && !Number.isInteger(priority)) throw new UsageError("--priority must be an integer");
  const root = process.cwd();
  const file = path.join(root, "lanekit.json");
  if (fs.existsSync(file)) throw new Refused(`${file} already exists; refusing to overwrite`);
  if (ctx.machine.projects.some((p) => p.name === name)) throw new Refused(`project ${name} is already registered in machine.json`);
  const remote = resolveStore(values.store);
  const config = { project: name, idPrefix: values.prefix, store: { remote, branch: "main" }, ...(values.integration ? { integrationBranch: values.integration } : {}) };
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  try {
    const project = loadProject(root, root);
    storeInit({ project, store: createStore(project, ctx.home) });
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  const entry = { name, path: root, ...(priority !== undefined ? { priority } : {}), ...(values.group ? { group: values.group } : {}) };
  saveProject(entry);
  loadMachine();
  return { text: `initialised ${name}: wrote ${file}, store at ${remote}, registered in machine.json`, json: { project: name, path: root, store: remote, priority: priority ?? DEFAULT_PRIORITY } };
}
