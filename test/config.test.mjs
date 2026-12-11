import "./tmp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMachine, loadProject, useStoreConfig } from "../src/config.mjs";
import { UsageError } from "../src/errors.mjs";

function projectDir(json) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-cfg-"));
  fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify(json));
  return dir;
}

const valid = { project: "demo", idPrefix: "DEMO", store: { remote: "/x.git" } };

test("an unknown top-level key is rejected and named", () => {
  const dir = projectDir({ ...valid, colour: "red" });
  assert.throws(
    () => loadProject(dir, "/"),
    (e) => e instanceof UsageError && /unknown top-level key "colour"/.test(e.message),
  );
});

test("stamps are ignored and the branch defaults to main", () => {
  const cfg = loadProject(projectDir({ ...valid, integrationBranch: "main", gate: ["npm test"], services: {}, stamps: {} }), "/");
  assert.equal(cfg.store.branch, "main");
  assert.equal(cfg.gaps, null);
  assert.deepEqual(cfg.gate, ["npm test"]);
  assert.deepEqual(cfg.services, { up: [], down: [] });
});

test("lane, gate and services entries must be lists of strings", () => {
  for (const extra of [{ gate: "npm test" }, { lane: { setup: [1] } }, { services: { up: "x" } }]) {
    assert.throws(
      () => loadProject(projectDir({ ...valid, ...extra }), "/"),
      (e) => e instanceof UsageError && /must be a list of non-empty strings/.test(e.message),
    );
  }
});

test("the bundle block takes its defaults, is absent without it, and names each wrong value", () => {
  const bundle = (b) => loadProject(projectDir({ ...valid, bundle: b }), "/").bundle;
  assert.equal(loadProject(projectDir(valid), "/").bundle, null);
  assert.deepEqual(bundle({}), { min: 3, maxGates: 4, maxWaitHours: 24, incomingGate: [], maxPushRetries: 3, maxStack: 0 });
  assert.deepEqual(bundle({ incomingGate: ["npm run test:changed"], maxPushRetries: 0 }), { min: 3, maxGates: 4, maxWaitHours: 24, incomingGate: ["npm run test:changed"], maxPushRetries: 0, maxStack: 0 });
  assert.equal(bundle({ maxStack: 2 }).maxStack, 2);
  assert.equal(bundle({ maxStack: 5 }).maxStack, 5);
  const wrong = [
    [{ incomingGate: "npm test" }, /"bundle.incomingGate" must be a list of non-empty strings/],
    [{ incomingGate: [""] }, /"bundle.incomingGate" must be a list of non-empty strings/],
    [{ maxPushRetries: -1 }, /"bundle.maxPushRetries" must be an integer >= 0/],
    [{ maxPushRetries: 1.5 }, /"bundle.maxPushRetries" must be an integer >= 0/],
    [{ maxPushRetries: "3" }, /"bundle.maxPushRetries" must be an integer >= 0/],
    [{ maxStack: -1 }, /"bundle.maxStack" must be an integer >= 0/],
    [{ maxStack: 1.5 }, /"bundle.maxStack" must be an integer >= 0/],
    [{ maxStack: "2" }, /"bundle.maxStack" must be an integer >= 0/],
    [{ maxGates: 0 }, /"bundle.maxGates" must be an integer >= 1/],
    [{ gate: { incoming: ["x"] } }, /unknown key "bundle.gate"/],
  ];
  for (const [b, message] of wrong) assert.throws(() => bundle(b), (e) => e instanceof UsageError && message.test(e.message), JSON.stringify(b));
});

test("required keys are enforced", () => {
  for (const missing of ["project", "idPrefix", "store"]) {
    const json = { ...valid, gate: [] };
    delete json[missing];
    assert.throws(() => loadProject(projectDir(json), "/"), UsageError, missing);
  }
});

