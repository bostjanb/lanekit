import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { detectMachine, detectPrefix, detectRepo, nameOfRemote } from "../src/detect.mjs";
import { commitIn, git, homeEnv, lkIn, lkOkIn, setup } from "./helpers.mjs";

const BIN = path.resolve(import.meta.dirname, "../bin/lk.mjs");

// A project repository with a remote and one commit, and no lanekit file.
function fresh(files = {}) {
  const env = setup({ init: false });
  const origin = path.join(env.root, "demo.git");
  git(env.root, "init", "--bare", "-q", "-b", "main", origin);
  const repo = path.join(env.root, "demo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [name, text] of Object.entries({ "README.md": "demo\n", ...files })) fs.writeFileSync(path.join(repo, name), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "m", user: "sam" }));
  return { env, origin, repo, workspace: `${repo}-workspace` };
}

const workspaces = (env, name = "a") => JSON.parse(fs.readFileSync(path.join(env.root, `home-${name}`, "state.json"), "utf8")).workspaces;
const storeConfig = (origin, branch = "lanekit/store") => JSON.parse(git(origin, "show", `${branch}:config/project.json`));

test("detection: package manager, test and lint scripts, prefix, lanes of a machine", () => {
  const { repo } = fresh({ "package.json": JSON.stringify({ scripts: { test: "node --test", lint: "eslint ." } }), "pnpm-lock.yaml": "" });
  assert.deepEqual(detectRepo(repo), { packageManager: "pnpm", setup: ["pnpm install"], gate: ["pnpm test"], precheck: ["pnpm run lint"] });
  fs.rmSync(path.join(repo, "pnpm-lock.yaml"));
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  assert.deepEqual(detectRepo(repo), { packageManager: "npm", setup: ["npm install"], gate: [], precheck: [] });
  fs.rmSync(path.join(repo, "package.json"));
  assert.deepEqual(detectRepo(repo), { packageManager: null, setup: [], gate: [], precheck: [] });
  assert.deepEqual(["demo", "my-web-app", "2fast", "--"].map(detectPrefix), ["DEMO", "MWA", "FAST", "TASK"]);
  assert.equal(nameOfRemote("git@example.com:team/demo.git"), "demo");
  assert.equal(detectMachine({ cores: 16, memGb: 64 }).lanes, 4);
  assert.equal(detectMachine({ cores: 2, memGb: 4 }).lanes, 1);
  assert.equal(detectMachine({ cores: 64, memGb: 512 }).lanes, 8);
});

test("lk init --yes in a fresh repository: workspace, store on a branch of the remote, profile, first lane; a task is made, claimed and landed", () => {
  const { env, origin, repo, workspace } = fresh();
  const out = JSON.parse(lkOkIn(env, repo, ["init", "--yes", "--json"]));
  assert.deepEqual([out.project, out.workspace, out.storeBranch, out.machine, out.lane], ["demo", workspace, "lanekit/store", "m", path.join(workspace, "lanes", "a")]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workspace, "lanekit.json"), "utf8")), { project: "demo", store: { remote: origin, branch: "lanekit/store" } });
  assert.equal(fs.existsSync(path.join(workspace, ".lanekit")), false);
  assert.deepEqual(storeConfig(origin), { project: "demo", idPrefix: "DEMO", branches: { base: "main" } });
  assert.ok(JSON.parse(git(origin, "show", "lanekit/store:config/machines/m.json")).lanes >= 1);
  assert.equal(git(origin, "show", "lanekit/store:counters.json").trim(), '{\n  "DEMO": 0\n}');
  assert.equal(fs.existsSync(path.join(repo, "lanekit.json")), false);
  const machine = JSON.parse(fs.readFileSync(env.machine, "utf8"));
  assert.equal(machine.projects, undefined, "the workspaces of the host are lk's state");
  assert.deepEqual(workspaces(env), [{ name: "demo", path: path.join(workspace, "code") }]);
  assert.equal(machine.lanes, undefined);
  assert.deepEqual(JSON.parse(lkOkIn(env, workspace, ["lane", "list", "--json"])).map((l) => [l.name, l.path, l.kind, l.registered]), [["a", path.join(workspace, "lanes", "a"), "dev", "workspace"]]);

  assert.equal(lkOkIn(env, workspace, ["new", "task", "--title", "first"]), "DEMO-0001");
  const lane = path.join(workspace, "lanes", "a");
  lkOkIn(env, lane, ["claim", "DEMO-0001"]);
  lkOkIn(env, lane, ["release", "DEMO-0001"]);
  lkOkIn(env, lane, ["start", "DEMO-0001"]);
  commitIn(lane, "work.txt");
  assert.match(lkOkIn(env, lane, ["land"]), /landed .* on main/);
  assert.equal(git(origin, "show", "main:work.txt"), "x\n");

  const again = lkIn(env, repo, ["init", "--yes"]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /lanekit\.json already exists: this workspace is set up/);
});

