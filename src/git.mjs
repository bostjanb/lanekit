import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UsageError } from "./errors.mjs";
import { exec } from "./exec.mjs";

export class GitError extends Error {
  constructor(args, result) {
    super(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    this.result = result;
  }
}

export class GitTimeout extends Error {}

const NETWORK = new Set(["fetch", "push", "pull", "ls-remote", "clone"]);
// A clone carries the whole history, so it gets this many times the limit.
const CLONE_FACTOR = 10;
const KEEPALIVES = { ServerAliveInterval: 15, ServerAliveCountMax: 4, ConnectTimeout: 20 };

// The time limit of a network git command, in milliseconds; 0 means none.
export function networkTimeoutMs() {
  const text = (process.env.LANEKIT_GIT_TIMEOUT_SEC ?? "").trim();
  if (text === "") return 120_000;
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new UsageError(`LANEKIT_GIT_TIMEOUT_SEC must be a number of seconds, 0 or more, not ${JSON.stringify(text)}`);
  }
  // A positive value is at least 1 ms, so only 0 turns the limit off.
  const ms = Math.round(Number(text) * 1000);
  return ms === 0 && Number(text) > 0 ? 1 : ms;
}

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

// The remote a network command talks to: its name as given and its URL when the checkout
// can name it.
function remoteOf(args, cwd) {
  const name = args.slice(1).find((a, i, rest) => !a.startsWith("-") && !/^(-b|--branch|-o|--origin|--depth)$/.test(rest[i - 1]));
  if (!name) return { name: null, url: "" };
  const url = args[0] === "clone" ? "" : quiet(["remote", "get-url", ...(args[0] === "push" ? ["--push"] : []), name], cwd);
  return { name, url };
}

function remoteText({ name, url }) {
  if (!name) return "the default remote";
  return url ? `${bare(name)} (${bare(url)})` : bare(name);
}

// What a held remote is known by: its URL, so every checkout of the same remote shares it.
const remoteKey = (r, cwd) => r.url || (r.name && /[:/]/.test(r.name) ? r.name : `${path.resolve(cwd ?? ".")}\0${r.name}`);

// Remotes whose last command in the background (gitTryAsync) ran out of time, with its line. A
// synchronous network command to one fails at once with that line instead of blocking the
// process for another limit; the next background command that ends either way lets it go.
const held = new Map();

// A remote URL without its user and password, so a token in https://user:token@server/
// stays out of the message, the worker log and the run notes.
function bare(remote) {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return remote;
  try {
    const u = new URL(remote);
    if (!u.username && !u.password) return remote;
    u.username = "";
    u.password = "";
    return u.href;
  } catch {
    return remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
  }
}

function limitOf(args) {
  return NETWORK.has(args[0]) ? networkTimeoutMs() * (args[0] === "clone" ? CLONE_FACTOR : 1) : 0;
}

const timeoutLine = (args, remote, limit) => `git ${args[0]} with ${remoteText(remote)} did not finish within ${limit / 1000} s (raise LANEKIT_GIT_TIMEOUT_SEC for a large transfer)`;

export function gitTry(args, { cwd } = {}) {
  const network = NETWORK.has(args[0]);
  const limit = limitOf(args);
  if (network && held.size) {
    const line = held.get(remoteKey(remoteOf(args, cwd), cwd));
    if (line) return { code: 124, stdout: "", stderr: `${line}; not tried again until the worker reaches it in the background`, timedOut: true };
  }
  try {
    const stdout = run(args, cwd, network ? sshEnv(cwd) : {}, limit || undefined);
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    if (limit && e.code === "ETIMEDOUT") {
      return { code: 124, stdout: String(e.stdout ?? ""), stderr: timeoutLine(args, remoteOf(args, cwd), limit), timedOut: true };
    }
    if (e.status === undefined || e.status === null) throw e;
    return { code: e.status, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

// gitTry as a child process the event loop does not wait on, under the same time limit.
export async function gitTryAsync(args, { cwd } = {}) {
  const network = NETWORK.has(args[0]);
  const limit = limitOf(args);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(network ? sshEnv(cwd) : {}) };
  const r = await exec(["git", ...args], { cwd, env, timeoutMs: limit || undefined });
  if (!network) return { code: r.code, stdout: r.stdout, stderr: r.stderr };
  const remote = remoteOf(args, cwd);
  const key = remoteKey(remote, cwd);
  if (r.timedOut) {
    const stderr = timeoutLine(args, remote, limit);
    held.set(key, stderr);
    return { code: 124, stdout: r.stdout, stderr, timedOut: true };
  }
  held.delete(key);
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

export function git(args, opts) {
  const r = gitTry(args, opts);
  if (r.timedOut) throw new GitTimeout(r.stderr);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout;
}
