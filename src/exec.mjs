import { spawn } from "node:child_process";

export class Stopped extends Error {}

export const live = { children: new Set(), stopping: false, wake: null };

export function installSignals() {
  const handler = (signal) => {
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

export function exec(argv, { cwd, env }) {
  checkpoint();
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    live.children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      live.children.delete(child);
      resolve({ code: 127, signal: null, stdout, stderr: `${stderr}${e.message}\n` });
    });
    child.on("close", (code, signal) => {
      live.children.delete(child);
      resolve({ code: code ?? 128, signal, stdout, stderr });
    });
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
