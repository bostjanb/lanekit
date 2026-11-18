import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, lk, lkIn, lkOk, lkOkIn, projectRepo, setup, writeMachine } from "./helpers.mjs";

function world(lane = {}, machine = {}) {
  const env = setup();
  projectRepo(env, { lane });
  if (Object.keys(machine).length) writeMachine(env, machine);
  return env;
}

const lanes = (env) => JSON.parse(fs.readFileSync(env.machine, "utf8")).lanes ?? [];
const pathOf = (env, name) => lanes(env).find((l) => l.name === name)?.path;

test("lane.pathTemplate places the clone; every placeholder is filled from the project directory", () => {
  const env = world({ pathTemplate: "{parent}/{project}-lanes/{dir}-{lane}" });
  assert.equal(lkOk(env, ["lane", "create", "a"]), `created lane a at ${path.join(env.root, "demo-lanes", "proj-a")}`);
  assert.equal(git(path.join(env.root, "demo-lanes", "proj-a"), "rev-parse", "--is-inside-work-tree").trim(), "true");
  assert.equal(pathOf(env, "a"), path.join(env.root, "demo-lanes", "proj-a"));
});

test("without a template a lane goes beside the project as <project dir>-lane-<name>, as before", () => {
  const env = world();
  lkOk(env, ["lane", "create", "a"]);
  assert.equal(pathOf(env, "a"), `${env.proj}-lane-a`);
});

test("a project laid out as <parent>/<project>/lane-<x>: lanes are created there and work from inside", () => {
  const env = world({ pathTemplate: "{parent}/{dir}/lane-{lane}" });
  lkOk(env, ["lane", "create", "a"]);
  lkOk(env, ["lane", "create", "b"]);
  const a = path.join(env.proj, "lane-a");
  assert.equal(pathOf(env, "a"), a);
  const id = lkOk(env, ["new", "task", "--title", "work"]);
  lkOkIn(env, a, ["start", id]);
  assert.match(lkOkIn(env, a, ["show", id]), /claimed_by: m:a/);
});

test("a lane created from inside another lane is placed beside the project named in the machine file", () => {
  const env = world({}, { machine: "m", actor: "tester" });
  lkOk(env, ["lane", "create", "a"]);
  const json = JSON.parse(fs.readFileSync(env.machine, "utf8"));
  fs.writeFileSync(env.machine, JSON.stringify({ ...json, projects: [{ name: "demo", path: env.proj }] }));
  lkOkIn(env, `${env.proj}-lane-a`, ["lane", "create", "b"]);
  assert.equal(pathOf(env, "b"), `${env.proj}-lane-b`);
});

test("a lane inside or around another lane's directory is refused, by template or by --path", () => {
  const env = world({ pathTemplate: "{parent}/{dir}/lane-{lane}" });
  lkOk(env, ["lane", "add", "main"]);
  for (const args of [["x"], ["y", "--path", path.join(env.proj, "sub", "y")], ["z", "--path", env.root]]) {
    const r = lk(env, ["lane", "create", ...args]);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /would be (inside|around) lane main of demo/);
  }
  assert.deepEqual(lanes(env).map((l) => l.name), ["main"]);
  assert.equal(fs.existsSync(path.join(env.proj, "lane-x")), false, "nothing is cloned");
  const other = path.join(env.root, "elsewhere");
  fs.mkdirSync(other);
  assert.equal(lkOk(env, ["lane", "add", "w", "--path", other]), `added lane w at ${other}`, "lane add --path keeps working");
});

test("lane.pathTemplate is validated: known placeholders only, and {lane} is required", () => {
  for (const [pathTemplate, message] of [
    ["{parent}/{name}-{lane}", /unknown placeholder \{name\}/],
    ["{parent}/lanes", /must contain \{lane\}/],
    ["", /"lane.pathTemplate" must be a non-empty string/],
  ]) {
    const env = world({ pathTemplate });
    const r = lk(env, ["lane", "create", "a"]);
    assert.equal(r.status, 1, pathTemplate);
    assert.match(r.stderr, message);
  }
});

test("lk lane remove works from any lane of the project, the one removed included", () => {
  for (const pathTemplate of [undefined, "{parent}/{dir}/lane-{lane}"]) {
    const env = world(pathTemplate ? { pathTemplate } : {});
    for (const n of ["a", "b", "c"]) lkOk(env, ["lane", "create", n]);
    const dir = (n) => pathOf(env, n);
    const b = dir("b");
    const c = dir("c");
    assert.match(lkOkIn(env, b, ["lane", "remove", "a"]), /^removed lane a/);
    assert.match(lkOkIn(env, b, ["lane", "remove", "b"]), /^removed lane b/);
    assert.match(lkOkIn(env, c, ["lane", "remove", "c"]), /^removed lane c/);
    assert.deepEqual(lanes(env), []);
    const r = lkIn(env, c, ["lane", "remove", "c"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown lane c/);
  }
});

test("a project reached through a symlinked directory: lanes are placed, recognised and refused by their real paths", () => {
  const env = world();
  const link = path.join(fs.mkdtempSync(path.join(path.dirname(env.root), "lk-link-")), "via");
  fs.symlinkSync(env.root, link);
  const proj = path.join(link, "proj");
  lkOkIn(env, proj, ["lane", "create", "a"]);
  const a = pathOf(env, "a");
  assert.equal(fs.realpathSync(a), fs.realpathSync(`${env.proj}-lane-a`));
  const viaLink = path.join(link, "proj-lane-a");
  assert.match(lkOkIn(env, viaLink, []), /you are in lane a/);
  const r = lkIn(env, proj, ["lane", "create", "b", "--path", path.join(viaLink, "inner")]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /inside lane a/);
});