test("a lanekit.json with only the keys of the workspace file is one; any other key makes it settings", () => {
  const ws = { project: "demo", store: { remote: "/x.git" }, checkout: "code", lanes: { s: { kind: "server" }, m: { own: true, worker: true } } };
  const p = loadProject(projectDir(ws), "/");
  assert.deepEqual([p.source, p.fileKind, p.project, p.idPrefix], ["workspace", "workspace", "demo", undefined]);
  const plain = { path: null, ignored: false };
  assert.deepEqual(p.localLanes, { s: { kind: "server", own: false, worker: false, ...plain }, m: { kind: "dev", own: true, worker: true, ...plain } });
  assert.equal(loadProject(projectDir({ project: "demo", store: { remote: "/x.git" } }), "/").fileKind, "workspace");
  assert.equal(loadProject(projectDir(valid), "/").fileKind, "settings");
  assert.throws(() => loadProject(projectDir({ ...ws, gate: [] }), "/"), (e) => e instanceof UsageError && /unknown top-level key "checkout"/.test(e.message));
  assert.throws(() => loadProject(projectDir({ project: "demo", store: { remote: "/x.git" }, gate: [] }), "/"), (e) => e instanceof UsageError && /"idPrefix" is required/.test(e.message));
  for (const [lanes, why] of [[{ s: { kind: "web" } }, /"lanes.s.kind" must be one of dev, server/], [{ s: { colour: 1 } }, /unknown key "lanes.s.colour"/], [{ S: {} }, /lane name "S"/], [{ s: { worker: true } }, /"lanes.s.worker" is for the project's own checkout/], [[], /"lanes" must be an object/]]) {
    assert.throws(() => loadProject(projectDir({ ...ws, lanes }), "/"), (e) => e instanceof UsageError && why.test(e.message), JSON.stringify(lanes));
  }
});

test("the file is found by walking up from a subdirectory", () => {
  const dir = projectDir(valid);
  const sub = path.join(dir, "a", "b");
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(loadProject(undefined, sub).root, dir);
});

test("the run block is validated with clear errors and defaults", () => {
  const cases = [
    [{ colour: 1 }, /unknown key "run.colour"/],
    [{ models: [] }, /"run.models" must be an object/],
    [{ models: { default: "" } }, /"run.models.default" must be a non-empty string/],
    [{ attempts: 0 }, /"run.attempts" must be an integer >= 1/],
    [{ maxTurns: "9" }, /"run.maxTurns" must be an integer >= 1/],
    [{ reviewRounds: -1 }, /"run.reviewRounds" must be an integer >= 0/],
    [{ reviewPrompt: 3 }, /"run.reviewPrompt" must be a non-empty string/],
  ];
  for (const [run, message] of cases) {
    assert.throws(() => loadProject(projectDir({ ...valid, run }), "/"), (e) => e instanceof UsageError && message.test(e.message));
  }
  const cfg = loadProject(projectDir({ ...valid, run: { models: { default: "m" } } }), "/");
  assert.equal(cfg.run.attempts, 3);
  assert.equal(cfg.run.reviewRounds, 2);
  assert.equal(cfg.run.maxTurns, 250);
  assert.equal(loadProject(projectDir(valid), "/").run, null);
});

test("the runner block of the machine file is validated with clear errors and defaults", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-mach-"));
  const file = path.join(dir, "machine.json");
  process.env.LANEKIT_MACHINE = file;
  try {
    const cases = [
      [{ colour: 1 }, /unknown key "runner.colour"/],
      [{ minFreeMemMb: -1 }, /"runner.minFreeMemMb" must be a number >= 0/],
      [{ heartbeatSec: 30 }, /"runner.heartbeatSec" must be an integer >= 60/],
      [{ claude: "" }, /"runner.claude" must be a non-empty string/],
      [{ bin: "" }, /"runner.bin" must be a non-empty string/],
      [{ agent: "" }, /"runner.agent" must be a non-empty string/],
      [{ claude: "a", bin: "b" }, /"runner.claude" is a deprecated alias of "runner.bin" and the two differ/],
      [[], /"runner" must be an object/],
    ];
    for (const [runner, message] of cases) {
      fs.writeFileSync(file, JSON.stringify({ runner }));
      assert.throws(() => loadMachine(), (e) => e instanceof UsageError && message.test(e.message));
    }
    fs.writeFileSync(file, JSON.stringify({ runner: { heavy: [""] } }));
    assert.throws(() => loadMachine(), /"runner.heavy" must be a list of non-empty strings/);
    fs.writeFileSync(file, JSON.stringify({ runner: { heavy: ["pnpm run test"] } }));
    assert.deepEqual(loadMachine().runner.heavy, ["pnpm run test"]);
    fs.writeFileSync(file, JSON.stringify({}));
    assert.deepEqual(loadMachine().runner, { agent: "claude-code", bin: null, wrap: "", heavy: [], minFreeMemMb: 1500, minFreeDiskGb: 5, idleSleepSec: 300, limitSleepSec: 1800, heartbeatSec: 600 });
  } finally {
    delete process.env.LANEKIT_MACHINE;
  }
});

test("runner.claude still names the binary and may repeat runner.bin", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-mach-"));
  const file = path.join(dir, "machine.json");
  process.env.LANEKIT_MACHINE = file;
  try {
    for (const [runner, bin] of [[{ claude: "/opt/c" }, "/opt/c"], [{ bin: "/opt/b" }, "/opt/b"], [{ claude: "/opt/c", bin: "/opt/c" }, "/opt/c"]]) {
      fs.writeFileSync(file, JSON.stringify({ runner }));
      assert.equal(loadMachine().runner.bin, bin);
    }
    assert.equal("claude" in loadMachine().runner, false);
  } finally {
    delete process.env.LANEKIT_MACHINE;
  }
});

