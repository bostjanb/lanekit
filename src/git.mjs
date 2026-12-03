import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class GitError extends Error {
  constructor(args, result) {
    super(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    this.result = result;
  }
}

export class GitTimeout extends Error {}

const NETWORK = new Set(["fetch", "push", "pull", "ls-remote", "clone"]);
const KEEPALIVES = { ServerAliveInterval: 15, ServerAliveCountMax: 4, ConnectTimeout: 20 };

// The time limit of a network git command, in milliseconds; 0 means none.
export const networkTimeoutMs = () => Number(process.env.LANEKIT_GIT_TIMEOUT_SEC ?? 120) * 1000;

function run(args, cwd, env, timeout) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
    timeout,
  });
}

function quiet(args, cwd) {
  try {
    return run(args, cwd, {}, 10_000).trim();
  } catch {
    return "";
  }
}

// The keepalive options the user's ssh setup does not already choose. Options on the ssh
// command line win over ~/.ssh/config, so an option the config names is left out.
const ownSsh = new Map();

function sshEnv(cwd) {
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return {};
  const key = cwd ?? "";
  if (!ownSsh.has(key)) ownSsh.set(key, quiet(["config", "--get", "core.sshCommand"], cwd) !== "");
  if (ownSsh.get(key)) return {};
  let config = "";
  try {
    config = fs.readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf8");
  } catch {
    // no ssh config
  }
  const opts = Object.entries(KEEPALIVES)
    .filter(([k]) => !new RegExp(`^\\s*${k}\\b`, "im").test(config))
    .map(([k, v]) => `-o ${k}=${v}`);
  return opts.length ? { GIT_SSH_COMMAND: `ssh ${opts.join(" ")}` } : {};
}

// The remote a network command talks to, as a URL when the checkout can name it.
function remoteOf(args, cwd) {
  const name = args.slice(1).find((a, i, rest) => !a.startsWith("-") && !/^(-b|--branch|-o|--origin|--depth)$/.test(rest[i - 1]));
  if (!name) return "the default remote";
  const url = args[0] === "clone" ? "" : quiet(["remote", "get-url", ...(args[0] === "push" ? ["--push"] : []), name], cwd);
  return url ? `${name} (${url})` : name;
}

export function gitTry(args, { cwd } = {}) {
  const network = NETWORK.has(args[0]);
  const limit = network ? networkTimeoutMs() : 0;
  try {
    const stdout = run(args, cwd, network ? sshEnv(cwd) : {}, limit || undefined);
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    if (limit && e.code === "ETIMEDOUT") {
      const stderr = `git ${args[0]} gave up after ${limit / 1000} s without an answer from ${remoteOf(args, cwd)}`;
      return { code: 124, stdout: String(e.stdout ?? ""), stderr, timedOut: true };
    }
    if (e.status === undefined || e.status === null) throw e;
    return { code: e.status, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

export function git(args, opts) {
  const r = gitTry(args, opts);
  if (r.timedOut) throw new GitTimeout(r.stderr);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout;
}
