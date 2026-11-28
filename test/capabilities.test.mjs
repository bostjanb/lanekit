import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { needsRefusal, unmetNeeds } from "../src/capabilities.mjs";
import { takeableTasks } from "../src/eligibility.mjs";
import { buildState } from "../src/items.mjs";
import { parseProfile, profileRefusal } from "../src/profile.mjs";
import { rec } from "./fixtures.mjs";
import { lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const agent = { tiers: ["fast", "standard", "deep"], efforts: ["low", "medium", "high"], models: { standard: "m-std" }, rules: null, configured: true };
const config = { idPrefix: "DEMO", agent };
const t = (n, fm) => rec(`DEMO-000${n}`, { kind: "task", title: `t${n}`, state: "open", tier: "standard", ...fm });
const profile = (json) => parseProfile("config/machines/m.json", json, { agent });

test("a profile lists what it provides, as lowercase words", () => {
  assert.deepEqual(profile({ provides: ["docker", "macos"] }).provides, ["docker", "macos"]);
  assert.deepEqual(profile({}).provides, []);
  assert.throws(() => profile({ provides: ["Docker"] }), /"provides" names "Docker"/);
  assert.throws(() => profile({ provides: "docker" }), /"provides" must be a list/);
});

test("a task whose needs the profile does not provide is refused; a machine without a profile provides nothing", () => {
  const task = t(1, { needs: ["docker", "macos"] });
  assert.deepEqual(unmetNeeds(profile({ provides: ["docker"] }), task), ["macos"]);
  assert.match(needsRefusal(profile({ provides: ["docker"] }), task), /needs macos, which this machine's profile does not provide/);
  assert.match(needsRefusal(null, task), /needs docker, macos.*\(it has no profile\)/);
  assert.equal(needsRefusal(profile({ provides: ["docker", "macos"] }), task), null);
  assert.equal(needsRefusal(null, t(2)), null);
  assert.match(profileRefusal(config, profile({ provides: [] }), task), /needs docker, macos/);
});

test("take skips a task whose needs the host does not provide", () => {
  const state = buildState({ config, counters: {}, gaps: new Map(), problems: [] }, [t(1, { priority: 10, needs: ["docker"] }), t(2), t(3, { needs: ["macos"] })]);
  assert.deepEqual(takeableTasks(state, undefined, "deep").map((r) => r.stem), ["DEMO-0002"]);
  assert.deepEqual(takeableTasks(state, undefined, "deep", profile({ provides: ["docker"] })).map((r) => r.stem), ["DEMO-0001", "DEMO-0002"]);
  assert.deepEqual(takeableTasks(state, undefined, "deep", profile({ provides: ["docker", "macos"] })).map((r) => r.stem), ["DEMO-0001", "DEMO-0002", "DEMO-0003"]);
});

test("lk next --take, lk claim and lk start refuse unmet needs until the profile provides them", () => {
  const env = setup();
  projectRepo(env, { agent: { models: agent.models } });
  const lane = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "needs docker", "--tier", "standard", "--needs", "docker"]);
  assert.match(fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8"), /^needs: \[docker\]$/m);
  assert.equal(lkIn(env, lane, ["next", "--take", "--max-tier", "deep"]).status, 3);
  const claim = lk(env, ["claim", id]);
  assert.equal(claim.status, 2);
  assert.match(claim.stderr, /needs docker, which this machine's profile does not provide/);
  const start = lkIn(env, lane, ["start", id, "--tier", "standard"]);
  assert.equal(start.status, 2);
  assert.match(start.stderr, /needs docker/);
  lkOk(env, ["config", "set", "--machine", "m", "provides", '["docker"]']);
  assert.match(lkOkIn(env, lane, ["next", "--take", "--max-tier", "deep"]), new RegExp(`^${id}:`));
});

const FENCE = "```";
test("lk plan check warns about a need that no profile provides", () => {
  const env = setup();
  projectRepo(env);
  lkOk(env, ["config", "set", "--machine", "m", "provides", '["docker"]']);
  const file = path.join(env.root, "plan.md");
  fs.writeFileSync(file, `---\nkey: demo\ntitle: Demo\n---\n\n${FENCE}lanekit\ntask: one\ntitle: One\nneeds: [docker, macos]\nexit: x\n${FENCE}\n`);
  const r = lk(env, ["plan", "check", file]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /warning: .*:9: one needs macos, which no machine profile provides/);
  assert.doesNotMatch(r.stdout, /needs docker/);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("[docker, macos]", "[Docker]"));
  assert.equal(lk(env, ["plan", "check", file]).status, 1);
});
