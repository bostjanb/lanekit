import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commitIn, git, lkIn, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");
const originOf = (env) => path.join(env.root, "project.git");
const mainSha = (env) => git(originOf(env), "rev-parse", "main").trim();

function started(extra = () => ({})) {
  const env = setup();
  projectRepo(env, typeof extra === "function" ? extra(env) : extra);
  const dir = makeLane(env, "a");
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  lkOkIn(env, dir, ["start"]);
  return { env, dir, id };
}

// A second project `other` in the LANEKIT_HOME of `env`, with its own origin, a lane and a
// claimed task.
function otherProject(env) {
  const other = setup({ init: false });
  fs.symlinkSync(path.join(env.root, "home-a"), path.join(other.root, "home-a"));
  other.config = { ...other.config, project: "other", idPrefix: "OTHER" };
  fs.writeFileSync(path.join(other.proj, "lanekit.json"), JSON.stringify(other.config));
  lkOk(other, ["store", "init"]);
  projectRepo(other, { gate: ["true"] });
  const dir = makeLane(other, "a");
  lkOkIn(other, other.proj, ["new", "task", "--title", "work"]);
  lkOkIn(other, dir, ["start"]);
  return { env: other, dir };
}

// Writes the lock `name` as held by `pid`; this process is a holder that stays alive.
function hold(env, name, pid = process.pid) {
  const lock = path.join(env.root, "home-a", "locks", name);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(pid));
  return lock;
}

function otherClone(env) {
  const dir = path.join(env.root, "other-clone");
  git(env.root, "clone", "-q", originOf(env), dir);
  return dir;
}

test("land pushes the lane head and marks the task landed with the range", () => {
  const { env, dir, id } = started({ gate: ["test -f marker"] });
  const before = mainSha(env);
  commitIn(dir, "marker");
  commitIn(dir, "feature.txt");
  const head = git(dir, "rev-parse", "HEAD").trim();
  const out = lkOkIn(env, dir, ["land"]);
  assert.equal(out, `landed ${before}..${head} on main`);
  assert.equal(mainSha(env), head);
  assert.match(item(env, id), /^state: landed$/m);
  assert.match(item(env, id), new RegExp(`m:a landed commits=${before}\\.\\.${head}`));
});

test("a failing gate pushes nothing, names the command and leaves the task claimed", () => {
  const { env, dir, id } = started({ gate: ["true", "false", "touch never"] });
  const before = mainSha(env);
  commitIn(dir, "feature.txt");
  const r = lkIn(env, dir, ["land"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /command failed: false/);
  assert.equal(mainSha(env), before);
  assert.equal(fs.existsSync(path.join(dir, "never")), false);
  assert.match(item(env, id), /^state: claimed$/m);
});

test("a rebase conflict is refused, names the file and aborts the rebase", () => {
  const { env, dir, id } = started({ gate: ["true"] });
  commitIn(dir, "shared.txt", "lane\n");
  const other = otherClone(env);
  commitIn(other, "shared.txt", "other\n");
  git(other, "push", "-q", "origin", "main");
  const moved = mainSha(env);
  const head = git(dir, "rev-parse", "HEAD").trim();
  const r = lkIn(env, dir, ["land"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /conflicts, rebase aborted: shared\.txt/);
  assert.equal(fs.existsSync(path.join(dir, ".git", "rebase-merge")), false);
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), head);
  assert.equal(mainSha(env), moved);
  assert.match(item(env, id), /^state: claimed$/m);
});

test("a target that moves between gate and push is rebased onto and the gate runs again", () => {
  const count = (env) => path.join(env.root, "gate-count");
  const { env, dir, id } = started((e) => {
    const other = path.join(e.root, "other-clone");
    const script = path.join(e.root, "gate.sh");
    fs.writeFileSync(
      script,
      `echo run >> ${count(e)}\nif [ ! -f ${e.root}/moved ]; then\n  touch ${e.root}/moved\n  cd ${other} && echo y > moved.txt && git add -A && git commit -q -m moved && git push -q origin main\nfi\n`,
    );
    return { gate: [`sh ${script}`] };
  });
  git(env.root, "clone", "-q", originOf(env), path.join(env.root, "other-clone"));
  commitIn(dir, "feature.txt");
  lkOkIn(env, dir, ["land"]);
  assert.equal(fs.readFileSync(count(env), "utf8"), "run\nrun\n");
  const log = git(originOf(env), "log", "--format=%s", "main").trim().split("\n");
  assert.deepEqual(log, ["add feature.txt", "moved", "init"]);
  assert.match(item(env, id), /^state: landed$/m);
});

