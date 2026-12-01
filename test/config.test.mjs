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
