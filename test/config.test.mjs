import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadMachine, loadProject } from "../src/config.mjs";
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
    const json = { ...valid };
    delete json[missing];
    assert.throws(() => loadProject(projectDir(json), "/"), UsageError, missing);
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
    assert.deepEqual(loadMachine().runner, { agent: "claude-code", bin: null, wrap: "", heavy: [], minFreeMemMb: 1500, minFreeDiskGb: 5, idleSleepSec: 300, limitSleepSec: 1800, heartbeatSec: 300 });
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
