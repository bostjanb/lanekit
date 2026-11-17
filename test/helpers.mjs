import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Test";
process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
process.env.GIT_COMMITTER_NAME = "Test";
process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lk.mjs");

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function setup({ gaps = false, init = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lk-test-"));
  const remote = path.join(root, "remote.git");
  git(root, "init", "--bare", "-q", "-b", "main", remote);
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj);
  const config = {
    project: "demo",
    idPrefix: "DEMO",
    store: { remote, branch: "main" },
    ...(gaps ? { gaps: { dir: "docs/gaps", prefix: "GAP" } } : {}),
  };
  fs.writeFileSync(path.join(proj, "lanekit.json"), JSON.stringify(config));
  const machine = path.join(root, "machine.json");
  fs.writeFileSync(machine, JSON.stringify({ actor: "tester" }));
  const env = { root, remote, proj, machine, config };
  if (init) lk(env, ["store", "init"]);
  return env;
}

export function homeEnv(env, name) {
  return { ...process.env, LANEKIT_HOME: path.join(env.root, `home-${name}`), LANEKIT_MACHINE: env.machine };
}

export function lk(env, args, name = "a") {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: env.proj,
    env: homeEnv(env, name),
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export function lkOk(env, args, name = "a") {
  const r = lk(env, args, name);
  if (r.status !== 0) throw new Error(`lk ${args.join(" ")} exited ${r.status}: ${r.stderr}${r.stdout}`);
  return r.stdout.trim();
}

export function storeDir(env, name = "a") {
  return path.join(env.root, `home-${name}`, "stores", "demo");
}

export function remoteLog(env) {
  return git(env.remote, "log", "--format=%s", "main").trim().split("\n");
}
