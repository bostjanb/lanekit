import fs from "node:fs";
import path from "node:path";
import { git, gitTry } from "./git.mjs";
import { loadState, requireClean } from "./items.mjs";
import { Refused, UsageError } from "./errors.mjs";

const MAX_RETRIES = 3;

export function createStore(project, home) {
  const dir = path.join(home, "stores", project.project);
  const { remote, branch } = project.store;
  const run = (args) => git(args, { cwd: dir });
  const attempt = (args) => gitTry(args, { cwd: dir });
  const hasHead = () => attempt(["rev-parse", "--verify", "-q", "HEAD"]).code === 0;
  const remoteRef = `refs/remotes/origin/${branch}`;
  const hasRemoteBranch = () => attempt(["rev-parse", "--verify", "-q", remoteRef]).code === 0;
  const push = () => attempt(["push", "origin", `HEAD:refs/heads/${branch}`]);

  function ensure() {
    if (fs.existsSync(path.join(dir, ".git"))) return;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(["clone", "--quiet", remote, dir]);
    if (hasHead()) run(["checkout", "--quiet", branch]);
    else run(["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  }

  function requireCheckout() {
    if (!fs.existsSync(path.join(dir, ".git"))) {
      throw new UsageError("store checkout does not exist yet: run without --offline once");
    }
  }

  function commitAll(message) {
    run(["add", "-A"]);
    if (attempt(["diff", "--cached", "--quiet"]).code === 0) return false;
    run(["commit", "--quiet", "-m", message.replace(/\s*\n\s*/g, " ")]);
    return true;
  }

  function sync() {
    ensure();
    if (run(["status", "--porcelain"]).trim() !== "") commitAll("edit: manual changes");
    for (let i = 0; ; i++) {
      run(["fetch", "--quiet", "origin"]);
      const remoteHas = hasRemoteBranch();
      if (remoteHas && hasHead()) {
        const r = attempt(["rebase", "--quiet", remoteRef]);
        if (r.code !== 0) {
          const files = run(["diff", "--name-only", "--diff-filter=U"]).trim().split("\n").filter(Boolean);
          attempt(["rebase", "--abort"]);
          throw new Refused(`sync conflict, rebase aborted: ${files.join(", ") || r.stderr.trim()}`);
        }
      }
      const ahead = remoteHas
        ? Number(run(["rev-list", "--count", `${remoteRef}..HEAD`]).trim())
        : hasHead()
          ? 1
          : 0;
      if (ahead === 0) return;
      const pushed = push();
      if (pushed.code === 0) return;
      if (i >= MAX_RETRIES) throw new Refused(`push rejected after ${MAX_RETRIES} retries: ${pushed.stderr.trim()}`);
    }
  }

  let staged = [];

  // Writes that ride along with the next write() instead of a commit of their own. Each
  // function gets the state the write sees and returns more { file: text } writes.
  function stage(more) {
    staged.push(more);
  }

  function write(fn, opts = {}) {
    try {
      return attemptWrite(fn, opts);
    } finally {
      staged = [];
    }
  }

  function attemptWrite(fn, { init = false } = {}) {
    ensure();
    for (let i = 0; i <= MAX_RETRIES; i++) {
      const state = init ? null : requireClean(loadState(dir, project));
      const out = fn(state);
      const writes = {};
      for (const more of staged) Object.assign(writes, more(state));
      Object.assign(writes, out.writes);
      for (const [file, text] of Object.entries(writes)) {
        const target = path.join(dir, file);
        if (text === null) fs.rmSync(target, { force: true });
        else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, text);
        }
      }
      if (!commitAll(out.message)) return out.result;
      const pushed = push();
      if (pushed.code === 0) return out.result;
      run(["fetch", "--quiet", "origin"]);
      const behind = hasRemoteBranch() ? Number(run(["rev-list", "--count", `HEAD..${remoteRef}`]).trim()) : 0;
      if (behind === 0) {
        if (hasRemoteBranch()) run(["reset", "--quiet", "--hard", remoteRef]);
        throw new Error(`git push failed, nothing was changed: ${pushed.stderr.trim()}`);
      }
      run(["reset", "--quiet", "--hard", remoteRef]);
    }
    throw new Refused(`push rejected after ${MAX_RETRIES} retries; state kept moving, try again`);
  }

  function load({ strict = true } = {}) {
    const state = loadState(dir, project);
    return strict ? requireClean(state) : state;
  }

  return { dir, ensure, requireCheckout, sync, write, stage, load };
}
