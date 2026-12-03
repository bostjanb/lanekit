import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { compareKeys } from "../src/migrations.mjs";
import { git, lk, lkOk, projectRepo, setup } from "./helpers.mjs";

function write(dir, files) {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
}

function commitAll(dir, message) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
}

// A project whose origin/main holds `pushed`, with `local` added in the checkout only.
function project(migrations, pushed, local = {}, extra = {}) {
  const env = setup();
  projectRepo(env, { migrations, ...extra });
  write(env.proj, pushed);
  commitAll(env.proj, "units");
  git(env.proj, "push", "-q", "origin", "main");
  write(env.proj, local);
  return env;
}

function settle(env, migrations) {
  fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, integrationBranch: "main", migrations }));
}

const list = (env, args = []) => JSON.parse(lkOk(env, ["migrations", "list", "--json", ...args]));
const units = (chain) => chain.units.map((u) => `${u.key}${u.protected ? " protected" : ""}${u.new ? " new" : ""}${u.collides ? " collides" : ""}${u.kept ? " kept" : ""}`);

test("keys of digits order as numbers, dotted keys segment by segment, others as strings", () => {
  const sort = (keys) => [...keys].sort(compareKeys);
  assert.deepEqual(sort(["20260101120000", "9", "20251231235959", "10"]), ["9", "10", "20251231235959", "20260101120000"]);
  assert.deepEqual(sort(["1.10", "1.9", "2", "1.9.1", "1"]), ["1", "1.9", "1.9.1", "1.10", "2"]);
  assert.deepEqual(sort(["b", "a10", "a9"]), ["a10", "a9", "b"]);
  assert.deepEqual(sort(["28", "028"]), ["028", "28"]);
});

test("a chain's units are grouped by key, a ledger outside its dir is found, and a unit on the base branch is protected", () => {
  const env = project(
    { chains: [{ name: "core", dir: "db/core/migrations", units: "(?:^|/)(\\d{4})_[^/]*$", ledgers: ["meta/_journal.json", "../schema.rb"] }] },
    {
      "db/core/migrations/0001_init.sql": "create table a;\n",
      "db/core/migrations/meta/0001_snapshot.json": "{}\n",
      "db/core/migrations/meta/_journal.json": "{}\n",
      "db/core/migrations/README.md": "notes\n",
      "db/core/schema.rb": "schema\n",
    },
    { "db/core/migrations/0002_more.sql": "alter table a;\n", "db/core/migrations/meta/0002_snapshot.json": "{}\n" },
  );
  const [core] = list(env).chains;
  assert.equal(core.name, "core");
  assert.deepEqual(core.ledgers, ["db/core/migrations/meta/_journal.json", "db/core/schema.rb"]);
  assert.deepEqual(core.other, ["db/core/migrations/README.md"]);
  assert.deepEqual(units(core), ["0001 protected", "0002 new"]);
  assert.deepEqual(core.units[0].files, ["db/core/migrations/0001_init.sql", "db/core/migrations/meta/0001_snapshot.json"]);
  assert.deepEqual(core.units[0].on, ["origin/main"]);
  const text = lkOk(env, ["migrations", "list"]);
  assert.match(text, /^protected: origin\/main$/m);
  assert.match(text, /^ {2}2 units: 1 protected, 0 kept, 1 new, 0 colliding; last protected 0001$/m);
  assert.match(text, /^ {2}ledgers: meta\/_journal\.json, \.\.\/schema\.rb$/m);
  assert.match(text, /^ {2}0002 {2}new {2}0002_more\.sql, meta\/0002_snapshot\.json$/m);
  assert.doesNotMatch(text, /0001_init/);
  assert.match(lkOk(env, ["migrations", "list", "--all"]), /^ {2}0001 {2}protected {2}0001_init\.sql, meta\/0001_snapshot\.json$/m);
});

test("a key that the base branch and the checkout both use is one protected unit that collides, listed with its new files", () => {
  const env = project({ chains: [{ name: "core", dir: "db" }], adapter: "numbered" }, { "db/0001_a.sql": "a\n", "db/0002_main.sql": "main\n" });
  git(env.proj, "checkout", "-q", "-b", "lane", "HEAD~1");
  write(env.proj, { "db/0002_lane.sql": "lane\n" });
  commitAll(env.proj, "lane");
  git(env.proj, "rebase", "-q", "origin/main");
  const [core] = list(env).chains;
  assert.deepEqual(units(core), ["0001 protected", "0002 protected collides"]);
  assert.deepEqual(core.units[1].files, ["db/0002_lane.sql", "db/0002_main.sql"]);
  assert.deepEqual(core.units[1].newFiles, ["db/0002_lane.sql"]);
  assert.deepEqual(core.units[0].newFiles, []);
  const text = lkOk(env, ["migrations", "list"]);
  assert.match(text, /^ {2}2 units: 2 protected, 0 kept, 0 new, 1 colliding; last protected 0002$/m);
  assert.match(text, /^ {2}0002 {2}protected collides {2}0002_lane\.sql, 0002_main\.sql {2}\(new: 0002_lane\.sql\)$/m);
  assert.doesNotMatch(text, /0001_a/);
});

