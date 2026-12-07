import { spawn } from "node:child_process";

export class Stopped extends Error {}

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
    for (const child of live.children) child.kill(signal);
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

// `timeoutMs` stops the child with SIGTERM at the limit and resolves with `timedOut` once it
// exits, without waiting for a grandchild (git's ssh) that still holds its output open.
export function exec(argv, { cwd, env, timeoutMs }) {
  checkpoint();
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    live.children.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const end = (r) => {
      clearTimeout(limit);
      live.children.delete(child);
      resolve(timedOut ? { ...r, timedOut } : r);
    };
    const exited = (code, signal) => {
      child.stdout.destroy();
      child.stderr.destroy();
      end({ code: code ?? 128, signal, stdout, stderr });
    };
    const limit = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (child.exitCode !== null || child.signalCode !== null) exited(child.exitCode, child.signalCode);
          else child.kill("SIGTERM");
        }, timeoutMs)
      : null;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => end({ code: 127, signal: null, stdout, stderr: `${stderr}${e.message}\n` }));
    child.on("exit", (code, signal) => timedOut && exited(code, signal));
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
