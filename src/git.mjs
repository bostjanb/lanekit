import { execFileSync } from "node:child_process";

export class GitError extends Error {
  constructor(args, result) {
    super(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    this.result = result;
  }
}

export function gitTry(args, { cwd } = {}) {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    if (e.status === undefined || e.status === null) throw e;
    return { code: e.status, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

export function git(args, opts) {
  const r = gitTry(args, opts);
  if (r.code !== 0) throw new GitError(args, r);
  return r.stdout;
}
