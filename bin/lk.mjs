#!/usr/bin/env node
import { parseArgs } from "node:util";
import { lanekitHome, loadMachine, loadProject } from "../src/config.mjs";
import { UsageError } from "../src/errors.mjs";
import { createStore } from "../src/store.mjs";

const COMMANDS = [
  "store-init",
  "sync",
  "status",
  "next",
  "inbox",
  "graph",
  "show",
  "new",
  "id",
  "claim",
  "release",
  "done",
  "block",
  "ask",
  "answer",
  "set",
  "check",
];

function resolveCommand(argv) {
  const [first, second] = argv;
  if (first === "store") return [`store-${second}`, argv.slice(2)];
  return [first, argv.slice(1)];
}

async function main(argv) {
  const [name, rest] = resolveCommand(argv);
  if (!COMMANDS.includes(name)) {
    const names = COMMANDS.join(", ").replace("store-init", "store init");
    throw new UsageError(`usage: lk <command> [options]\ncommands: ${names}`);
  }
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
  const project = loadProject(values.project, process.cwd());
  const machine = loadMachine();
  const store = createStore(project, lanekitHome());
  const ctx = { project, store, actor: machine.actor, values, positionals };
  const { mode } = mod.meta;
  if (mode === "write" && values.offline) throw new UsageError("--offline is for read commands only");
  if (mode !== "none") {
    if (values.offline) store.requireCheckout();
    else store.sync();
  }
  if (mode === "read") ctx.state = store.load({ strict: !mod.meta.lenient });
  const result = await mod.run(ctx);
  console.log(values.json ? JSON.stringify(result.json, null, 2) : result.text);
  return result.exit ?? 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`lk: ${e.message}`);
  process.exitCode = e.code === 2 ? 2 : 1;
}