test("a stale lock is replaced and a live lock is refused", () => {
  const { env, dir } = started({ gate: ["true"] });
  commitIn(dir, "feature.txt");
  const lock = hold(env, "land-demo.lock");
  const live = lkIn(env, dir, ["land"]);
  assert.equal(live.status, 2);
  assert.match(live.stderr, new RegExp(`another landing is running \\(pid ${process.pid}\\)`));
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  hold(env, "land-demo.lock", dead);
  lkOkIn(env, dir, ["land"]);
  assert.equal(fs.existsSync(lock), false);
});

test("a refused landing names the holder with its project and command", () => {
  const { env, dir } = started({ gate: ["true"] });
  const lock = hold(env, "land-demo.lock");
  fs.writeFileSync(lock, `${process.pid}\n${JSON.stringify({ actor: "m:b", project: "demo", command: "lk land", since: "2026-01-01T00:00:00.000Z" })}\n`);
  assert.match(lkIn(env, dir, ["land"]).stderr, new RegExp(`another landing is running \\(pid ${process.pid}\\): m:b of demo \\(lk land\\) since 2026-01-01T00:00:00\\.000Z`));
});

test("a landing holds its landing lock and its heavy slot with its actor, project and command", () => {
  const { env, dir } = started((e) => ({ gate: [`cp ${path.join(e.root, "home-a", "locks")}/* ${e.root}`] }));
  const machine = JSON.parse(fs.readFileSync(env.machine, "utf8"));
  writeMachine(env, { ...machine, runner: { ...machine.runner, heavy: ["cp"] } });
  commitIn(dir, "feature.txt");
  lkOkIn(env, dir, ["land"]);
  const held = (name) => {
    const { actor, project, command } = JSON.parse(fs.readFileSync(path.join(env.root, name), "utf8").split("\n")[1]);
    return { actor, project, command };
  };
  assert.deepEqual(held("land-demo.lock"), { actor: "m:a", project: "demo", command: "lk land" });
  assert.deepEqual(held("heavy"), { actor: "m:a", project: "demo", command: `cp ${path.join(env.root, "home-a", "locks")}/* ${env.root}` });
});

test("a landing that waits for a heavy slot says at once whom it waits for, with the project and the command", async (t) => {
  const { env, dir, id } = started({ gate: ["true heavy"] });
  const machine = JSON.parse(fs.readFileSync(env.machine, "utf8"));
  writeMachine(env, { ...machine, runner: { ...machine.runner, heavy: ["true"] } });
  commitIn(dir, "feature.txt");
  const lock = hold(env, "heavy");
  fs.writeFileSync(lock, `${process.pid}\n${JSON.stringify({ actor: "m:a", project: "other", command: "pnpm test", since: "2026-01-01T00:00:00.000Z" })}\n`);
  const landing = lkSpawn(env, dir, ["land"]);
  t.after(() => landing.child.kill("SIGKILL"));
  await waitFor(() => landing.stderr().includes("\n"), "the waiting line");
  assert.equal(landing.stderr().trim(), "waiting for m:a of other (pnpm test) since 2026-01-01T00:00:00.000Z");
  fs.rmSync(lock);
  const r = await landing.done;
  assert.equal(r.status, 0, r.stderr);
  assert.match(item(env, id), /^state: landed$/m);
});

test("the landing lock is per project: a landing does not wait for another project, nor for the land.lock of an older lk", () => {
  const { env, dir } = started({ gate: ["true"] });
  const other = otherProject(env);
  commitIn(dir, "feature.txt");
  commitIn(other.dir, "feature.txt");
  const before = mainSha(env);
  const held = hold(env, "land-other.lock");
  const old = hold(env, "land.lock");

  const refused = lkIn(other.env, other.dir, ["land"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, new RegExp(`another landing is running \\(pid ${process.pid}\\)`));
  assert.equal(mainSha(other.env), git(other.dir, "rev-parse", "origin/main").trim());

  assert.match(lkOkIn(env, dir, ["land"]), /^landed .* on main$/m);
  assert.notEqual(mainSha(env), before);
  assert.deepEqual(fs.readdirSync(path.dirname(held)).sort(), ["land-other.lock", "land.lock"]);

  fs.rmSync(held);
  assert.match(lkOkIn(other.env, other.dir, ["land"]), /^landed .* on main$/m);
  assert.equal(fs.readFileSync(old, "utf8"), String(process.pid));
});

test("the lock of a project whose name is no file name is one file under locks/", () => {
  const { env, dir } = started({ gate: ["true"], project: "team/demo app" });
  commitIn(dir, "feature.txt");
  const lock = hold(env, "land-team%2Fdemo%20app.lock");
  assert.match(lkIn(env, dir, ["land"]).stderr, /another landing is running/);
  fs.rmSync(lock);
  lkOkIn(env, dir, ["land"]);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), []);
});

