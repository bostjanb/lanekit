import { spawn } from "node:child_process";
import { UsageError } from "../errors.mjs";
import { HEAVY_LOCK, envWith, heldNames } from "../heavy.mjs";
import { waitLock, waitingLine } from "../lock.mjs";

const USAGE = "lk exclusive [--name <lock>] [--wait <seconds>] -- <command...>";

export const meta = {
  usage: USAGE,
  summary: "Run a command while holding a machine-wide lock; wait for the other lane's turn",
  mode: "none",
  options: { name: { type: "string" }, wait: { type: "string" } },
};

function runChild(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env });
    const forward = (signal) => child.kill(signal);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    const done = (code) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      resolve(code);
    };
    child.on("error", (e) => {
      process.stderr.write(`lk: cannot run ${argv[0]}: ${e.message}\n`);
      done(127);
    });
    child.on("close", (code, signal) => done(code ?? (signal ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9 })[signal] ?? 1) : 1)));
  });
}

export async function run(ctx) {
  const argv = ctx.positionals;
  if (argv.length === 0) throw new UsageError(`usage: ${USAGE}`);
  const name = ctx.values.name ?? HEAVY_LOCK;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new UsageError("--name must be lowercase letters, digits, . _ -");
  const wait = ctx.values.wait === undefined ? null : Number(ctx.values.wait);
  if (wait !== null && !(Number.isFinite(wait) && wait >= 0)) throw new UsageError("--wait must be a number of seconds, 0 or more");
  const command = argv.join(" ");
  if (heldNames().includes(name)) return { text: null, json: null, exit: await runChild(argv, process.env) };
  const release = await waitLock(ctx.home, name, {
    info: { actor: ctx.actor, command, since: new Date().toISOString() },
    waitSec: wait,
    onWait: (holder) => process.stderr.write(`${waitingLine(holder)}\n`),
  });
  try {
    return { text: null, json: { name, command }, exit: await runChild(argv, envWith(name)) };
  } finally {
    release();
  }
}
