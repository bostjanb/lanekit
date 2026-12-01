import fs from "node:fs";
import path from "node:path";
import { defaultBranches, DEFAULT_PRIORITY, expandHome, loadMachine, loadProject, machineFile, oldWorkspaceFile, parseStoreConfig, saveProject, STORE_CONFIG, useStoreConfig, workspaceFile } from "../config.mjs";
import { detectBranch, detectMachine, detectPrefix, detectRepo, nameOfRemote, shortHost } from "../detect.mjs";
import { Refused, UsageError } from "../errors.mjs";
import { git, gitTry } from "../git.mjs";
import { hasProfileName, parseProfile, profilePath, useProfile } from "../profile.mjs";
import { createStore } from "../store.mjs";
import { run as laneCreate } from "./lane-create.mjs";
import { run as storeInit } from "./store-init.mjs";

const USAGE = "lk init [--yes] [--machine] [--repo <remote>] [--workspace <dir>] [--project <name>] [--prefix <PFX>] [--store branch|<remote or path>] [--base <branch>] [--priority <n>] [--group <label>]";

export const meta = {
  usage: USAGE,
  summary: "Set a project up: detect its settings and ask for each, make the workspace, the store and its settings, register this machine and create the first lane; --machine joins a store that exists",
  mode: "none",
  noProject: true,
  options: {
    yes: { type: "boolean", short: "y" },
    machine: { type: "boolean" },
    repo: { type: "string" },
    workspace: { type: "string" },
    prefix: { type: "string" },
    store: { type: "string" },
    base: { type: "string" },
    priority: { type: "string" },
    group: { type: "string" },
  },
};

export const STORE_BRANCH = "lanekit/store";
const REMOTE = /^[a-z][a-z0-9+.-]*:\/\/|^[^/@\s]+@[^/\s:]+:/i;
const NONE = "none";

const localOrUrl = (spec, from = process.cwd()) => (REMOTE.test(spec) ? spec : path.resolve(from, expandHome(spec)));

// Asks on the terminal; from a pipe the answers are its lines, in order, and a missing or
// empty one takes the default.
function asker(yes) {
  if (yes) return { ask: (_label, fallback) => fallback, close: () => {} };
  if (!process.stdin.isTTY) {
    const lines = fs.readFileSync(0, "utf8").split("\n");
    return { ask: (_label, fallback) => lines.shift()?.trim() || fallback, close: () => {} };
  }
  let rl = null;
  return {
    async ask(label, fallback) {
      rl ??= (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stderr });
      return (await rl.question(`${label} [${fallback}]: `)).trim() || fallback;
    },
    close: () => rl?.close(),
  };
}

function findRepo(cwd, values) {
  const top = gitTry(["rev-parse", "--show-toplevel"], { cwd });
  const inRepo = top.code === 0 ? top.stdout.trim() : null;
  if (values.repo) return { inRepo: null, remote: localOrUrl(values.repo) };
  if (!inRepo) throw new UsageError("lk init runs in a checkout of the project, or with --repo <remote> in the folder that becomes the workspace");
  const origin = gitTry(["remote", "get-url", "origin"], { cwd: inRepo });
  if (origin.code !== 0) throw new Refused(`${inRepo} has no remote named origin, and lanes are clones of it: add one (git remote add origin <url>, git push -u origin HEAD) and run lk init again`);
  return { inRepo, remote: localOrUrl(origin.stdout.trim(), inRepo) };
}

function storeOf(spec, remote) {
  if (spec === "branch") return { remote, branch: STORE_BRANCH };
  const where = localOrUrl(spec);
  if (!REMOTE.test(where) && !fs.existsSync(where)) {
    fs.mkdirSync(where, { recursive: true });
    git(["init", "--bare", "--quiet", "-b", "main", where]);
  }
  return { remote: where, branch: "main" };
}

const listOf = (answer) => (answer === NONE ? [] : [answer]);

