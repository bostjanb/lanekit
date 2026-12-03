import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { collisions, MARK } from "../src/workspace.mjs";
import { commitIn, git, lkIn, lkOk, lkOkIn, makeLane, projectRepo, remoteLog, setup, storeDir, writeMachine } from "./helpers.mjs";

const read = (file) => fs.readFileSync(file, "utf8");
const storeConfig = (env) => JSON.parse(read(path.join(storeDir(env), "config", "project.json")));

// A workspace folder whose lanekit.json names only the project and the store: the store
// holds the settings, and the checkout of the project is <workspace>/code.
function workspace(settings = {}) {
  const env = setup();
  const origin = path.join(env.root, "project.git");
  git(env.root, "init", "--bare", "-q", "-b", "main", origin);
  lkOk(env, ["config", "migrate"]);
  for (const [key, value] of Object.entries(settings)) lkOk(env, ["config", "set", key, JSON.stringify(value)]);
  const code = path.join(env.proj, "code");
  git(env.root, "clone", "-q", origin, code);
  commitIn(code, "a.txt");
  git(code, "push", "-q", "origin", "HEAD:main");
  git(code, "remote", "set-head", "origin", "main");
  return { env, code, origin };
}

test("a workspace whose lanekit.json names only the project and the store reads its settings from the store", () => {
  const { env, code } = workspace({ gate: ["true"] });
  assert.deepEqual(JSON.parse(read(path.join(env.proj, "lanekit.json"))), { project: "demo", store: env.config.store });
  assert.equal(fs.existsSync(path.join(env.proj, ".lanekit")), false);
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  assert.match(id, /^DEMO-0001$/);
  assert.equal(lkOkIn(env, code, ["config", "get", "gate"]), '[\n  "true"\n]');
  const got = JSON.parse(lkOkIn(env, code, ["config", "get", "--json"]));
  assert.equal(got.source, "store");
  assert.deepEqual(got.value, { project: "demo", idPrefix: "DEMO", gate: ["true"] });
});

test("without a configured branch, the base and the work branch are the default branch of origin", () => {
  const { env, code } = workspace();
  lkOk(env, ["lane", "add", "a", "--path", code]);
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  lkOkIn(env, code, ["start", id]);
  commitIn(code, "b.txt");
  lkOkIn(env, code, ["land"]);
  assert.equal(git(code, "rev-parse", "origin/main").trim(), git(code, "rev-parse", "HEAD").trim());
});

test("a repository lanekit.json keeps working, and lk config migrate moves it into the store", () => {
  const env = setup();
  fs.mkdirSync(path.join(env.proj, "docs"));
  fs.writeFileSync(path.join(env.proj, "docs", "rules.md"), "Never push.\n");
  projectRepo(env, { landBranch: "main", gate: ["true"], agent: { rules: "docs/rules.md" } });
  const a = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  assert.match(lkOkIn(env, a, ["brief", id]), /Never push\./);
  assert.equal(JSON.parse(lkOkIn(env, a, ["config", "get", "--json"])).source, "file");
  const refused = lkIn(env, a, ["config", "set", "gate", '["false"]']);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /lk config migrate/);

  const ws = path.join(env.root, "ws");
  const out = lkOkIn(env, a, ["config", "migrate", "--workspace", ws]);
  assert.match(out, /the store holds the settings now: config\/agents\/rules\.md, config\/project\.json/);
  assert.match(out, /lanekit\.json is no longer read: remove it from the repository in a commit/);
  assert.deepEqual(storeConfig(env), { project: "demo", idPrefix: "DEMO", integrationBranch: "main", landBranch: "main", gate: ["true"], agent: { rules: "rules.md" } });
  assert.equal(remoteLog(env)[0], "config: migrate lanekit.json (m:a)");

  lkOkIn(env, a, ["config", "set", "gate", '["exit 3"]']);
  assert.equal(lkOkIn(env, a, ["config", "get", "gate.0"]), '"exit 3"', "the store wins over the lanekit.json that is still there");
  assert.match(lkOkIn(env, a, ["brief", id]), /Never push\./);
  assert.match(lkOkIn(env, a, ["check"]), /lanekit\.json is no longer read, the store holds the settings: remove it/);
  assert.match(lkOkIn(env, a, ["config", "migrate"]), /the store already holds the settings/);

  const lane = path.join(ws, "lanes", "b");
  git(env.root, "clone", "-q", path.join(env.root, "project.git"), lane);
  fs.rmSync(path.join(lane, "lanekit.json"));
  assert.equal(lkOkIn(env, lane, ["config", "get", "gate.0"]), '"exit 3"');
  assert.equal(lkOkIn(env, lane, ["config", "get", "landBranch"]), '"main"');
});