test("a workspace file is found by walking up and names the project, the store and the main checkout", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-ws-"));
  const write = (json) => fs.writeFileSync(path.join(dir, ".lanekit", "workspace.json"), JSON.stringify(json));
  fs.mkdirSync(path.join(dir, ".lanekit"));
  fs.mkdirSync(path.join(dir, "lanes", "a"), { recursive: true });
  write({ project: "demo", store: { remote: "/x.git" } });
  let p = loadProject(null, path.join(dir, "lanes", "a"));
  assert.equal(p.fileKind, "old");
  assert.deepEqual([p.project, p.store, p.source, p.workspace, p.root], ["demo", { remote: "/x.git", branch: "main" }, "workspace", dir, dir]);
  fs.mkdirSync(path.join(dir, "release"));
  write({ project: "demo", store: { remote: "/x.git", branch: "lanekit/store" }, checkout: "release" });
  p = loadProject(null, dir);
  assert.deepEqual([p.store.branch, p.root], ["lanekit/store", path.join(dir, "release")]);
  fs.writeFileSync(path.join(dir, "lanes", "a", "lanekit.json"), JSON.stringify(valid));
  assert.equal(loadProject(null, path.join(dir, "lanes", "a")).source, "file", "the nearest file wins");
  write({ project: "demo", store: { remote: "/x.git" }, lanes: {} });
  assert.throws(() => loadProject(null, dir), (e) => e instanceof UsageError && /unknown key "workspace.lanes"/.test(e.message), "the old file has no lane exceptions");
  fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify({ project: "demo", store: { remote: "/y.git" } }));
  p = loadProject(null, dir);
  assert.deepEqual([p.fileKind, p.store.remote, p.file], ["workspace", "/y.git", path.join(dir, "lanekit.json")], "lanekit.json wins over the old file in the same folder");
  fs.rmSync(path.join(dir, "lanekit.json"));
  write({ project: "demo" });
  assert.throws(() => loadProject(null, dir), (e) => e instanceof UsageError && /"store.remote" is required/.test(e.message));
  assert.throws(() => loadProject(null, os.tmpdir() === dir ? "/" : path.parse(dir).root), (e) => e instanceof UsageError && /no lanekit.json or .lanekit\/workspace.json found/.test(e.message));
});

test("the settings of the store replace those of the file, and must name the same project", () => {
  const dir = projectDir({ ...valid, gate: ["old"] });
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "lk-store-"));
  const project = loadProject(dir, "/");
  assert.equal(useStoreConfig(project, store).source, "file", "a store without settings changes nothing");
  fs.mkdirSync(path.join(store, "config"));
  const write = (json) => fs.writeFileSync(path.join(store, "config", "project.json"), JSON.stringify(json));
  write({ project: "demo", idPrefix: "DEMO", gate: ["new"], agent: { rules: "rules.md" } });
  useStoreConfig(project, store);
  assert.deepEqual([project.source, project.gate, project.store.remote, project.agentsDir], ["store", ["new"], "/x.git", path.join(store, "config", "agents")]);
  write({ project: "other", idPrefix: "DEMO" });
  assert.throws(() => useStoreConfig(loadProject(dir, "/"), store), (e) => e instanceof UsageError && /"project" is other, but .*lanekit.json names demo/.test(e.message));
  write({ project: "demo", idPrefix: "DEMO", store: { remote: "/y.git" } });
  assert.throws(() => useStoreConfig(loadProject(dir, "/"), store), (e) => e instanceof UsageError && /"store" is not a setting of the store/.test(e.message));
  write({ project: "demo", idPrefix: "DEMO", agent: { rules: "../rules.md" } });
  assert.throws(() => useStoreConfig(loadProject(dir, "/"), store), (e) => e instanceof UsageError && /"agent.rules" must be a path inside/.test(e.message));
});