test("a checkout in the middle of a rebase conflict lists each conflicted file once", () => {
  const env = project(
    { chains: [{ name: "core", dir: "db", units: "(?:^|/)(\\d{4})_[^/]*$", ledgers: ["meta/_journal.json"] }] },
    { "db/0001_a.sql": "a\n", "db/meta/_journal.json": "1\n" },
  );
  git(env.proj, "checkout", "-q", "-b", "lane");
  write(env.proj, { "db/0002_lane.sql": "lane\n", "db/meta/0002_snapshot.json": "lane\n", "db/meta/_journal.json": "1\nlane\n" });
  commitAll(env.proj, "lane");
  git(env.proj, "checkout", "-q", "main");
  write(env.proj, { "db/0002_main.sql": "main\n", "db/meta/0002_snapshot.json": "main\n", "db/meta/_journal.json": "1\nmain\n" });
  commitAll(env.proj, "main");
  git(env.proj, "push", "-q", "origin", "main");
  git(env.proj, "checkout", "-q", "lane");
  const r = spawnSync("git", ["rebase", "-q", "origin/main"], { cwd: env.proj, encoding: "utf8" });
  assert.notEqual(r.status, 0, "the rebase stops on the conflict");
  assert.match(git(env.proj, "ls-files", "-u"), /_journal\.json/);
  const [core] = list(env).chains;
  assert.deepEqual(core.ledgers, ["db/meta/_journal.json"]);
  assert.deepEqual(core.units[1].files, ["db/0002_lane.sql", "db/0002_main.sql", "db/meta/0002_snapshot.json"]);
  assert.match(lkOk(env, ["migrations", "list"]), /^ {2}ledgers: meta\/_journal\.json$/m);
});

test("a glob dir gives one chain per folder, named by the segment, and keys order as numbers", () => {
  const env = project(
    { chains: [{ name: "core", dir: "db/migrations" }, { name: "mod-{1}", dir: "modules/*/migrations" }] },
    { "db/migrations/1_a.sql": "a\n", "modules/users/migrations/2_x.sql": "x\n", "modules/orders/migrations/1_y.sql": "y\n", "modules/notes/README.md": "no chain\n" },
    { "modules/users/migrations/10_z.sql": "z\n", "modules/users/migrations/9_w.sql": "w\n" },
  );
  const { chains, warnings } = list(env);
  assert.deepEqual(chains.map((c) => [c.name, c.dir]), [["core", "db/migrations"], ["mod-orders", "modules/orders/migrations"], ["mod-users", "modules/users/migrations"]]);
  assert.deepEqual(units(chains[2]), ["2 protected", "9 new", "10 new"]);
  assert.deepEqual(warnings, []);
});

test("timestamp folders and dotted keys order by their keys", () => {
  const env = project(
    { chains: [{ name: "app", dir: "prisma/migrations", ledgers: ["migration_lock.toml"] }, { name: "plain", dir: "sql", units: "^V([\\d.]+)__" }] },
    {
      "prisma/migrations/20260101120000_init/migration.sql": "a\n",
      "prisma/migrations/migration_lock.toml": "lock\n",
      "sql/V1.9__a.sql": "a\n",
      "sql/V1.10__b.sql": "b\n",
      "sql/R__view.sql": "repeatable\n",
    },
    { "prisma/migrations/20251231235959_old/migration.sql": "b\n", "prisma/migrations/20260102000000_next/migration.sql": "c\n", "sql/V2__c.sql": "c\n", "sql/V1.9.1__d.sql": "d\n" },
  );
  const [app, plain] = list(env).chains;
  assert.deepEqual(units(app), ["20251231235959 new", "20260101120000 protected", "20260102000000 new"]);
  assert.deepEqual(app.ledgers, ["prisma/migrations/migration_lock.toml"]);
  assert.deepEqual(units(plain), ["1.9 protected", "1.9.1 new", "1.10 protected", "2 new"]);
  assert.deepEqual(plain.other, ["sql/R__view.sql"]);
});

