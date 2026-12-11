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

function runOnce(args, cwd) {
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

async function runOnceAsync(args, cwd) {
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

// Git makes a lock file beside each file it changes (index.lock, HEAD.lock) and refuses to run
// while one is there. Such a command is run again: at once when the lock was left by a process
// that is gone, which lk removes, and else as soon as another git has ended and taken its
// lock away, for which it waits LOCK_WAIT_MS.
const LOCK_TRIES = 3;
const LOCK_WAIT_MS = 2000;
const LOCK_POLL_MS = 100;
// A lock file names no process. One that is younger than this is left alone, as a program that
// is no git may have made it.
const STALE_LOCK_MS = 60_000;

const commonDir = (cwd) => {
  const dir = quiet(["rev-parse", "--git-common-dir"], cwd);
  return dir ? realDir(path.resolve(cwd ?? ".", dir)) : null;
};

function realDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return null;
  }
}

// The lock file that stopped a git command, when it is in the repository of the checkout: a
// push to a remote on this machine can name a lock there.
function lockInTheWay(r, cwd) {
  const file = r.code === 0 ? null : /Unable to create '([^'\n]+\.lock)': File exists/.exec(r.stderr)?.[1];
  if (!file) return null;
  const repo = commonDir(cwd);
  const dir = realDir(path.dirname(path.resolve(cwd ?? ".", file)));
  return repo && dir && `${dir}${path.sep}`.startsWith(`${repo}${path.sep}`) ? path.resolve(cwd ?? ".", file) : null;
}

const psLines = (args) => execFileSync("ps", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024, timeout: 10_000 }).split("\n");

// The folder a process works in, or null when it cannot be read.
function cwdOf(pid) {
  if (process.platform === "linux") {
    try {
      return fs.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-a", "-d", "cwd", "-p", String(pid), "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    return /^n(.+)$/m.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
}

function runs(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The folder of a process that may be just ending, whose folder cannot be read any more
// though its pid is still there: GONE when it ends in a moment, null when it stays.
const GONE = "";
function folderOf(pid) {
  for (let i = 0; i < 5; i++) {
    const dir = cwdOf(pid);
    if (dir !== null) return dir;
    if (!runs(pid)) return GONE;
    pause(100);
  }
  return null;
}

// Whether a git process of this user works in the repository `repo` (its common git folder),
// or may: one whose folder cannot be read counts, and so does everything when ps fails. A
// daemon of git (fsmonitor) runs for days and holds no lock.
function gitAtWork(repo) {
  try {
    const gits = psLines(["-axo", "pid=,uid=,stat=,comm="])
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(l))
      .filter((m) => m && Number(m[2]) === process.getuid() && !m[3].startsWith("Z") && /^git(-|$)/.test(path.basename(m[4])))
      .map((m) => Number(m[1]));
    if (!gits.length) return false;
    const args = new Map(psLines(["-o", "pid=,args=", "-p", gits.join(",")]).map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => [Number(m[1]), m[2]]));
    return gits.some((pid) => {
      const line = args.get(pid) ?? "";
      if (/--daemon\b/.test(line)) return false;
      if (line.includes(repo)) return true;
      const dir = folderOf(pid);
      return dir === null || (dir !== GONE && commonDir(dir) === repo);
    });
  } catch {
    return true;
  }
}

// Removes the lock file `file` of the repository of `cwd` when it is `minAgeMs` old and no git
// process of this user works there, and says whether it did.
export function removeStaleLock(file, cwd, { minAgeMs = STALE_LOCK_MS } = {}) {
  const stat = () => fs.statSync(file, { throwIfNoEntry: false });
  const before = stat();
  if (!before || Date.now() - before.mtimeMs < minAgeMs) return false;
  const repo = commonDir(cwd);
  if (repo === null || gitAtWork(repo)) return false;
  const now = stat();
  if (!now || now.ino !== before.ino || now.mtimeMs !== before.mtimeMs) return false;
  fs.rmSync(file, { force: true });
  process.stderr.write(`lk: removed the stale git lock ${file}: no git process works in that repository\n`);
  return true;
}

// Runs one git command as above. It yields null for a run, whose result it is sent back, and a
// number of milliseconds to wait.
function* attempts(cwd) {
  let r = yield null;
  for (let i = 0; i < LOCK_TRIES; i++) {
    const lock = lockInTheWay(r, cwd);
    if (lock === null) return r;
    if (!removeStaleLock(lock, cwd)) {
      for (let waited = 0; fs.existsSync(lock) && waited < LOCK_WAIT_MS; waited += LOCK_POLL_MS) yield LOCK_POLL_MS;
      // A second look: a git that was about to end at the first one is gone now.
      if (fs.existsSync(lock) && !removeStaleLock(lock, cwd)) return r;
    }
    r = yield null;
  }
  return r;
}

export function gitTry(args, { cwd } = {}) {
  const gen = attempts(cwd);
  let step = gen.next();
  while (!step.done) {
    if (step.value === null) step = gen.next(runOnce(args, cwd));
    else {
      pause(step.value);
      step = gen.next();
    }
  }
  return step.value;
}

// gitTry as a child process the event loop does not wait on, under the same time limit.
export async function gitTryAsync(args, { cwd } = {}) {
  const gen = attempts(cwd);
  let step = gen.next();
  while (!step.done) {
    if (step.value === null) step = gen.next(await runOnceAsync(args, cwd));
    else {
      await new Promise((resolve) => setTimeout(resolve, step.value));
      step = gen.next();
    }
  }
  return step.value;
}

export function git(args, opts) {
  const r = gitTry(args, opts);
  if (r.timedOut) throw new GitTimeout(r.stderr);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout;
}