test("lk init asks for each value with the detected one as default; a flag answers its question", () => {
  const { env, origin, repo } = fresh({ "package.json": JSON.stringify({ scripts: { test: "node --test", lint: "true" } }) });
  const store = path.join(env.root, "plans.git");
  const workspace = path.join(env.root, "ws");
  // workspace, project, (store by flag), prefix, base, gate, precheck, lane setup, tasks at once
  const answers = [workspace, "", "SHOP", "", "none", "", "true", "2"].join("\n");
  const r = spawnSync(process.execPath, [BIN, "init", "--store", store, "--priority", "3", "--group", "acme"], { cwd: repo, env: homeEnv(env, "a"), input: answers, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^initialised demo: workspace .*\/ws, store at .*plans\.git \(main\), machine m\n/);
  assert.deepEqual(storeConfig(store, "main"), { project: "demo", idPrefix: "SHOP", branches: { base: "main" }, precheck: ["npm run lint"], lane: { setup: ["true"] } });
  assert.deepEqual(JSON.parse(git(store, "show", "main:config/machines/m.json")), { lanes: 2 });
  assert.deepEqual(workspaces(env), [{ name: "demo", path: path.join(workspace, "code"), priority: 3, group: "acme" }]);
  assert.throws(() => git(origin, "rev-parse", "--verify", "-q", "lanekit/store"));
});

test("lk init --machine joins an existing store from a plain folder and keeps the settings", () => {
  const { env, origin, repo } = fresh();
  lkOkIn(env, repo, ["init", "--yes"]);
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "second" }));
  const workspace = path.join(env.root, "other");
  fs.mkdirSync(workspace);
  const plain = lkIn(env, workspace, ["init", "--yes"], "b");
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /--repo <remote>/);
  const taken = lkIn(env, workspace, ["init", "--yes", "--repo", origin], "b");
  assert.equal(taken.status, 2);
  assert.match(taken.stderr, /already exists: lk init --machine adds this machine to it/);
  assert.equal(fs.existsSync(path.join(workspace, "lanekit.json")), false);
  assert.match(lkOkIn(env, workspace, ["init", "--yes", "--machine", "--repo", origin], "b"), /^joined demo: /);
  assert.deepEqual(git(origin, "ls-tree", "--name-only", "lanekit/store", "config/machines/").trim().split("\n"), ["config/machines/m.json", "config/machines/second.json"]);
  assert.equal(lkOkIn(env, path.join(workspace, "lanes", "a"), ["new", "task", "--title", "from the second machine"], "b"), "DEMO-0001");

  const none = fresh();
  const missing = lkIn(none.env, none.repo, ["init", "--yes", "--machine"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /holds no config\/project\.json/);
});

test("lk init refuses a repository without a remote", () => {
  const env = setup({ init: false });
  const repo = path.join(env.root, "lonely");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const r = lkIn(env, repo, ["init", "--yes"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /has no remote named origin/);
});

test("a host needs no machine file: lk records each workspace it runs in and finds every project of the host from them", () => {
  const { env, repo, workspace } = fresh();
  lkOkIn(env, repo, ["init", "--yes"]);
  fs.rmSync(env.machine);
  const other = path.join(env.root, "copy");
  fs.cpSync(workspace, other, { recursive: true });
  fs.writeFileSync(path.join(other, "lanekit.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(workspace, "lanekit.json"), "utf8")), project: "copy" }));
  assert.equal(lkIn(env, other, ["new", "task", "--title", "x"]).status, 1, "copy has no settings in its store, but lk ran in it");
  assert.deepEqual(workspaces(env).map((w) => [w.name, w.path]), [["demo", path.join(workspace, "code")], ["copy", path.join(other, "code")]]);
  lkOkIn(env, workspace, ["new", "task", "--title", "again"]);
  assert.equal(workspaces(env).length, 2, "a known project is not recorded twice");
  const rows = JSON.parse(lkOkIn(env, env.root, ["portfolio", "--json"]));
  assert.deepEqual(rows.map((r) => [r.name, r.error === undefined]), [["copy", false], ["demo", true]]);
  assert.equal(fs.existsSync(env.machine), false);
});

test("the projects of an existing machine file are read and migrated, and lk check says the key is no longer needed", () => {
  const { env, repo, workspace } = fresh();
  lkOkIn(env, repo, ["init", "--yes"]);
  const code = path.join(workspace, "code");
  fs.writeFileSync(path.join(env.root, "home-a", "state.json"), "{}");
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "m", projects: [{ name: "demo", path: code, priority: 5, group: "web" }], lanes: [] }));
  const out = lkOkIn(env, workspace, ["check"]);
  assert.match(out, new RegExp(`warning: ${env.machine}: "projects" is no longer needed, lk keeps the workspaces of this machine in ${path.join(env.root, "home-a", "state.json")}: remove it`));
  assert.match(out, new RegExp(`warning: ${env.machine}: "lanes" is empty and no longer needed: remove it`));
  assert.deepEqual(workspaces(env), [{ name: "demo", path: code, priority: 5, group: "web" }]);
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "m" }));
  assert.equal(lkOkIn(env, workspace, ["check"]), "ok");
  assert.deepEqual(JSON.parse(lkOkIn(env, env.root, ["portfolio", "--json"])).map((r) => [r.name, r.priority, r.group]), [["demo", 5, "web"]]);
});
