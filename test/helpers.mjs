import "./tmp.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lk-test-")));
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
  // Reads do not skip the fetch unless a test asks for it (LANEKIT_FRESH_SEC). No test worker
  // starts caffeinate on the machine that runs the suite unless a test asks for a platform.
  return { ...process.env, LANEKIT_HOME: path.join(env.root, `home-${name}`), LANEKIT_MACHINE: env.machine, LANEKIT_FRESH_SEC: "0", LANEKIT_KEEPAWAKE_PLATFORM: "none" };
}

export function lk(env, args, name = "a") {
  return lkIn(env, env.proj, args, name);
}

export function lkIn(env, cwd, args, name = "a", extraEnv = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...homeEnv(env, name), ...extraEnv },
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export function lkOk(env, args, name = "a") {
  return lkOkIn(env, env.proj, args, name);
}

export function lkOkIn(env, cwd, args, name = "a") {
  const r = lkIn(env, cwd, args, name);
  if (r.status !== 0) throw new Error(`lk ${args.join(" ")} exited ${r.status}: ${r.stderr}${r.stdout}`);
  return r.stdout.trim();
}

export function writeMachine(env, extra = {}) {
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "m", actor: "tester", ...extra }));
}

export function projectRepo(env, extra = {}) {
  const origin = path.join(env.root, "project.git");
  git(env.root, "init", "--bare", "-q", "-b", "main", origin);
  const config = { ...env.config, integrationBranch: "main", ...extra };
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify(config));
  git(env.proj, "init", "-q", "-b", "main");
  git(env.proj, "add", "-A");
  git(env.proj, "commit", "-q", "-m", "init");
  git(env.proj, "remote", "add", "origin", origin);
  git(env.proj, "push", "-q", "origin", "main");
  writeMachine(env);
  return origin;
}

export function makeLane(env, name, args = [], laneName = "a") {
  lkOk(env, ["lane", "create", name, ...args], laneName);
  return fs.realpathSync(`${env.proj}-lane-${name}`);
}

export function commitIn(dir, file, text = "x\n") {
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `add ${file}`);
}

export function storeDir(env, name = "a") {
  return path.join(env.root, `home-${name}`, "stores", "demo");
}

export function remoteLog(env) {
  return git(env.remote, "log", "--format=%s", "main").trim().split("\n");
}

export function lkSpawn(env, cwd, args, name = "a") {
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env: homeEnv(env, name), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise((resolve) => {
    const finish = (status, signal) => resolve({ status, signal, stdout, stderr });
    child.on("close", finish);
    child.on("exit", (status, signal) => setTimeout(() => finish(status, signal), 1000));
  });
  return { child, done, stderr: () => stderr };
}

export async function waitFor(check, what, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export function atFixedTime(fn) {
  const keep = [process.env.GIT_AUTHOR_DATE, process.env.GIT_COMMITTER_DATE];
  process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
  try {
    return fn();
  } finally {
    for (const [i, name] of ["GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE"].entries()) {
      if (keep[i] === undefined) delete process.env[name];
      else process.env[name] = keep[i];
    }
  }
}