test("the migrations block takes its defaults and is off without it", () => {
  assert.equal(loadProject(projectDir(valid), "/").migrations, null);
  const nulls = { adapter: null, fold: null, squash: null, protect: null, archiveTags: null, keyFormat: null, units: null, squashName: null };
  const m = loadProject(projectDir({ ...valid, migrations: { chains: [{ name: "core", dir: "db/migrations/", ledgers: ["meta/_journal.json", "../schema.rb"] }], chainsCommand: null, workDatabases: null, keep: { paths: null }, commands: { fold: null, rebaseline: null, rebaselineShared: null }, ...nulls } }), "/").migrations;
  assert.deepEqual(m, {
    chains: [{ name: "core", dir: "db/migrations", group: null, units: null, ledgers: ["meta/_journal.json", "../schema.rb"] }],
    chainsCommand: null,
    units: "^(\\d+)_",
    keyFormat: null,
    keep: { marker: "lanekit:keep", paths: null },
    adapter: "command",
    fold: "off",
    squash: "off",
    workDatabases: null,
    commands: { fold: null, squash: null, verify: null, rebaseline: [], rebaselineShared: [] },
    protect: [],
    archiveTags: true,
    squashName: "pack_{date}",
  });
  const core = [{ name: "core", dir: "db" }];
  for (const block of [{ keep: null }, { keep: { marker: null } }, { commands: null }]) {
    const got = loadProject(projectDir({ ...valid, migrations: { chains: core, ...block } }), "/").migrations;
    assert.deepEqual([got.keep, got.commands], [{ marker: "lanekit:keep", paths: null }, { fold: null, squash: null, verify: null, rebaseline: [], rebaselineShared: [] }], JSON.stringify(block));
  }
  const viaCommand = loadProject(projectDir({ ...valid, migrations: { chains: null, chainsCommand: "scripts/chains.sh" } }), "/").migrations;
  assert.deepEqual([viaCommand.chains, viaCommand.chainsCommand], [null, "scripts/chains.sh"]);
  const noLedgers = loadProject(projectDir({ ...valid, migrations: { chains: [{ name: "core", dir: "db", group: null, units: null, ledgers: null }] } }), "/").migrations;
  assert.deepEqual(noLedgers.chains, [{ name: "core", dir: "db", group: null, units: null, ledgers: [] }]);
  const full = {
    chains: [{ name: "{1}", dir: "modules/*/migrations", group: "app", units: "(?:^|/)(\\d{4})_[^/]*$" }],
    keyFormat: "utc:%Y%m%d%H%M%S",
    adapter: "numbered",
    fold: "always",
    squash: "pack",
    workDatabases: "shared",
    commands: { verify: "scripts/verify.sh", rebaseline: ["scripts/reset.sh"], rebaselineShared: ["scripts/shared.sh"] },
    protect: ["release/*", "tag:v*"],
    archiveTags: false,
    squashName: "pack_{n}_{date}",
  };
  const parsed = loadProject(projectDir({ ...valid, branches: { base: "main", work: "next" }, migrations: full }), "/").migrations;
  assert.deepEqual([parsed.keyFormat, parsed.squash, parsed.protect, parsed.archiveTags], ["utc:%Y%m%d%H%M%S", "pack", ["release/*", "tag:v*"], false]);
  const bundle = loadProject(projectDir({ ...valid, migrations: { chainsCommand: "scripts/chains.sh", keyFormat: "%04d", fold: "bundle", squash: "bundle", commands: { fold: "f", squash: "s", verify: "v" } } }), "/").migrations;
  assert.deepEqual([bundle.chains, bundle.chainsCommand, bundle.squashName], [null, "scripts/chains.sh", "bundle_{short}"]);
});

