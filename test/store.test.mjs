import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../src/config.mjs";
import { run as claim } from "../src/commands/claim.mjs";
import { run as allocateIds } from "../src/commands/id.mjs";
import { run as newItem } from "../src/commands/new.mjs";
import { createStore } from "../src/store.mjs";
import { atFixedTime, git, lk, lkOk, remoteLog, setup, storeDir } from "./helpers.mjs";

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