export async function run(ctx) {
  const { values } = ctx;
  if (ctx.positionals.length) throw new UsageError(`usage: ${USAGE}`);
  const priority = values.priority === undefined ? undefined : Number(values.priority);
  if (priority !== undefined && !Number.isInteger(priority)) throw new UsageError("--priority must be an integer");
  const cwd = process.cwd();
  const { inRepo, remote } = findRepo(cwd, values);
  const q = asker(values.yes === true);
  const given = async (flag, label, fallback) => values[flag] ?? (await q.ask(label, fallback));
  try {
    const inPlace = inRepo !== null && path.basename(inRepo) === "code";
    const workspace = path.resolve(expandHome(await given("workspace", "workspace folder", inRepo === null ? cwd : inPlace ? path.dirname(inRepo) : `${inRepo}-workspace`)));
    const wsFile = workspaceFile(workspace);
    for (const f of [wsFile, oldWorkspaceFile(workspace)]) if (fs.existsSync(f)) throw new Refused(`${f} already exists: this workspace is set up`);
    const code = path.join(workspace, "code");
    const name = await given("project", "project name", nameOfRemote(inRepo && !inPlace ? inRepo : remote));
    const known = ctx.machine.projects.find((p) => p.name === name);
    if (known) throw new Refused(`project ${name} is already a workspace of this machine, at ${known.path}`);
    const storeSpec = await given("store", "store (branch: a branch of the project's remote, or a remote or path of its own)", "branch");
    const file = machineFile();
    const local = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    const machineName = local.machine ?? (await q.ask("name of this machine", shortHost()));
    if (!hasProfileName(machineName)) throw new UsageError(`${machineName} is not a machine name: use letters, digits, ".", "_" and "-"`);

    fs.mkdirSync(workspace, { recursive: true });
    if (!fs.existsSync(code)) git(["clone", "--quiet", remote, code]);
    else if (gitTry(["rev-parse", "--git-dir"], { cwd: code }).code !== 0) throw new Refused(`${code} exists and is not a checkout`);
    const found = detectRepo(code);
    const host = detectMachine();

    const store = storeOf(storeSpec, remote);
    fs.writeFileSync(wsFile, `${JSON.stringify({ project: name, store }, null, 2)}\n`);
    let project;
    let st;
    try {
      project = loadProject(workspace, workspace);
      st = createStore(project, ctx.home);
      st.ensure();
      const exists = fs.existsSync(path.join(st.dir, "items"));
      if (values.machine && !fs.existsSync(path.join(st.dir, STORE_CONFIG))) throw new Refused(`the store at ${store.remote} (${store.branch}) holds no ${STORE_CONFIG}: run lk init without --machine to make it`);
      if (!values.machine && exists) throw new Refused(`the store at ${store.remote} (${store.branch}) already exists: lk init --machine adds this machine to it`);
      const writes = {};
      if (!values.machine) {
        const prefix = await given("prefix", "prefix of the item ids", detectPrefix(name));
        const base = await given("base", "base branch", detectBranch(code) ?? "main");
        const gate = listOf(await q.ask(`gate command (${NONE} for no gate)`, found.gate[0] ?? NONE));
        const precheck = listOf(await q.ask(`precheck command (${NONE} for no precheck)`, found.precheck[0] ?? NONE));
        const laneSetup = listOf(await q.ask(`lane setup command (${NONE} for none)`, found.setup[0] ?? NONE));
        const config = {
          project: name,
          idPrefix: prefix,
          branches: { base },
          ...(gate.length ? { gate } : {}),
          ...(precheck.length ? { precheck } : {}),
          ...(laneSetup.length ? { lane: { setup: laneSetup } } : {}),
        };
        writes[STORE_CONFIG] = `${JSON.stringify(config, null, 2)}\n`;
        const settings = parseStoreConfig(st.dir, project, writes[STORE_CONFIG]);
        storeInit({ project: { ...project, ...settings }, store: st });
      }
      const profile = profilePath(machineName);
      if (!fs.existsSync(path.join(st.dir, profile))) {
        const lanes = Number(await q.ask(`tasks at once on this machine (${host.cores} cores, ${host.memGb} GB)`, String(host.lanes)));
        parseProfile(profile, { lanes }, {});
        writes[profile] = `${JSON.stringify({ lanes }, null, 2)}\n`;
      }
      if (Object.keys(writes).length) st.write(() => ({ writes, message: `config: init ${values.machine ? machineName : name} (${machineName})`, result: null }), { init: true });
      useStoreConfig(project, st.dir);
    } catch (e) {
      fs.rmSync(wsFile, { force: true });
      throw e;
    }

    if (local.machine === undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ machine: machineName, ...local }, null, 2)}\n`);
    }
    saveProject({ name, path: code, ...(priority !== undefined ? { priority } : {}), ...(values.group ? { group: values.group } : {}) });
    const machine = loadMachine();
    useProfile(machine, project, st.dir);
    defaultBranches(project, [code]);
    const laneName = machine.lanes.some((l) => l.project === name && l.name === "a") ? null : "a";
    const lane = laneName ? laneCreate({ project, machine, values: {}, positionals: [laneName] }).json : null;
    const lines = [
      `${values.machine ? "joined" : "initialised"} ${name}: workspace ${workspace}, store at ${store.remote} (${store.branch}), machine ${machine.machine}`,
      ...(lane ? [`lane ${lane.name} at ${lane.path}: cd there, then lk new task --title "<what>" and lk start`] : []),
    ];
    return { text: lines.join("\n"), json: { project: name, workspace, path: code, store: store.remote, storeBranch: store.branch, machine: machine.machine, lane: lane?.path ?? null, priority: priority ?? DEFAULT_PRIORITY } };
  } finally {
    q.close();
  }
}
