import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitTry } from "./git.mjs";

const LOCKS = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"]];
const NO_TEST = /no test specified/;

// What a checkout says about how it is built: the package manager, and the commands for
// the lane setup, the gate (the test script) and the precheck (the lint script).
export function detectRepo(dir) {
  const file = path.join(dir, "package.json");
  if (!fs.existsSync(file)) return { packageManager: null, setup: [], gate: [], precheck: [] };
  let scripts = {};
  try {
    scripts = JSON.parse(fs.readFileSync(file, "utf8")).scripts ?? {};
  } catch {}
  const pm = LOCKS.find(([lock]) => fs.existsSync(path.join(dir, lock)))?.[1] ?? "npm";
  const has = (name) => typeof scripts[name] === "string" && scripts[name].trim() !== "";
  return {
    packageManager: pm,
    setup: [`${pm} install`],
    gate: has("test") && !NO_TEST.test(scripts.test) ? [`${pm} test`] : [],
    precheck: has("lint") ? [`${pm} run lint`] : [],
  };
}

// The default branch of the remote as the checkout knows it, else the branch checked out.
export function detectBranch(dir) {
  for (const args of [["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], ["symbolic-ref", "--short", "-q", "HEAD"]]) {
    const r = gitTry(args, { cwd: dir });
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim().replace(/^origin\//, "");
  }
  return null;
}

// How many tasks the machine works at once: one per 4 cores and per 8 GB, at least one.
export function detectMachine({ cores = os.availableParallelism(), memGb = os.totalmem() / 1024 ** 3 } = {}) {
  return { cores, memGb: Math.round(memGb), lanes: Math.max(1, Math.min(8, Math.floor(cores / 4), Math.floor(memGb / 8))) };
}

export const shortHost = () => os.hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9-]/g, "-") || "machine";

// demo -> DEMO, my-web-app -> MWA, 2fast -> FAST
export function detectPrefix(name) {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const raw = words.length > 1 ? words.map((w) => w[0]).join("") : (words[0] ?? "");
  return raw.replace(/^[^A-Za-z]+/, "").slice(0, 4).toUpperCase() || "TASK";
}

export const nameOfRemote = (remote) => path.basename(remote.replace(/[/\\]+$/, "")).replace(/\.git$/, "");
