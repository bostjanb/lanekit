import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../src/config.mjs";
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
