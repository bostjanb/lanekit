#!/usr/bin/env node
import { parseArgs } from "node:util";
import { addWorkspaceLanes, recordWorkspace, currentLane, defaultBranches, expandHome, laneActor, lanekitHome, loadMachine, loadProject, useStoreConfig } from "../src/config.mjs";
import { UsageError } from "../src/errors.mjs";
import { helpText, isCommand, usageText } from "../src/help.mjs";
import { useProfile } from "../src/profile.mjs";
import { createStore } from "../src/store.mjs";
import { requireMinVersion, version } from "../src/version.mjs";

const PLAN_STATE_VERBS = ["pause", "resume", "drop", "reopen", "done", "rework", "new"];

function resolveCommand(argv) {
  const [first, second] = argv;
  if (first === undefined || first.startsWith("-")) return ["overview", argv];
  if (first === "plan" && PLAN_STATE_VERBS.includes(second)) return ["plan-state", argv.slice(1)];
  if (["store", "lane", "plan", "gap", "config", "workspace", "machine", "project", "migrations"].includes(first)) return [`${first}-${second}`, argv.slice(2)];
  return [first, argv.slice(1)];
}

async function main(argv) {
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    console.log(version());
    return 0;
  }
  if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
    const asked = argv[0] === "help" ? argv.slice(1) : argv.filter((a) => a !== "--help" && a !== "-h");
    const [target] = asked.length ? resolveCommand(asked) : [null];
    console.log(target !== null && isCommand(target) ? await usageText(target) : await helpText());
    return 0;
  }
  const [name, rest] = resolveCommand(argv);
  if (!isCommand(name)) throw new UsageError(`unknown command ${name}\n${await helpText()}`);
  const mod = await import(`../src/commands/${name}.mjs`);
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        project: { type: "string" },
        offline: { type: "boolean" },
        ...mod.meta.options,
      },
    });
  } catch (e) {
    throw new UsageError(e.message);
  }
  const { values, positionals } = parsed;
  const machine = loadMachine();
  const noProject = typeof mod.meta.noProject === "function" ? mod.meta.noProject(machine, values) : mod.meta.noProject;
  const project = noProject ? null : loadProject(mod.meta.options?.project ? undefined : values.project, process.cwd());
  if (project) addWorkspaceLanes(machine, project);
  if (project) recordWorkspace(machine, project);
  const lane = project ? currentLane(project, machine, process.cwd()) : null;
  if (lane) project.checkout = lane.path;
  const home = lanekitHome();
  const store = project ? createStore(project, home) : null;
  const { mode } = mod.meta;
  if (mode === "write" && values.offline) throw new UsageError("--offline is for read commands only");
  if (!project) {
    // a command that runs without a project reads what it needs itself
  } else if (mode !== "none") {
    if (values.offline) store.requireCheckout();
    else if (mode === "read") store.syncForRead();
    else store.sync();
  } else if (project.source === "workspace") store.ensure();
  if (project) useStoreConfig(project, store.dir);
  if (project) useProfile(machine, project, store.dir);
  if (mode === "write" && project) requireMinVersion(project);
  if (project) defaultBranches(project, [lane?.path, project.root, ...machine.lanes.filter((l) => l.project === project.project).map((l) => expandHome(l.path))]);
  const actor = lane ? laneActor(machine, lane) : machine.actor;
  const ctx = { project, store, home, machine, lane, actor, values, positionals };
  if (mode === "read") ctx.state = store.load({ strict: !mod.meta.lenient });
  const result = await mod.run(ctx);
  if (values.json || result.text !== null) console.log(values.json ? JSON.stringify(result.json, null, 2) : result.text);
  return result.exit ?? 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`lk: ${e.message}`);
  process.exitCode = e.code === 2 ? 2 : 1;
}
