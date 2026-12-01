import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commitIn, git, lkIn, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

function started(newArgs = []) {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work", ...newArgs]);
  lkOkIn(env, dir, ["start"]);
  return { env, dir, id };
}

test("a task without paths, no commits and no review branch lands, and the run record says why", () => {
  const { env, dir, id } = started();
  assert.equal(lkOkIn(env, dir, ["done", id]), `${id} -> landed`);
  const text = item(env, id);
  assert.match(text, /^state: landed$/m);
  assert.match(text, /^landed_at: /m);
  assert.match(text, /m:a landed result=no commits past origin\/main and no review branch — nothing to merge$/m);
});

test("the user's note is kept after the reason", () => {
  const { env, dir, id } = started();
  lkOkIn(env, dir, ["done", id, "--note", "read-only review"]);
  assert.match(item(env, id), /— nothing to merge; read-only review$/m);
});

test("a task that declares paths and has no commits is refused with a hint; --nothing-to-merge overrides", () => {
  const { env, dir, id } = started(["--paths", "src/a.mjs"]);
  const r = lkIn(env, dir, ["done", id]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`${id} declares paths but has no commits past origin/main and no review branch origin/review/${id}`));
  assert.match(r.stderr, /--nothing-to-merge/);
  assert.match(item(env, id), /^state: claimed$/m);
  assert.equal(lkOkIn(env, dir, ["done", id, "--nothing-to-merge"]), `${id} -> landed`);
  assert.match(item(env, id), /nothing to merge$/m);
});

test("a task with commits past the base goes to review as before, with or without paths", () => {
  for (const args of [[], ["--paths", "src/a.mjs"]]) {
    const { env, dir, id } = started(args);
    commitIn(dir, "feature.txt");
    assert.equal(lkOkIn(env, dir, ["done", id]), `${id} -> review`);
    assert.match(item(env, id), /^state: review$/m);
  }
});

test("a review branch on the remote counts as work to merge", () => {
  const { env, dir, id } = started(["--paths", "src/a.mjs"]);
  commitIn(dir, "feature.txt");
  git(dir, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  git(dir, "reset", "-q", "--hard", "origin/main");
  assert.equal(lkOkIn(env, dir, ["done", id]), `${id} -> review`);
});

test("outside a lane for a task no lane holds, and with --commits, lk done does not look for work", () => {
  const env = setup();
  projectRepo(env);
  makeLane(env, "a");
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  lkOkIn(env, env.proj, ["claim", id]);
  assert.equal(lkOkIn(env, env.proj, ["done", id]), `${id} -> review`);
  const second = started();
  assert.equal(lkOkIn(second.env, second.dir, ["done", second.id, "--commits", "abc..def"]), `${second.id} -> review`);
});