test("lk config set validates, records who changed what, and the dashboard hints for a day when the gate changed", () => {
  const { env, code } = workspace({ gate: ["true"] });
  const hints = () => JSON.parse(lkOkIn(env, code, ["status", "--json"])).hints;
  assert.deepEqual(hints(), ["gate changed in the last day (config: set gate (tester)): lk config get gate"]);
  const bad = lkIn(env, code, ["config", "set", "gate", "5"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /"gate" must be a list of non-empty strings/);
  assert.match(lkIn(env, code, ["config", "set", "nonsense", "1"]).stderr, /unknown top-level key "nonsense"/);
  assert.match(lkIn(env, code, ["config", "set", "project", "other"]).stderr, /names demo/);
  assert.equal(lkOkIn(env, code, ["config", "set", "gate", '["true"]']), "unchanged");
  assert.equal(lkOkIn(env, code, ["config", "set", "branches.work", "lanekit/next"]), "set branches.work");
  assert.equal(lkOkIn(env, code, ["config", "set", "gate", "--unset"]), "unset gate");
  assert.deepEqual(JSON.parse(lkOkIn(env, code, ["config", "get", "--json"])).value, { project: "demo", idPrefix: "DEMO", branches: { work: "lanekit/next" } });
  assert.equal(remoteLog(env)[0], "config: unset gate (tester)");

  const store = storeDir(env);
  fs.writeFileSync(path.join(store, "config", "project.json"), JSON.stringify({ project: "demo", idPrefix: "DEMO", precheck: ["true"] }));
  assert.deepEqual(hints(), ["precheck changed in the last day (edit: manual changes): lk config get precheck"], "a hand edit shows too");
  assert.match(lkOkIn(env, code, ["check"]), /warning: config\/project\.json was last changed by "edit: manual changes", not by lk config set/);
});

test("lk check reports a configured branch that origin lacks and names that cannot both exist", () => {
  const { env, code } = workspace({ branches: { base: "main", work: "lanekit" } });
  lkOkIn(env, code, ["config", "set", "branches.work", "main/next"]);
  const out = lkOkIn(env, code, ["check"]);
  assert.match(out, /warning: branches\.work main\/next is not on origin/);
  assert.match(out, /warning: the branch names main and main\/next cannot both exist in one repository/);
  assert.deepEqual(JSON.parse(lkOkIn(env, code, ["status", "--json"])).hints.filter((h) => /origin/.test(h)), [
    "branches.work main/next is not on origin: name a branch that exists (lk config set branches.work <branch>)",
  ]);
  assert.deepEqual(collisions(["lanekit", "lanekit/store", "lanekit/next", "dev", null]), [["lanekit", "lanekit/store"], ["lanekit", "lanekit/next"]]);
});

test("lk workspace sync writes AGENTS.md from the store and CLAUDE.md with the same text", () => {
  const { env, code } = workspace();
  assert.match(lkIn(env, code, ["workspace", "sync"]).stderr, /the store has no config\/agents\/AGENTS\.md/);
  const guide = path.join(storeDir(env), "config", "agents", "AGENTS.md");
  fs.mkdirSync(path.dirname(guide), { recursive: true });
  fs.writeFileSync(guide, "# demo workspace\n\nWork in lanes.\n");
  assert.equal(lkOkIn(env, code, ["workspace", "sync"]), `wrote AGENTS.md, CLAUDE.md in ${env.proj}`);
  assert.equal(read(path.join(env.proj, "AGENTS.md")), `${MARK}\n\n# demo workspace\n\nWork in lanes.\n`);
  assert.equal(read(path.join(env.proj, "CLAUDE.md")), `${MARK}\n\n# demo workspace\n\nWork in lanes.\n`);
  assert.equal(lkOkIn(env, code, ["workspace", "sync"]), "unchanged");

  fs.writeFileSync(guide, "# demo workspace\n\nOne task per lane.\n");
  assert.equal(lkOkIn(env, code, ["sync"]), `synced\nwrote AGENTS.md, CLAUDE.md in ${env.proj}`);
  assert.equal(lkOkIn(env, code, ["sync"]), "synced");

  fs.writeFileSync(path.join(env.proj, "CLAUDE.md"), "my own notes\n");
  const r = lkIn(env, code, ["workspace", "sync"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /CLAUDE\.md was not written by lk/);
  assert.match(lkOkIn(env, code, ["sync"]), /warning: .*CLAUDE\.md was not written by lk/);
  assert.equal(read(path.join(env.proj, "CLAUDE.md")), "my own notes\n");
  assert.equal(lkOkIn(env, code, ["workspace", "sync", "--force"]), `wrote CLAUDE.md in ${env.proj}`);
});

test("a workspace file whose store has no settings says what to do", () => {
  const env = setup();
  const ws = path.join(env.root, "ws");
  fs.mkdirSync(path.join(ws, ".lanekit"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".lanekit", "workspace.json"), JSON.stringify({ project: "demo", store: env.config.store }));
  const r = lkIn(env, ws, ["status"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /the store holds no config\/project\.json: run lk config migrate/);
  fs.writeFileSync(path.join(ws, ".lanekit", "workspace.json"), JSON.stringify({ project: "demo", store: env.config.store, gate: [] }));
  assert.match(lkIn(env, ws, ["status"]).stderr, /unknown key "workspace\.gate"/);
});

const GAPS = { gaps: { dir: "docs/gaps", prefix: "GAP" } };
const gapText = (id, surface = "a.txt") => `---\nid: ${id}\nsev: blocking\nsurface: [${surface}]\nverified: 2026-11-01\n---\n\n## Gap\n\nGap ${id} is open.\n\n## Safe to do anyway\n\nAnything.\n\n## Closed by\n\nA fix.\n`;

function putGap(dir, id) {
  fs.mkdirSync(path.join(dir, "docs", "gaps"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "gaps", `${id}.md`), gapText(id));
}

// A workspace whose register holds GAP-0001 on origin/main, with lane a made from the main
// checkout; neither has a lanekit.json. `main: false` removes the main checkout afterwards.
function laneWorkspace(settings = {}, { main = true } = {}) {
  const { env, code, origin } = workspace({ ...GAPS, ...settings });
  putGap(code, "GAP-0001");
  git(code, "add", "-A");
  git(code, "commit", "-q", "-m", "gap");
  git(code, "push", "-q", "origin", "HEAD:main");
  lkOkIn(env, code, ["id", "GAP"]);
  writeMachine(env);
  lkOkIn(env, code, ["lane", "create", "a"]);
  const a = path.join(env.proj, "lanes", "a");
  if (!main) fs.rmSync(code, { recursive: true });
  return { env, code, origin, a };
}

test("a lane without lanekit.json reads and writes its own gap register, not the main checkout's", () => {
  const { env, code, a } = laneWorkspace();
  assert.equal(fs.existsSync(path.join(a, "lanekit.json")), false);
  putGap(a, "GAP-0002");
  assert.match(lkOkIn(env, a, ["gap", "show", "GAP-0002"]), /Gap GAP-0002 is open\./);
  assert.equal(lkOkIn(env, a, ["gap", "check"]), "ok: 2 open and 0 closed gaps, 0 warning(s)");
  assert.equal(JSON.parse(lkOkIn(env, path.join(a, "docs"), ["gap", "list", "../a.txt", "--json"]))[0].id, "GAP-0001", "a path argument is relative to the lane");

  const made = JSON.parse(lkOkIn(env, a, ["gap", "new", "--sev", "deferred", "--surface", "a.txt", "--title", "Another one.", "--json"]));
  assert.equal(made.id, "GAP-0003", "the next id counts the lane's register");
  assert.ok(fs.existsSync(path.join(a, "docs", "gaps", "GAP-0003.md")));
  assert.equal(fs.existsSync(path.join(code, "docs", "gaps", "GAP-0003.md")), false);

  lkOkIn(env, a, ["gap", "close", "GAP-0001", "--note", "fixed"]);
  assert.ok(fs.existsSync(path.join(a, "docs", "gaps", "closed", "GAP-0001.md")));
  assert.ok(fs.existsSync(path.join(code, "docs", "gaps", "GAP-0001.md")), "the main checkout is not touched");

  lkOkIn(env, a, ["new", "task", "--title", "close it", "--closes", "GAP-0002"]);
  assert.deepEqual(JSON.parse(lkOkIn(env, a, ["check", "--json"])).warnings.filter((w) => /GAP/.test(w)), [], "closes are checked against the lane's register");
});

test("at a workspace root without a main checkout gap writes name the free lane and reads use a lane's origin/<landBranch>", () => {
  const { env, a } = laneWorkspace({}, { main: false });
  for (const args of [["gap", "new", "--sev", "blocking", "--surface", "a.txt", "--title", "One."], ["gap", "close", "GAP-0001"]]) {
    const r = lkIn(env, env.proj, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, new RegExp(`lk gap ${args[1]} runs inside a registered lane; the free lane is ${a}`));
  }
  assert.match(lkIn(env, env.proj, ["gap", "verify", "GAP-0001"]).stderr, /no main checkout: run this inside a lane/);

  fs.rmSync(path.join(a, "docs", "gaps", "GAP-0001.md"));
  assert.deepEqual(JSON.parse(lkOkIn(env, env.proj, ["gap", "list", "a.txt", "--json"])).map((g) => [g.id, g.path]), [["GAP-0001", "docs/gaps/GAP-0001.md"]], "origin/main, not the lane's working tree");
  assert.match(lkOkIn(env, env.proj, ["gap", "show", "GAP-0001"]), /^---\nid: GAP-0001\n/);
  assert.equal(lkOkIn(env, env.proj, ["gap", "check"]), "ok: 1 open and 0 closed gaps, 0 warning(s)");
  assert.match(lkOkIn(env, env.proj, ["status"]), /GAP-0001/);
  lkOkIn(env, env.proj, ["new", "task", "--title", "close it", "--closes", "GAP-0001"]);
  assert.deepEqual(JSON.parse(lkOkIn(env, env.proj, ["check", "--json"])).warnings.filter((w) => /GAP/.test(w)), []);

  assert.match(lkOkIn(env, env.proj, ["lane", "create", "b"]), /created lane b/, "the clone takes origin from a lane");
  const b = path.join(env.proj, "lanes", "b");
  assert.equal(JSON.parse(lkOkIn(env, b, ["gap", "list", "--json"]))[0].id, "GAP-0001");

  fs.rmSync(a, { recursive: true });
  fs.rmSync(b, { recursive: true });
  assert.match(lkIn(env, env.proj, ["gap", "list"]).stderr, /lk gap list reads the gap register in a checkout: this workspace has no main checkout and no lane has origin\/<landBranch>; run it inside a lane/);
});

test("lk bundle in a workspace without a main checkout skips bundle.after with a warning", () => {
  const { env, origin, a } = laneWorkspace({ gate: ["true"] }, { main: false });
  const id = lkOk(env, ["new", "task", "--title", "one"]);
  const clone = path.join(env.root, "work");
  git(env.root, "clone", "-q", origin, clone);
  commitIn(clone, "one.txt");
  git(clone, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOk(env, ["set", id, "state=review"]);
  const store = storeDir(env);
  fs.mkdirSync(path.join(store, "config", "machines"), { recursive: true });
  const after = path.join(env.root, "after.txt");
  fs.writeFileSync(path.join(store, "config", "machines", "m.json"), JSON.stringify({ bundle: { after: [`touch ${after}`] } }));
  git(store, "add", "-A");
  git(store, "commit", "-q", "-m", "profile");
  git(store, "push", "-q", "origin", "HEAD");
  const out = lkOkIn(env, a, ["bundle"]);
  assert.match(out, /1 task\(s\) landed/);
  assert.match(out, new RegExp(`warning: bundle\\.after: skipped, the project has no main checkout \\(${env.proj} is the workspace folder\\)`));
  assert.equal(fs.existsSync(after), false);
});

test("a workspace-root lanekit.json with the settings keeps working until lk config migrate leaves the project and the store in it", () => {
  const env = setup();
  const file = path.join(env.proj, "lanekit.json");
  fs.writeFileSync(file, JSON.stringify({ ...env.config, gate: ["true"] }));
  assert.equal(JSON.parse(lkOk(env, ["config", "get", "--json"])).source, "file");
  assert.equal(lkOk(env, ["check"]), "ok");
  const out = lkOk(env, ["config", "migrate"]);
  assert.match(out, new RegExp(`wrote ${file}: lk finds the store`));
  assert.doesNotMatch(out, /no longer read|removed/);
  assert.deepEqual(JSON.parse(read(file)), { project: "demo", store: env.config.store });
  assert.deepEqual(storeConfig(env), { project: "demo", idPrefix: "DEMO", gate: ["true"] });
  const got = JSON.parse(lkOk(env, ["config", "get", "--json"]));
  assert.equal(got.source, "store");
  assert.deepEqual(got.value.gate, ["true"]);
  assert.equal(lkOk(env, ["check"]), "ok");

  fs.writeFileSync(file, JSON.stringify({ ...env.config, gate: ["false"] }));
  assert.equal(lkOk(env, ["config", "get", "gate.0"]), '"true"', "the store wins over a settings file left at the root");
  assert.match(lkOk(env, ["check"]), new RegExp(`warning: ${file} holds project settings that are no longer read, the store holds them: lk config migrate leaves only the project name and the store in it`));
  lkOk(env, ["config", "migrate"]);
  assert.deepEqual(JSON.parse(read(file)), { project: "demo", store: env.config.store });
});

test("the old .lanekit/workspace.json is still read, lk check warns about it and lk workspace sync converts it", () => {
  const { env } = workspace();
  const file = path.join(env.proj, "lanekit.json");
  const old = path.join(env.proj, ".lanekit", "workspace.json");
  fs.mkdirSync(path.dirname(old));
  fs.renameSync(file, old);
  assert.equal(lkOk(env, ["new", "task", "--title", "work"]), "DEMO-0001");
  assert.match(lkOk(env, ["check"]), new RegExp(`warning: ${old} is the old workspace file: lk workspace sync converts it to ${file}`));
  assert.equal(lkOk(env, ["workspace", "sync"]), `converted .lanekit/workspace.json to ${file}\nthe store has no config/agents/AGENTS.md: no AGENTS.md written`);
  assert.deepEqual(JSON.parse(read(file)), { project: "demo", store: env.config.store });
  assert.equal(fs.existsSync(path.join(env.proj, ".lanekit")), false);
  assert.equal(lkOk(env, ["check"]), "ok");

  fs.mkdirSync(path.dirname(old));
  fs.writeFileSync(old, JSON.stringify({ project: "demo", store: { remote: "/elsewhere.git" } }));
  assert.match(lkOk(env, ["check"]), new RegExp(`warning: ${old} is no longer read, ${file} is the workspace file: remove it`));
  assert.match(lkOk(env, ["workspace", "sync"]), /^converted/);
  assert.deepEqual(JSON.parse(read(file)), { project: "demo", store: env.config.store }, "the lanekit.json in place is kept");
  assert.equal(lkIn(env, env.proj, ["workspace", "sync"]).status, 1, "nothing to convert and no guide");
});

test("lk config migrate keeps the lane exceptions of the workspace lanekit.json and removes the old file", () => {
  const { env } = workspace();
  const file = path.join(env.proj, "lanekit.json");
  const lanes = { s: { kind: "server" } };
  fs.writeFileSync(file, JSON.stringify({ project: "demo", store: env.config.store, lanes }));
  fs.mkdirSync(path.join(env.proj, ".lanekit"));
  fs.writeFileSync(path.join(env.proj, ".lanekit", "workspace.json"), JSON.stringify({ project: "demo", store: env.config.store }));
  const out = lkOk(env, ["config", "migrate"]);
  assert.match(out, /the store already holds the settings/);
  assert.match(out, /removed .*\.lanekit\/workspace\.json/);
  assert.deepEqual(JSON.parse(read(file)), { project: "demo", store: env.config.store, lanes });
  assert.equal(fs.existsSync(path.join(env.proj, ".lanekit")), false);
});

const machineLanes = (env) => JSON.parse(read(env.machine)).lanes;
const laneRows = (env, cwd) => JSON.parse(lkOkIn(env, cwd, ["lane", "list", "--json"])).map((l) => `${l.name}:${l.kind}:${l.registered}`);

test("in a workspace with a lanekit.json the lanes are the checkouts under lanes/, with no list to keep", () => {
  const { env, origin } = workspace();
  writeMachine(env);
  const a = path.join(env.proj, "lanes", "a");
  git(env.root, "clone", "-q", origin, a);
  fs.mkdirSync(path.join(env.proj, "lanes", "notes"));
  git(env.root, "clone", "-q", origin, path.join(env.proj, "lanes", "Bad"));
  assert.deepEqual(laneRows(env, env.proj), ["a:dev:workspace"]);
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  lkOkIn(env, a, ["start", id]);
  assert.match(read(path.join(storeDir(env), "items", `${id}.md`)), /claimed_by: m:a/);
  assert.equal(machineLanes(env), undefined);
  assert.deepEqual(JSON.parse(read(path.join(env.proj, "lanekit.json"))), { project: "demo", store: env.config.store });
});

test("kind, own and worker of a workspace lane come from lanekit.json; lane add, create, remove and list keep working", () => {
  const { env, code } = workspace();
  writeMachine(env);
  const file = path.join(env.proj, "lanekit.json");
  const lanes = () => JSON.parse(read(file)).lanes;
  lkOk(env, ["lane", "create", "a"]);
  lkOk(env, ["lane", "create", "s", "--kind", "server"]);
  lkOk(env, ["lane", "add", "main", "--own", "--worker"]);
  assert.deepEqual(lanes(), { s: { kind: "server" }, main: { path: "code", own: true, worker: true } });
  assert.equal(machineLanes(env), undefined);
  assert.deepEqual(laneRows(env, env.proj), ["main:dev:workspace", "a:dev:workspace", "s:server:workspace"].sort((x, y) => x.localeCompare(y)));
  assert.equal(lkOk(env, ["lane", "free"]), path.join(env.proj, "lanes", "a"));
  assert.match(lkOkIn(env, code, ["status", "--brief", "--lane"]), /lane main/);

  assert.match(lkOk(env, ["lane", "remove", "a"]), /removed lane a/);
  assert.ok(fs.existsSync(path.join(env.proj, "lanes", "a", ".git")), "the directory stays");
  assert.deepEqual(lanes().a, { ignored: true });
  assert.deepEqual(laneRows(env, env.proj), ["main:dev:workspace", "s:server:workspace"]);
  lkOk(env, ["lane", "add", "a", "--path", path.join(env.proj, "lanes", "a")]);
  assert.equal(lanes().a, undefined);
  lkOk(env, ["lane", "remove", "main"]);
  assert.equal(lanes().main, undefined);

  lkOk(env, ["config", "set", "lane.setup", '["false"]']);
  const failed = lkIn(env, env.proj, ["lane", "create", "c"]);
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /the clone at .* is not registered/);
  assert.deepEqual(lanes().c, { ignored: true });
  assert.deepEqual(laneRows(env, env.proj), ["a:dev:workspace", "s:server:workspace"]);
});

test("a machine file lanes list is still read, lk check names it and lk workspace sync moves it into lanekit.json", () => {
  const { env, origin } = workspace();
  const a = path.join(env.proj, "lanes", "a");
  const far = path.join(env.root, "far");
  git(env.root, "clone", "-q", origin, a);
  git(env.root, "clone", "-q", origin, far);
  writeMachine(env, { lanes: [{ project: "demo", name: "a", path: a, kind: "server" }, { project: "demo", name: "x", path: far, kind: "dev" }, { project: "other", name: "a", path: "/elsewhere", kind: "dev" }] });
  assert.deepEqual(laneRows(env, env.proj), ["a:server:machine", "x:dev:machine"]);
  assert.match(lkOk(env, ["check"]), new RegExp(`warning: ${env.machine} lists lanes a, x of this project: lk workspace sync moves them to ${path.join(env.proj, "lanekit.json")}`));
  assert.match(lkOk(env, ["workspace", "sync"]), new RegExp(`moved lanes a, x from ${env.machine} to ${path.join(env.proj, "lanekit.json")}`));
  assert.deepEqual(machineLanes(env), [{ project: "other", name: "a", path: "/elsewhere", kind: "dev" }]);
  assert.deepEqual(JSON.parse(read(path.join(env.proj, "lanekit.json"))).lanes, { a: { kind: "server" }, x: { path: far } });
  assert.deepEqual(laneRows(env, env.proj), ["a:server:workspace", "x:dev:workspace"]);
  assert.equal(lkOk(env, ["check"]), "ok");
});