test("accept takes the landing lock before it fetches or checks out the review branch, and takes it once", () => {
  const env = setup();
  projectRepo(env, { gate: ["true"] });
  const dir = makeLane(env, "a");
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  const clone = otherClone(env);
  commitIn(clone, "feature.txt");
  git(clone, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOk(env, ["set", id, "state=review"]);
  const before = mainSha(env);
  const ref = `refs/remotes/origin/review/${id}`;

  const lock = hold(env, "land-demo.lock");
  const live = lkIn(env, dir, ["accept", id]);
  assert.equal(live.status, 2);
  assert.match(live.stderr, new RegExp(`another landing is running \\(pid ${process.pid}\\)`));
  assert.equal(git(dir, "for-each-ref", ref), "");
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), before);
  assert.equal(mainSha(env), before);
  assert.match(item(env, id), /^state: review$/m);

  fs.rmSync(lock);
  assert.match(lkOkIn(env, dir, ["accept", id]), /^landed .* on main$/m);
  assert.equal(mainSha(env), git(clone, "rev-parse", "HEAD").trim());
  assert.match(item(env, id), /^state: landed$/m);
  assert.equal(fs.existsSync(lock), false);
});

test("land --to pushes to the other branch only", () => {
  const { env, dir, id } = started({ gate: ["true"] });
  const before = mainSha(env);
  commitIn(dir, "feature.txt");
  const head = git(dir, "rev-parse", "HEAD").trim();
  const out = lkOkIn(env, dir, ["land", "--to", "release"]);
  assert.equal(out, `landed ${head} on release`);
  assert.equal(git(originOf(env), "rev-parse", "release").trim(), head);
  assert.equal(mainSha(env), before);
  assert.match(item(env, id), new RegExp(`landed commits=${head}$`, "m"));
});

test("land of the last claimed task runs down, an earlier one does not", () => {
  const log = (e) => path.join(e.root, "log.txt");
  const { env, dir, id } = started((e) => ({
    gate: ["true"],
    services: { up: [`echo up >> ${log(e)}`], down: [`echo down >> ${log(e)}`] },
  }));
  const dirB = makeLane(env, "b");
  lkOkIn(env, env.proj, ["new", "task", "--title", "second"]);
  lkOkIn(env, dirB, ["start"]);
  commitIn(dir, "a.txt");
  lkOkIn(env, dir, ["land"]);
  assert.equal(fs.readFileSync(log(env), "utf8"), "up\nup\n");
  commitIn(dirB, "b.txt");
  lkOkIn(env, dirB, ["land"]);
  assert.equal(fs.readFileSync(log(env), "utf8"), "up\nup\ndown\n");
  assert.match(item(env, id), /^state: landed$/m);
});

test("land needs exactly one claimed task unless --no-item, and refuses a dirty tree and nothing to land", () => {
  const { env, dir, id } = started({ gate: ["true"] });
  const nothing = lkIn(env, dir, ["land"]);
  assert.equal(nothing.status, 2);
  assert.match(nothing.stderr, /nothing to land/);
  fs.writeFileSync(path.join(dir, "scratch.txt"), "x");
  assert.match(lkIn(env, dir, ["land"]).stderr, /dirty/);
  fs.rmSync(path.join(dir, "scratch.txt"));
  lkOkIn(env, dir, ["release", id]);
  commitIn(dir, "feature.txt");
  assert.match(lkIn(env, dir, ["land"]).stderr, /0 claimed tasks/);
  lkOkIn(env, dir, ["land", "--no-item"]);
  assert.match(item(env, id), /^state: open$/m);
});
