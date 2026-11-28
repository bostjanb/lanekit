import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commitIn, git, lk, lkOk, lkOkIn, projectRepo, setup, storeDir } from "./helpers.mjs";

const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

// A rebase-only project that signs its commits, whose own checkout is its only lane.
function single(extra = {}) {
  const env = setup();
  projectRepo(env, extra);
  const key = path.join(env.root, "signing-key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key, "-C", "test"]);
  for (const [k, v] of [["gpg.format", "ssh"], ["user.signingkey", key], ["commit.gpgsign", "true"], ["pull.rebase", "true"], ["merge.ff", "only"]]) git(env.proj, "config", k, v);
  lkOk(env, ["lane", "add", "a", "--own"]);
  fs.mkdirSync(path.join(env.proj, "src"));
  commitIn(env.proj, "src/a.txt");
  git(env.proj, "push", "-q", "origin", "main");
  return env;
}

const other = (env) => {
  const dir = path.join(env.root, "other");
  git(env.root, "clone", "-q", path.join(env.root, "project.git"), dir);
  return dir;
};

const signed = (dir, rev = "HEAD") => /^gpgsig /m.test(git(dir, "cat-file", "commit", rev));
const newTask = (env, paths = "src/") => lkOk(env, ["new", "task", "--title", "work", "--paths", paths]);

test("a lane that is the project's own checkout works on the base branch, rebases and keeps signing", () => {
  const env = single();
  const id = newTask(env);
  assert.equal(lkOk(env, ["start"]).includes(id), true);
  assert.equal(git(env.proj, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  assert.equal(git(env.proj, "branch", "--list", "lane/*").trim(), "");
  assert.match(item(env, id), /claimed_by: m:a/);

  commitIn(env.proj, "src/mine.txt");
  assert.equal(signed(env.proj), true);
  const elsewhere = other(env);
  commitIn(elsewhere, "theirs.txt");
  git(elsewhere, "push", "-q", "origin", "HEAD:main");

  const out = lkOk(env, ["land"]);
  assert.match(out, /landed [0-9a-f]+\.\.[0-9a-f]+ on main/);
  assert.equal(git(env.proj, "rev-parse", "HEAD").trim(), git(env.remote.replace("remote.git", "project.git"), "rev-parse", "main").trim());
  assert.equal(git(env.proj, "rev-list", "--merges", "--count", "HEAD").trim(), "0");
  assert.equal(signed(env.proj), true, "the rebased commit is signed again");
  assert.equal(git(env.proj, "log", "-1", "--format=%s").trim(), "add src/mine.txt");
  assert.match(item(env, id), /state: landed/);
  assert.equal(git(env.proj, "branch", "--list", "lane/*").trim(), "");
});

test("start and land refuse while the tree holds changes outside the task's paths", () => {
  const env = single();
  const id = newTask(env, "src/a.txt");
  fs.writeFileSync(path.join(env.proj, "notes.txt"), "mine\n");
  const refused = lk(env, ["start", id]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /changes outside the paths of DEMO-0001: notes\.txt/);
  assert.match(item(env, id), /state: open/);

  fs.writeFileSync(path.join(env.proj, "src", "a.txt"), "edited\n");
  fs.rmSync(path.join(env.proj, "notes.txt"));
  lkOk(env, ["start", id]);
  assert.equal(fs.readFileSync(path.join(env.proj, "src", "a.txt"), "utf8"), "edited\n", "work in the task's paths is kept");

  fs.writeFileSync(path.join(env.proj, "notes.txt"), "mine\n");
  git(env.proj, "add", "-A");
  const land = lk(env, ["land"]);
  assert.equal(land.status, 2);
  assert.match(land.stderr, /changes outside the paths of DEMO-0001: notes\.txt/);
  git(env.proj, "reset", "-q", "notes.txt");
  fs.rmSync(path.join(env.proj, "notes.txt"));
  git(env.proj, "commit", "-qam", "edit a");
  lkOk(env, ["land"]);
  assert.match(item(env, id), /state: landed/);
});

test("start in the own checkout brings the base branch up to date and refuses on another branch or with unpushed commits", () => {
  const env = single();
  const id = newTask(env);
  const elsewhere = other(env);
  commitIn(elsewhere, "theirs.txt");
  git(elsewhere, "push", "-q", "origin", "HEAD:main");

  git(env.proj, "checkout", "-q", "-b", "side");
  const off = lk(env, ["start", id]);
  assert.equal(off.status, 2);
  assert.match(off.stderr, /own checkout and works on main, not on side/);
  git(env.proj, "checkout", "-q", "main");

  commitIn(env.proj, "src/local.txt");
  const ahead = lk(env, ["start", id]);
  assert.equal(ahead.status, 2);
  assert.match(ahead.stderr, /main has 1 commit\(s\) not in origin\/main/);
  git(env.proj, "reset", "-q", "--hard", "origin/main");

  lkOk(env, ["start", id]);
  assert.ok(fs.existsSync(path.join(env.proj, "theirs.txt")));
  assert.equal(lk(env, ["start", "--stacked", id]).status, 2);
});

test("--own is only for the project's own checkout, and lane list keeps working", () => {
  const env = single();
  const clone = path.join(env.root, "clone");
  const refused = lk(env, ["lane", "add", "b", "--path", env.root, "--own"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--own is for the project's own checkout/);
  assert.match(lkOk(env, ["lane", "list"]), /^a  dev  .*proj  main  -$/);
  lkOk(env, ["lane", "create", "b", "--path", clone]);
  assert.equal(JSON.parse(fs.readFileSync(env.machine, "utf8")).lanes.map((l) => l.own ?? false).join(), "true,false");
});

test("a task in the own checkout lists its branch as the base branch, and accept refuses", () => {
  const env = single();
  const id = newTask(env);
  assert.match(lkOkIn(env, env.proj, ["brief", id]), /Cut from: origin\/main/);
  lkOk(env, ["start", id]);
  assert.match(lkOk(env, ["brief", id]), /Lane branch: main \(the lane is the project's own checkout\)/);
  assert.match(lk(env, ["accept", id]).stderr, /own checkout/);
});

test("lk check warns about a clone lane with a Compose file and no project name, not about the own checkout", () => {
  const env = single({ lane: { setup: [] } });
  fs.writeFileSync(path.join(env.proj, "compose.yaml"), "services:\n  db:\n    image: x\n");
  git(env.proj, "add", "-A");
  git(env.proj, "commit", "-qm", "compose");
  git(env.proj, "push", "-q", "origin", "main");
  assert.deepEqual(JSON.parse(lkOk(env, ["check", "--json"])).warnings, []);

  const clone = path.join(env.root, "clone");
  lkOk(env, ["lane", "create", "b", "--path", clone]);
  const warn = () => JSON.parse(lkOk(env, ["check", "--json"])).warnings.filter((w) => w.includes("COMPOSE_PROJECT_NAME"));
  assert.equal(warn().length, 1);
  assert.match(warn()[0], /lane b is a clone with compose\.yaml .* after the folder clone/);

  fs.writeFileSync(path.join(clone, ".env"), "COMPOSE_PROJECT_NAME=demo-b\n");
  assert.deepEqual(warn(), []);
  fs.rmSync(path.join(clone, ".env"));
  assert.equal(warn().length, 1);
  fs.writeFileSync(path.join(clone, "compose.yaml"), "name: demo-b\nservices: {}\n");
  assert.deepEqual(warn(), []);
});
