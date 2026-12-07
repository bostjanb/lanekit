import fs from "node:fs";
import path from "node:path";
import { GitError, GitTimeout, git, gitTry, gitTryAsync } from "./git.mjs";
import { loadState, requireClean } from "./items.mjs";
import { Refused, UsageError } from "./errors.mjs";
import { requireMinVersion } from "./version.mjs";

const MAX_RETRIES = 3;
const slowSyncMs = () => Number(process.env.LANEKIT_SLOW_SYNC_SEC ?? 5) * 1000;
const freshMs = () => Number(process.env.LANEKIT_FRESH_SEC ?? 30) * 1000;

export function createStore(project, home) {
  const dir = path.join(home, "stores", project.project);
  const { remote, branch } = project.store;
  // A sync times its git calls so a slow sync can name its slow step; each sync keeps its own
  // list, so one in the background and one in a tick do not mix.
  const timed = (steps, fn) => (args) => {
    const t = performance.now();
    try {
      return fn(args, { cwd: dir });
    } finally {
      steps?.push({ name: args[0], ms: performance.now() - t });
    }
  };
  const run = timed(null, git);
  const attempt = timed(null, gitTry);
  const syncMark = path.join(dir, ".git", "lanekit-synced");
  const remoteRef = `refs/remotes/origin/${branch}`;
  const hasRemoteBranch = () => attempt(["rev-parse", "--verify", "-q", remoteRef]).code === 0;
  const pushArgs = ["push", "origin", `HEAD:refs/heads/${branch}`];
  const push = () => attempt(pushArgs);

  // The network git commands of a sync (clone, fetch, push) are yielded to the driver, which
  // runs them and sends the result back: sync() blocks on them, syncAsync() runs them as
  // child processes and awaits them. The local commands run here.
  function* net(args, steps) {
    const t = performance.now();
    const r = yield args;
    if (args[0] !== "clone") steps?.push({ name: args[0], ms: performance.now() - t });
    return r;
  }

  function must(args, r) {
    if (r.timedOut) throw new GitTimeout(r.stderr);
    if (r.code !== 0) throw new GitError(args, r);
    return r.stdout;
  }

  function drive(gen) {
    let step = gen.next();
    while (!step.done) step = gen.next(gitTry(step.value, { cwd: step.value[0] === "clone" ? undefined : dir }));
    return step.value;
  }

  async function driveAsync(gen) {
    let step = gen.next();
    while (!step.done) step = gen.next(await gitTryAsync(step.value, { cwd: step.value[0] === "clone" ? undefined : dir }));
    return step.value;
  }

  function* ensureSteps() {
    if (fs.existsSync(path.join(dir, ".git"))) return;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    // Only the store's branch: the remote may be the project's own repository.
    const cloned = yield* net(["clone", "--quiet", "--single-branch", "--branch", branch, remote, dir]);
    if (cloned.code === 0) return;
    fs.rmSync(dir, { recursive: true, force: true });
    // A clone that ran out of time is not a missing branch: no empty checkout is left behind,
    // so the next sync clones again with the clone's limit.
    if (cloned.timedOut) throw new GitTimeout(cloned.stderr);
    git(["init", "--quiet", dir]);
    run(["remote", "add", "origin", remote]);
    run(["config", "remote.origin.fetch", `+refs/heads/${branch}:${remoteRef}`]);
    run(["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  }

  const ensure = () => drive(ensureSteps());

  function requireCheckout() {
    if (!fs.existsSync(path.join(dir, ".git"))) {
      throw new UsageError("store checkout does not exist yet: run without --offline once");
    }
  }

  function commitAll(message, t = { run, attempt }) {
    t.run(["add", "-A"]);
    if (t.attempt(["diff", "--cached", "--quiet"]).code === 0) return false;
    t.run(["commit", "--quiet", "-m", message.replace(/\s*\n\s*/g, " ")]);
    return true;
  }

  function* syncSteps({ maxAgeMs = 0 } = {}) {
    yield* ensureSteps();
    if (maxAgeMs > 0 && fs.existsSync(syncMark) && Date.now() - fs.statSync(syncMark).mtimeMs < maxAgeMs) return;
    const steps = [];
    const started = performance.now();
    let gaveUp = false;
    try {
      yield* fullSteps(steps);
      fs.writeFileSync(syncMark, "");
    } catch (e) {
      gaveUp = e instanceof GitTimeout;
      throw e;
    } finally {
      const total = performance.now() - started;
      // A timeout names its step and remote itself.
      if (total > slowSyncMs() && !gaveUp && steps.length) {
        const worst = steps.reduce((a, b) => (b.ms > a.ms ? b : a));
        console.error(`lk: sync took ${(total / 1000).toFixed(1)} s; slowest step: git ${worst.name} ${(worst.ms / 1000).toFixed(1)} s`);
      }
    }
  }

  const sync = (opts) => drive(syncSteps(opts));
  // The worker's sync: the event loop goes on while git talks to the remote.
  const syncAsync = (opts) => driveAsync(syncSteps(opts));

  // Reads call this: a sync that finished less than LANEKIT_FRESH_SEC (default 30) ago is not repeated.
  const syncForRead = () => sync({ maxAgeMs: freshMs() });

  function* fullSteps(steps) {
    const run = timed(steps, git);
    const attempt = timed(steps, gitTry);
    const hasHead = () => attempt(["rev-parse", "--verify", "-q", "HEAD"]).code === 0;
    const hasRemoteBranch = () => attempt(["rev-parse", "--verify", "-q", remoteRef]).code === 0;
    if (run(["status", "--porcelain"]).trim() !== "") commitAll("edit: manual changes", { run, attempt });
    for (let i = 0; ; i++) {
      const fetch = ["fetch", "--quiet", "origin"];
      must(fetch, yield* net(fetch, steps));
      const remoteHas = hasRemoteBranch();
      // An interrupted first clone leaves the branch fetched but never checked out.
      if (remoteHas && !hasHead()) {
        const r = attempt(["checkout", "--quiet", "-B", branch, remoteRef]);
        if (r.code !== 0) {
          throw new Refused(`store checkout ${dir} has no commit and could not check out ${branch}: delete that directory and run again (${r.stderr.trim().split("\n")[0]})`);
        }
      }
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
      const pushed = yield* net(pushArgs, steps);
      if (pushed.code === 0) return;
      if (pushed.timedOut) throw new GitTimeout(pushed.stderr);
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
    requireMinVersion(project);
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
      if (pushed.timedOut) {
        // The push may have arrived: the next sync fetches it back if it did.
        if (hasRemoteBranch()) run(["reset", "--quiet", "--hard", remoteRef]);
        throw new GitTimeout(`${pushed.stderr}; the change may not have been published, check and run again`);
      }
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

  return { dir, ensure, requireCheckout, sync, syncAsync, syncForRead, write, stage, load };
}
