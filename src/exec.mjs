import { execFileSync, spawn } from "node:child_process";

export class Stopped extends Error {}

// `children` holds one stop(signal) for each child that runs.
export const live = { children: new Set(), stopping: false, finishing: false, parking: false, wake: null };

// SIGTERM stops at once and keeps the journal. SIGINT once lets the running tasks end and
// takes no new one; SIGINT again stops at once and parks them (SPEC 8.9).
export function installSignals() {
  const handler = (signal) => {
    if (signal === "SIGINT" && !live.finishing && !live.stopping) {
      live.finishing = true;
      console.error("lk run: finishing the running task(s); Ctrl-C again parks them");
      live.wake?.();
      return;
    }
    if (signal === "SIGINT") live.parking = true;
    live.stopping = true;
    for (const stop of live.children) stop(signal);
    live.wake?.();
  };
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
  return () => {
    process.off("SIGTERM", handler);
    process.off("SIGINT", handler);
  };
}

export function checkpoint() {
  if (live.stopping) throw new Stopped("stopping");
}

// How long a child's output is waited for once the worker stops and the child has exited.
const HELD_OUTPUT_MS = 1000;

// `timeoutMs` stops the child with SIGTERM at the limit and resolves with `timedOut` once it
// exits, without waiting for a grandchild (git's ssh) that still holds its output open. A
// child that exits while the worker stops at once is not waited on for such a grandchild
// either, or the worker would stay until the grandchild ends.
export function exec(argv, { cwd, env, timeoutMs }) {
  checkpoint();
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const end = (r) => {
      clearTimeout(limit);
      live.children.delete(stop);
      resolve(timedOut ? { ...r, timedOut } : r);
    };
    const exited = (code, signal) => {
      child.stdout.destroy();
      child.stderr.destroy();
      end({ code: code ?? 128, signal, stdout, stderr });
    };
    const gone = () => child.exitCode !== null || child.signalCode !== null;
    const letGo = () => setTimeout(() => exited(child.exitCode, child.signalCode), HELD_OUTPUT_MS);
    const stop = (signal) => (gone() ? letGo() : child.kill(signal));
    live.children.add(stop);
    const limit = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (gone()) exited(child.exitCode, child.signalCode);
          else child.kill("SIGTERM");
        }, timeoutMs)
      : null;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => end({ code: 127, signal: null, stdout, stderr: `${stderr}${e.message}\n` }));
    child.on("exit", (code, signal) => {
      if (timedOut) exited(code, signal);
      else if (live.stopping) letGo();
    });
    child.on("close", (code, signal) => end({ code: code ?? 128, signal, stdout, stderr }));
    if (live.stopping) child.kill("SIGTERM");
  }).then((r) => {
    checkpoint();
    return r;
  });
}

export function sleep(seconds) {
  if (live.stopping || seconds <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, seconds * 1000);
    function done() {
      clearTimeout(timer);
      live.wake = null;
      resolve();
    }
    live.wake = done;
  });
}

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every process of the machine, [{ pid, ppid, pgid, start }], without the ones that ended and
// wait for their parent; empty when ps cannot be run.
function processes() {
  let text;
  try {
    text = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });
  } catch {
    return [];
  }
  return text.split("\n").map((l) => l.trim().split(/\s+/)).filter((w) => w.length > 4 && !w[3].startsWith("Z")).map(([pid, ppid, pgid, , ...start]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start: start.join(" ") }));
}

function kill(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {}
}

const TREE_POLL_MS = 200;
const KILL_WAIT_MS = 2000;

// Ends the process `pid`, the leader of a process group of its own, with every process it
// started: its descendants and the rest of its group. `pid` itself is killed first, so that
// it does not act on the end of a child; the others get SIGTERM, and SIGKILL after `graceMs`.
// A process that left both the group and the tree before this looks is not found. Returns
// { pids, left }: every pid it found, and how many of them still run.
export async function endTree(pid, { graceMs = 5000 } = {}) {
  // By start time, so a pid that the system gave to another process is not taken for ours.
  const known = new Map();
  const look = () => {
    const all = processes();
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of all) {
        if (known.has(p.pid) || (p.pid !== pid && p.pgid !== pid && !known.has(p.ppid))) continue;
        known.set(p.pid, p.start);
        grew = true;
      }
    }
    return all.filter((p) => known.get(p.pid) === p.start).map((p) => p.pid);
  };
  look();
  kill(pid, "SIGKILL");
  const told = new Set([pid]);
  kill(-pid, "SIGTERM");
  let left = look();
  for (const end = Date.now() + graceMs; left.length && Date.now() < end; left = look()) {
    for (const p of left.filter((x) => !told.has(x))) kill(p, "SIGTERM");
    left.forEach((p) => told.add(p));
    await nap(TREE_POLL_MS);
  }
  for (const end = Date.now() + KILL_WAIT_MS; left.length && Date.now() < end; left = look()) {
    left.forEach((p) => kill(p, "SIGKILL"));
    await nap(TREE_POLL_MS);
  }
  // Without ps the group is all there is to go by.
  if (!known.size) kill(-pid, "SIGKILL");
  return { pids: new Set([pid, ...known.keys()]), left: left.length };
}
