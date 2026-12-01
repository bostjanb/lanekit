import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../src/config.mjs";
import { run as claim } from "../src/commands/claim.mjs";
import { run as allocateIds } from "../src/commands/id.mjs";
import { run as newItem } from "../src/commands/new.mjs";
import { createStore } from "../src/store.mjs";
import { compareVersions } from "../src/version.mjs";
import { atFixedTime, git, lk, lkIn, lkOk, lkOkIn, remoteLog, setup, storeDir } from "./helpers.mjs";

function checkout(env, name) {
  const project = loadProject(env.proj, env.proj);
  const store = createStore(project, path.join(env.root, `home-${name}`));
  store.sync();
  return { project, store };
}

test("claim race: exactly one of two checkouts wins, the loser exits 2 with lost race", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "race"]);
  const b = checkout(env, "b");
  lkOk(env, ["claim", id, "--as", "alpha"]);
  assert.throws(
    () => claim({ ...b, actor: "beta", values: {}, positionals: [id] }),
    (e) => e.code === 2 && e.message === `lost race: ${id} is claimed by alpha`,
  );
  const loser = lk(env, ["claim", id, "--as", "beta"], "c");
  assert.equal(loser.status, 2);
  assert.match(loser.stderr, /lost race: DEMO-0001 is claimed by alpha/);
  const claims = remoteLog(env).filter((s) => s.startsWith("claim("));
  assert.deepEqual(claims, ["claim(DEMO-0001): alpha"]);
  const stored = fs.readFileSync(path.join(b.store.dir, "items", `${id}.md`), "utf8");
  assert.match(stored, /claimed_by: alpha/);
});

test("id race: two checkouts creating items from the same state get different ids and a matching counter", () => {
  const env = setup();
  const b = checkout(env, "b");
  const first = lkOk(env, ["new", "task", "--title", "from a"]);
  const second = newItem({
    ...b,
    actor: "beta",
    values: { title: "from b" },
    positionals: ["task"],
  }).text;
  assert.equal(first, "DEMO-0001");
  assert.equal(second, "DEMO-0002");
  const files = git(env.remote, "ls-tree", "--name-only", "main", "items/").trim().split("\n");
  assert.deepEqual(files, ["items/.gitkeep", "items/DEMO-0001.md", "items/DEMO-0002.md"]);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 2 });
});

test("lk id race: allocated ranges never overlap across checkouts", () => {
  const env = setup();
  const a = lkOk(env, ["id", "GAP", "-n", "3"], "a").split("\n");
  const b = lkOk(env, ["id", "GAP", "-n", "2"], "b").split("\n");
  assert.deepEqual(a, ["GAP-0001", "GAP-0002", "GAP-0003"]);
  assert.deepEqual(b, ["GAP-0004", "GAP-0005"]);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 0, GAP: 5 });
});

test("lk id race: a stale checkout in the same second still gets different ids", () => {
  const env = setup();
  const b = checkout(env, "b");
  const second = atFixedTime(() => {
    lkOk(env, ["id", "GAP"]);
    return allocateIds({ ...b, values: {}, positionals: ["GAP"] });
  });
  assert.equal(second.text, "GAP-0002");
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 0, GAP: 2 });
});

test("sync commits manual edits and survives a remote that moved", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "edited"]);
  const dir = storeDir(env, "a");
  const file = path.join(dir, "items", `${id}.md`);
  fs.appendFileSync(file, "\nmanual note\n");
  fs.writeFileSync(path.join(dir, "archive", "old.txt"), "kept\n");
  const other = lkOk(env, ["new", "task", "--title", "from elsewhere"], "b");
  assert.equal(other, "DEMO-0002");
  lkOk(env, ["sync"]);
  const log = remoteLog(env);
  assert.equal(log[0], "edit: manual changes");
  assert.ok(log.includes("new(DEMO-0002): from elsewhere"));
  assert.match(git(env.remote, "show", `main:items/${id}.md`), /manual note/);
  assert.equal(git(env.remote, "show", "main:archive/old.txt"), "kept\n");
  assert.ok(fs.existsSync(path.join(dir, "items", "DEMO-0002.md")));
  assert.equal(git(dir, "status", "--porcelain").trim(), "");
});

test("sync fails on a conflicting manual edit, aborts the rebase and names the file", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "conflict"]);
  lkOk(env, ["sync"], "b");
  const fileA = path.join(storeDir(env, "a"), "items", `${id}.md`);
  fs.writeFileSync(fileA, fs.readFileSync(fileA, "utf8").replace("title: conflict", "title: local edit"));
  lkOk(env, ["set", id, "title=remote edit"], "b");
  const r = lk(env, ["sync"], "a");
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`items/${id}\\.md`));
  assert.equal(git(storeDir(env, "a"), "status", "--porcelain").trim(), "");
});

const pkgVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

test("lk --version prints the version of package.json, with or without a project", () => {
  const env = setup({ init: false });
  assert.equal(lkOk(env, ["--version"]), pkgVersion);
  assert.equal(lkOkIn(env, env.root, ["-v"]), pkgVersion);
});

test("minVersion: a write from an older lk is refused with exit 2, a read still works", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "gate"]);
  const raise = (minVersion) => fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, minVersion }));
  raise("99.0.0");
  const w = lk(env, ["new", "task", "--title", "refused"]);
  assert.equal(w.status, 2);
  assert.match(w.stderr, new RegExp(`lk ${pkgVersion.replaceAll(".", "\\.")} is older than minVersion 99\\.0\\.0`));
  assert.equal(lk(env, ["show", id]).status, 0);
  assert.equal(lk(env, ["claim", id]).status, 2);
  assert.ok(!remoteLog(env).some((s) => s.includes("refused")));
  raise(pkgVersion);
  assert.equal(lk(env, ["new", "task", "--title", "allowed"]).status, 0);
});

test("minVersion must look like 1.2.3", () => {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, minVersion: "next" }));
  const r = lk(env, ["show", "DEMO-0001"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /"minVersion" must be a version like 0\.9\.0/);
});

test("compareVersions orders numerically, not as text", () => {
  assert.equal(compareVersions("0.10.0", "0.9.0"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("0.8.9", "0.9.0"), -1);
});

test("a sync slower than the threshold names its slowest git step on stderr", () => {
  const env = setup();
  const slow = lkIn(env, env.proj, ["sync"], "a", { LANEKIT_SLOW_SYNC_SEC: "0" });
  assert.equal(slow.status, 0);
  assert.match(slow.stderr, /^lk: sync took \d+\.\d s; slowest step: git [a-z-]+ \d+\.\d s$/m);
  const quick = lkIn(env, env.proj, ["sync"], "a", { LANEKIT_SLOW_SYNC_SEC: "600" });
  assert.equal(quick.stderr, "");
});

test("a read within LANEKIT_FRESH_SEC of the last sync skips the fetch; a write and lk sync do not", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "first"]);
  const fresh = { LANEKIT_FRESH_SEC: "30" };
  const second = lkOk(env, ["new", "task", "--title", "from b"], "b");
  assert.equal(lkIn(env, env.proj, ["show", id], "a", fresh).status, 0);
  assert.equal(lkIn(env, env.proj, ["show", second], "a", fresh).status, 1, "stale read by design");
  assert.equal(lkIn(env, env.proj, ["show", second], "a", { LANEKIT_FRESH_SEC: "0" }).status, 0, "fetches when the limit is 0");
  const third = lkOk(env, ["new", "task", "--title", "from b again"], "b");
  assert.equal(lkIn(env, env.proj, ["sync"], "a", fresh).status, 0);
  assert.equal(lkIn(env, env.proj, ["show", third], "a", fresh).status, 0, "lk sync always fetches");
  const fourth = lkOk(env, ["new", "task", "--title", "from b once more"], "b");
  assert.equal(lkIn(env, env.proj, ["set", fourth, "priority=5"], "a", fresh).status, 0, "a write always syncs first");
});

function unbornStore(env) {
  const dir = storeDir(env);
  fs.rmSync(dir, { recursive: true, force: true });
  git(env.root, "init", "-q", "-b", "main", dir);
  git(dir, "remote", "add", "origin", env.remote);
  git(dir, "fetch", "-q", "origin");
  return dir;
}

test("a store checkout whose branch was fetched but never checked out is repaired on sync", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "kept"]);
  const dir = unbornStore(env);
  assert.equal(fs.existsSync(path.join(dir, "items", `${id}.md`)), false);
  assert.match(lkOk(env, ["show", id]), /kept/);
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), git(env.remote, "rev-parse", "main").trim());
});

test("an unborn store checkout that cannot be repaired is refused with one line naming the fix", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "kept"]);
  const dir = unbornStore(env);
  // A stale index lock makes the checkout fail without being a change to commit.
  fs.writeFileSync(path.join(dir, ".git", "index.lock"), "");
  const r = lk(env, ["sync"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /has no commit and could not check out main: delete that directory and run again/);
  assert.doesNotMatch(r.stderr, /rev-list/);
  assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
});
