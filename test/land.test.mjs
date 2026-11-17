import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commitIn, git, lkIn, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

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
  const lock = path.join(env.root, "home-a", "locks", "land.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.pid));
  const live = lkIn(env, dir, ["land"]);
  assert.equal(live.status, 2);
  assert.match(live.stderr, new RegExp(`another landing is running \\(pid ${process.pid}\\)`));
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(lock, String(dead));
  lkOkIn(env, dir, ["land"]);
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