test("every error of the migrations block is named", () => {
  const chains = [{ name: "core", dir: "db/migrations" }];
  const work = { branches: { base: "main", work: "next" } };
  const pack = { chains, fold: "always", squash: "pack", workDatabases: "lanes", commands: { fold: "f", squash: "s", verify: "v" } };
  const cases = [
    [{ colour: 1 }, /unknown key "migrations.colour"/],
    [[], /"migrations" must be an object/],
    [{}, /"migrations" needs "chains" or "chainsCommand"/],
    [{ chains: null }, /"migrations" needs "chains" or "chainsCommand"/],
    [{ chains, chainsCommand: "x" }, /"migrations.chains" and "migrations.chainsCommand" exclude each other/],
    [{ chains: [] }, /"migrations.chains" must be a non-empty list/],
    [{ chains: ["x"] }, /"migrations.chains\[0\]" must be an object/],
    [{ chains: [{ name: "a", dir: "db", colour: 1 }] }, /unknown key "migrations.chains\[0\].colour"/],
    [{ chains: [{ dir: "db" }] }, /"migrations.chains\[0\].name" must be a non-empty string/],
    [{ chains: [{ name: "a" }] }, /"migrations.chains\[0\].dir" must be a non-empty string/],
    [{ chains: [{ name: "a", dir: "../db" }] }, /"migrations.chains\[0\].dir" must be a folder inside the project/],
    [{ chains: [{ name: "a", dir: "/db" }] }, /"migrations.chains\[0\].dir" must be a folder inside the project/],
    [{ chains: [{ name: "a", dir: "db/../.." }] }, /"migrations.chains\[0\].dir" must be a folder inside the project/],
    [{ chains: [{ name: "a", dir: "." }] }, /"migrations.chains\[0\].dir" must be a folder inside the project/],
    [{ chains: [{ name: "a", dir: "db" }, { name: "b", dir: "db/" }] }, /"migrations.chains\[1\].dir" is the dir of migrations.chains\[0\] too/],
    [{ chains: [{ name: "a", dir: "db", ledgers: ["../../x"] }] }, /"migrations.chains\[0\].ledgers" names \.\.\/\.\.\/x, which is outside the project/],
    [{ chains: [{ name: "a", dir: "db", ledgers: ["/x"] }] }, /"migrations.chains\[0\].ledgers" names \/x, which is outside the project/],
    [{ chains: [{ name: "a", dir: "db", ledgers: "x" }] }, /"migrations.chains\[0\].ledgers" must be a list of non-empty strings/],
    [{ chains: [{ name: "a", dir: "m/*/db" }] }, /"migrations.chains\[0\].name" must use \{1\}/],
    [{ chains: [{ name: "{2}", dir: "m/*/db" }] }, /"migrations.chains\[0\].name" uses \{2\}, but "migrations.chains\[0\].dir" has 1 \*/],
    [{ chains: [{ name: "a", dir: "db", group: 1 }] }, /"migrations.chains\[0\].group" must be a non-empty string/],
    [{ chains: [{ name: "a", dir: "db", units: "(\\d+" }] }, /"migrations.chains\[0\].units" is not a valid regular expression/],
    [{ chains: [{ name: "a", dir: "db", units: "(\\d+)_(\\w+)" }] }, /"migrations.chains\[0\].units" must have exactly one capture group/],
    [{ chains, units: "[" }, /"migrations.units" is not a valid regular expression/],
    [{ chains, units: "^\\d+_" }, /"migrations.units" must have exactly one capture group/],
    [{ chains, chainsCommand: "" }, /"migrations.chainsCommand" must be a non-empty string/],
    [{ chains, keyFormat: "%x" }, /"migrations.keyFormat" must be %d, %0<N>d or utc:<strftime>/],
    [{ chains, keyFormat: "utc:%Q" }, /"migrations.keyFormat" must be/],
    [{ chains, keyFormat: "utc:" }, /"migrations.keyFormat" must be/],
    [{ chains, keep: [] }, /"migrations.keep" must be an object/],
    [{ chains, keep: { colour: 1 } }, /unknown key "migrations.keep.colour"/],
    [{ chains, keep: { marker: "" } }, /"migrations.keep.marker" must be a non-empty string/],
    [{ chains, keep: { paths: "(" } }, /"migrations.keep.paths" is not a valid regular expression/],
    [{ chains, adapter: "drizzle" }, /"migrations.adapter" must be one of command, numbered/],
    [{ chains, fold: "sometimes" }, /"migrations.fold" must be one of off, bundle, always/],
    [{ chains, squash: "daily" }, /"migrations.squash" must be one of off, bundle, pack, manual/],
    [{ chains, workDatabases: "all" }, /"migrations.workDatabases" must be one of lanes, shared/],
    [{ chains, commands: [] }, /"migrations.commands" must be an object/],
    [{ chains, commands: { colour: 1 } }, /unknown key "migrations.commands.colour"/],
    [{ chains, commands: { verify: "" } }, /"migrations.commands.verify" must be a non-empty string/],
    [{ chains, commands: { rebaseline: "x" } }, /"migrations.commands.rebaseline" must be a list of non-empty strings/],
    [{ chains, commands: { rebaselineShared: [1] } }, /"migrations.commands.rebaselineShared" must be a list of non-empty strings/],
    [{ chains, protect: "main" }, /"migrations.protect" must be a list of non-empty strings/],
    [{ chains, protect: ["tag:"] }, /"migrations.protect" has "tag:" without a glob/],
    [{ chains, archiveTags: "yes" }, /"migrations.archiveTags" must be true or false/],
    [{ chains, squashName: "pack_{when}" }, /"migrations.squashName" has an unknown placeholder \{when\}/],
    [{ chains, squashName: "a/b" }, /"migrations.squashName" is a name, not a path/],
    [{ chains, fold: "bundle" }, /"migrations.fold": bundle needs "migrations.commands.fold" \(the command adapter\)/],
    [{ chains, adapter: "numbered", squash: "bundle", fold: "bundle", commands: { verify: "v" } }, null],
    [{ chains, fold: "bundle", squash: "bundle", commands: { fold: "f", verify: "v" } }, /"migrations.squash": bundle needs "migrations.commands.squash" \(the command adapter\)/],
    [{ chains, adapter: "numbered", fold: "bundle", squash: "bundle" }, /"migrations.squash": bundle needs "migrations.commands.verify"/],
    [{ chains, adapter: "numbered", squash: "bundle", commands: { verify: "v" } }, /"migrations.squash": bundle needs "migrations.fold": bundle or always/],
    [{ ...pack, fold: "bundle" }, /"migrations.squash": pack needs "migrations.fold": always/],
    [{ ...pack, squash: "manual", workDatabases: null }, /"migrations.squash": manual needs "migrations.workDatabases": lanes or shared/],
    [{ ...pack, workDatabases: "shared" }, /"migrations.workDatabases": shared needs "migrations.commands.rebaselineShared"/],
    [{ chains, workDatabases: "shared" }, /"migrations.workDatabases": shared needs "migrations.commands.rebaselineShared"/],
    [{ ...pack, protect: ["ne*"] }, /"migrations.protect" holds the work branch next \(ne\*\), which "migrations.squash": pack rewrites/],
    [{ ...pack, protect: ["tag:next", "release/*"] }, null],
  ];
  for (const [migrations, why] of cases) {
    const load = () => loadProject(projectDir({ ...valid, ...work, migrations }), "/");
    if (why === null) load();
    else assert.throws(load, (e) => e instanceof UsageError && why.test(e.message), JSON.stringify(migrations));
  }
  for (const json of [{ branches: {} }, { branches: { work: "next" } }, { integrationBranch: "main", landBranch: "next" }]) {
    assert.throws(
      () => loadProject(projectDir({ ...valid, ...json, migrations: { ...pack, squash: "manual" } }), "/"),
      (e) => e instanceof UsageError && /"migrations.squash": manual needs "branches.base" set explicitly, under that name/.test(e.message),
      JSON.stringify(json),
    );
  }
  for (const branches of [{ base: "main" }, { base: "main", work: "main" }]) {
    assert.throws(
      () => loadProject(projectDir({ ...valid, branches, migrations: pack }), "/"),
      (e) => e instanceof UsageError && /"migrations.squash": pack needs a work branch other than the base branch, which is always protected/.test(e.message),
      JSON.stringify(branches),
    );
  }
});
