import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { apply, renderSamples, sampleFiles } from "../scripts/docs-samples.mjs";
import { lk, lkOk, lkOkIn, setup } from "./helpers.mjs";

const STATES = ["landed", "dropped", "review", "claimed", "needs-input", "open"];

function demoEnv() {
  const env = setup({ init: false });
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "laptop", actor: "laptop" }));
  return { env, dir: path.join(env.root, "try") };
}

test("lk demo makes a workspace whose plan has items in every state, and two lanes", () => {
  const { env, dir } = demoEnv();
  const made = lk(env, ["demo", dir]);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /made the demo at .*a sample plan of 13 items/);
  assert.ok(fs.existsSync(path.join(dir, "lanes", "a", ".git")));
  assert.ok(fs.existsSync(path.join(dir, "lanes", "b", ".git")));

  const overview = lkOkIn(env, dir, []);
  assert.match(overview, /greeter .* 27%/);
  assert.match(overview, /laptop:a {2}DEMO-0006/);
  const shown = lkOkIn(env, dir, ["plan", "show", "greeter"]);
  for (const state of STATES) assert.match(shown, new RegExp(`DEMO-\\d+ ${state}`), `no item in ${state}`);
  assert.match(shown, /DEMO-0013 open {2}Which licence/);
  assert.equal(lkOkIn(env, dir, ["check"]), "ok");
  assert.match(lkOkIn(env, dir, ["next"]), /^DEMO-0008 /);

  const lane = path.join(dir, "lanes", "b");
  assert.match(lkOkIn(env, lane, ["start", "--tier", "standard"]), /DEMO-0008/);
  assert.match(lkOkIn(env, dir, ["show", "DEMO-0008"]), /state: claimed/);
});

test("lk demo refuses a second demo and a folder that is not empty, and --remove undoes it", () => {
  const { env, dir } = demoEnv();
  lkOk(env, ["demo", dir]);
  const again = lk(env, ["demo", path.join(env.root, "other")]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /a demo is already set up at .*lk demo --remove first/);

  assert.equal(lk(env, ["demo", "--remove", env.proj]).status, 2);
  assert.match(lkOk(env, ["demo", "--remove", dir]), /removed the demo at/);
  assert.equal(fs.existsSync(dir), false);
  const machine = JSON.parse(fs.readFileSync(env.machine, "utf8"));
  assert.deepEqual([machine.projects, machine.lanes], [[], []]);

  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "x"), "x");
  const full = lk(env, ["demo", dir]);
  assert.equal(full.status, 2);
  assert.match(full.stderr, /is not empty/);
  assert.equal(lk(env, ["demo", "--remove"]).status, 2);
});

test("the sample outputs of the README and docs match a fresh demo", () => {
  const samples = renderSamples();
  const files = sampleFiles();
  assert.ok(files.some((f) => f.endsWith("README.md")));
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(apply(text, samples), text, `${path.basename(file)} shows stale sample output: run npm run docs:samples`);
  }
});