test("a unit is kept by the marker in its first 20 lines or by keep.paths", () => {
  const late = `${"--\n".repeat(20)}-- lanekit:keep\n`;
  const env = project(
    { chains: [{ name: "core", dir: "db" }], keep: { paths: "/0002_" } },
    { "db/0001_a.sql": "a\n", "db/0002_data.sql": "update a;\n" },
    { "db/0003_index.sql": "-- lanekit:keep\ncreate index concurrently i;\n", "db/0004_late.sql": late, "db/0005_b.sql": "b\n" },
  );
  assert.deepEqual(units(list(env).chains[0]), ["0001 protected", "0002 protected kept", "0003 new kept", "0004 new", "0005 new"]);
  const custom = project({ chains: [{ name: "core", dir: "db" }], keep: { marker: "KEEP-ME" } }, {}, { "db/1_a.sql": "-- KEEP-ME\n", "db/2_b.sql": "-- lanekit:keep\n" });
  assert.deepEqual(units(list(custom).chains[0]), ["1 new kept", "2 new"]);
  assert.match(lkOk(custom, ["migrations", "list"]), /^ {2}1 {2}new kept {2}1_a\.sql$/m);
});

test("refs of migrations.protect protect their units too: branch globs of origin and tag globs", () => {
  const env = project({ chains: [{ name: "core", dir: "db" }], protect: ["release/*", "tag:v*"] }, { "db/1_a.sql": "a\n" });
  write(env.proj, { "db/2_b.sql": "b\n" });
  commitAll(env.proj, "two");
  git(env.proj, "push", "-q", "origin", "HEAD:release/1.0");
  write(env.proj, { "db/3_c.sql": "c\n" });
  commitAll(env.proj, "three");
  git(env.proj, "tag", "v1");
  git(env.proj, "tag", "other");
  write(env.proj, { "db/4_d.sql": "d\n" });
  commitAll(env.proj, "four");
  git(env.proj, "fetch", "-q", "origin");
  const model = list(env);
  assert.deepEqual(model.refs, ["origin/main", "origin/release/1.0", "tag:v1"]);
  assert.deepEqual(units(model.chains[0]), ["1 protected", "2 protected", "3 protected", "4 new"]);
  assert.deepEqual(model.chains[0].units.map((u) => u.on), [["origin/main", "origin/release/1.0", "tag:v1"], ["origin/release/1.0", "tag:v1"], ["tag:v1"], []]);
});

test("chainsCommand gives the chains in apply order, and its output is validated", () => {
  const out = JSON.stringify([{ name: "b", dir: "two" }, { name: "a", dir: "one", group: "g", ledgers: ["lock"] }]);
  const env = project({ chainsCommand: `echo '${out}'` }, { "one/1_a.sql": "a\n", "one/lock": "l\n", "two/1_b.sql": "b\n" });
  const { chains } = list(env);
  assert.deepEqual(chains.map((c) => [c.name, c.dir, c.group, c.ledgers]), [["b", "two", null, []], ["a", "one", "g", ["one/lock"]]]);
  for (const [command, why] of [
    ["exit 3", /migrations\.chainsCommand failed \(exit 3\)/],
    ["echo nope", /migrations\.chainsCommand printed no JSON list/],
    [`echo '${JSON.stringify([{ name: "a", dir: "one", units: "x" }])}'`, /unknown key "output\[0\]\.units"/],
    [`echo '${JSON.stringify([{ name: "a", dir: "../out" }])}'`, /"output\[0\]\.dir" must be a folder inside the project/],
  ]) {
    settle(env, { chainsCommand: command });
    const r = lk(env, ["migrations", "list"]);
    assert.notEqual(r.status, 0, command);
    assert.match(r.stderr, why, command);
  }
});

test("chains that resolve to one folder, one inside another, or one name are errors", () => {
  const env = project({ chains: [{ name: "a", dir: "db" }] }, { "db/1_a.sql": "a\n", "mods/users/m/1_a.sql": "a\n" });
  for (const [chains, why] of [
    [[{ name: "a", dir: "mods/users/m" }, { name: "{1}", dir: "mods/*/m" }], /chains a and users are both mods\/users\/m/],
    [[{ name: "a", dir: "db" }, { name: "b", dir: "db/inner" }], /chain b \(db\/inner\) is inside chain a \(db\)/],
    [[{ name: "users", dir: "db" }, { name: "{1}", dir: "mods/*/m" }], /two chains are named users/],
  ]) {
    settle(env, { chains });
    const r = lk(env, ["migrations", "list"]);
    assert.equal(r.status, 1, JSON.stringify(chains));
    assert.match(r.stderr, why);
  }
});

test("a glob that matches no folder and an unfetched base branch are warnings", () => {
  const env = project({ chains: [{ name: "{1}", dir: "mods/*/m" }] }, {});
  git(env.proj, "update-ref", "-d", "refs/remotes/origin/main");
  const model = list(env);
  assert.deepEqual(model.chains, []);
  assert.deepEqual(model.warnings, ["origin/main is not fetched here: no unit is protected by it", "chain {1}: no folder matches mods/*/m"]);
  assert.match(lkOk(env, ["migrations", "list"]), /^no chains\nwarning: origin\/main is not fetched here/m);
});

test("lk migrations list without a migrations block says how to set one", () => {
  const env = setup();
  projectRepo(env);
  const r = lk(env, ["migrations", "list"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the project has no migration chains: set "migrations" in /);
});
