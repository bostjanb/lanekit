import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { takeableTasks } from "../src/eligibility.mjs";
import { heavyOf, holdSync, slotNames } from "../src/heavy.mjs";
import { buildState } from "../src/items.mjs";
import { tryLock } from "../src/lock.mjs";
import { parseProfile, profileDefects, profileRefusal, useProfile } from "../src/profile.mjs";
import { rec } from "./fixtures.mjs";
import { commitIn, lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, remoteLog, setup, storeDir } from "./helpers.mjs";

const agent = { tiers: ["fast", "standard", "deep"], efforts: ["low", "medium", "high"], models: { fast: "m-fast", standard: "m-std", deep: "m-deep", default: "m-def" }, rules: null, configured: true };
const project = () => ({ agent, gate: ["full gate"], precheck: ["full precheck"], sets: { light: { gate: ["light gate"] }, none: { gate: [], precheck: [] } } });
const profile = (json, p = project()) => parseProfile("config/machines/m.json", json, p);
const t = (n, fm) => rec(`DEMO-000${n}`, { kind: "task", title: `t${n}`, state: "open", tier: "standard", ...fm });
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lk-profile-")));

test("a profile is checked against the project's tiers and sets, and refuses unknown keys", () => {
  assert.deepEqual(profile({}), { tiers: null, roles: null, provides: [], lanes: null, heavy: null, heavySlots: 1, minFreeMemMb: null, env: {}, set: "full", bundle: { after: [] }, whenIdle: null });
  assert.deepEqual(profile({ bundle: { after: ["true"] } }).bundle, { after: ["true"] });
  assert.throws(() => profile({ bundle: { before: [] } }), /bundle/);
  assert.throws(() => profile({ tiers: ["huge"] }), /"tiers" names huge, which is not one of fast, standard, deep/);
  assert.throws(() => profile({ set: "quick" }), /"set" is "quick", which is not full or one of the project's sets \(light, none\)/);
  assert.throws(() => profile({ lanes: 0 }), /"lanes" must be an integer >= 1/);
  assert.throws(() => profile({ heavySlots: 1.5 }), /"heavySlots"/);
  assert.throws(() => profile({ env: { "A B": "x" } }), /"env.A B"/);
  assert.throws(() => profile({ env: { A: 1 } }), /"env.A"/);
  assert.throws(() => profile({ maxLanes: 2 }), /unknown key "maxLanes"/);
});

test("a profile names the tiers and roles a machine takes by itself", () => {
  const light = profile({ tiers: ["fast", "standard"], roles: ["build"] });
  const config = { idPrefix: "DEMO", agent };
  assert.equal(profileRefusal(config, null, t(1, { tier: "deep" })), null);
  assert.match(profileRefusal(config, light, t(1, { tier: "deep" })), /takes tiers fast, standard, not deep/);
  assert.match(profileRefusal(config, light, t(1, { tier: undefined })), /not deep/);
  assert.match(profileRefusal(config, light, t(1, { role: "review" })), /takes roles build, not review/);
  assert.match(profileRefusal(config, light, t(1, { stamp: "[review @ high]" })), /not review/);
  assert.equal(profileRefusal(config, light, t(1, { role: "build" })), null);
  assert.equal(profileRefusal(config, light, t(1)), null);
  const state = buildState({ config, counters: {}, gaps: new Map(), problems: [] }, [t(1, { tier: "deep" }), t(2), t(3, { tier: "fast", role: "review" })]);
  assert.deepEqual(takeableTasks(state, undefined, "deep").map((r) => r.stem), ["DEMO-0001", "DEMO-0002", "DEMO-0003"]);
  assert.deepEqual(takeableTasks(state, undefined, "deep", light).map((r) => r.stem), ["DEMO-0002"]);
});

test("the profile of this machine wins over the machine file and picks the check set", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "config/machines"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config/machines/m.json"), JSON.stringify({ lanes: 3, heavy: ["npm test"], heavySlots: 2, minFreeMemMb: 4000, env: { DEMO_OPTS: "x" }, set: "light" }));
  const machine = () => ({ machine: "m", maxActiveLanes: 1, runner: { heavy: [], minFreeMemMb: 1500 } });
  const m = machine();
  const p = project();
  const env = {};
  useProfile(m, p, dir, env);
  assert.deepEqual([m.maxActiveLanes, m.runner.heavy, m.runner.minFreeMemMb], [3, ["npm test"], 4000]);
  assert.deepEqual(env, { DEMO_OPTS: "x" });
  assert.deepEqual([p.checkSet, p.gate, p.precheck], ["light", ["light gate"], ["full precheck"]]);
  assert.deepEqual(slotNames(heavyOf({ home: dir, actor: "m:a", machine: m }).slots), ["heavy", "heavy-2"]);

  const other = { ...machine(), machine: "other" };
  const q = project();
  assert.equal(useProfile(other, q, dir, env), null);
  assert.deepEqual([other.maxActiveLanes, q.checkSet, q.gate], [1, "full", ["full gate"]]);
});

test("a profile's whenIdle.gaps replaces the project's rule on that machine, and max 0 turns the idle gap work off", () => {
  const gaps = { severities: ["blocking", "deferred", "watch"] };
  const withGaps = () => ({ ...project(), gaps, run: { maxTurns: 9, whenIdle: { gaps: { max: 2, severity: ["blocking"], paths: ["src"], tier: null } } } });
  assert.deepEqual(profile({ whenIdle: { gaps: { max: 1, paths: ["lib"], tier: "fast" } } }, withGaps()).whenIdle, { gaps: { max: 1, severity: ["blocking", "deferred", "watch"], paths: ["lib"], tier: "fast" } });
  assert.equal(profile({ whenIdle: { gaps: { max: 0 } } }).whenIdle.gaps.max, 0, "max 0 needs no gap register");
  assert.throws(() => profile({ whenIdle: { gaps: { max: 1 } } }), /"whenIdle.gaps" needs a "gaps" register/);
  for (const [json, message] of [
    [{ gaps: {} }, /"whenIdle.gaps.max" is required/],
    [{ gaps: { max: -1 } }, /"whenIdle.gaps.max" must be an integer >= 0/],
    [{ gaps: { max: 1, severity: ["urgent"] } }, /"whenIdle.gaps.severity" names urgent, which is not in "gaps.severities"/],
    [{ gaps: { max: 1, tier: "huge" } }, /"whenIdle.gaps.tier" names huge, which is not in "agent.tiers"/],
    [{ gaps: { max: 1, paths: ["../out"] } }, /"whenIdle.gaps.paths" are paths inside the project/],
    [{ tasks: {} }, /unknown key "whenIdle.tasks"/],
  ]) {
    assert.throws(() => profile({ whenIdle: json }, withGaps()), message, JSON.stringify(json));
  }

  const dir = tmp();
  fs.mkdirSync(path.join(dir, "config/machines"), { recursive: true });
  const use = (json) => {
    fs.writeFileSync(path.join(dir, "config/machines/m.json"), JSON.stringify(json));
    const p = withGaps();
    useProfile({ machine: "m", maxActiveLanes: 1, runner: { heavy: [], minFreeMemMb: 1500 } }, p, dir, {});
    return p.run;
  };
  assert.deepEqual(use({ whenIdle: { gaps: { max: 3, severity: ["watch"] } } }), { maxTurns: 9, whenIdle: { gaps: { max: 3, severity: ["watch"], paths: [], tier: null } } });
  assert.deepEqual(use({ whenIdle: { gaps: { max: 0 } } }), { maxTurns: 9, whenIdle: null });
  assert.deepEqual(use({ lanes: 2 }), withGaps().run, "without whenIdle the project's rule stays");
});

test("a second heavy slot runs a heavy command while the first is held", () => {
  const home = tmp();
  const first = tryLock(home, "heavy", { actor: "m:a", command: "npm test", since: "now" });
  const held = holdSync({ home, actor: "m:b", prefixes: ["npm"], slots: 2 }, "npm test");
  assert.equal(fs.existsSync(path.join(home, "locks", "heavy-2")), true);
  assert.match(held.env.LANEKIT_EXCLUSIVE_HELD, /heavy/);
  held.release();
  first.release();
  assert.equal(fs.existsSync(path.join(home, "locks", "heavy-2")), false);
});

test("lk check reports a profile that cannot be read", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "config/machines"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config/machines/a.json"), JSON.stringify({ set: "light" }));
  fs.writeFileSync(path.join(dir, "config/machines/b.json"), JSON.stringify({ set: "gone" }));
  const defects = profileDefects(dir, project());
  assert.equal(defects.length, 1);
  assert.match(defects[0], /^config\/machines\/b\.json: "set" is "gone"/);
});

test("a light profile refuses a deep task, runs the light set, passes its environment and does not land", () => {
  const env = setup();
  projectRepo(env, {
    agent: { models: agent.models },
    gate: ["echo full >> gate.log"],
    precheck: ["echo full > precheck.log"],
    sets: { light: { precheck: ["echo light $DEMO_OPTS > precheck.log"] } },
  });
  const lane = makeLane(env, "a");
  assert.equal(lkOk(env, ["config", "set", "--machine", "m", "tiers", '["fast","standard"]']), "set tiers");
  lkOk(env, ["config", "set", "--machine", "m", "set", "light"]);
  lkOk(env, ["config", "set", "--machine", "m", "env.DEMO_OPTS", "from-profile"]);
  assert.equal(remoteLog(env)[0], "config: set m env.DEMO_OPTS (tester)");
  assert.equal(lkOk(env, ["config", "get", "--machine", "m", "set"]), '"light"');
  assert.match(lk(env, ["config", "set", "--machine", "m", "set", "quick"]).stderr, /not full or one of the project's sets \(light\)/);
  assert.equal(lk(env, ["config", "get", "--machine", "other"]).status, 1);

  const deep = lkOk(env, ["new", "task", "--title", "hard", "--tier", "deep", "--priority", "10"]);
  assert.equal(lkIn(env, lane, ["next", "--take", "--max-tier", "deep"]).status, 3);
  assert.match(fs.readFileSync(path.join(storeDir(env), "items", `${deep}.md`), "utf8"), /^state: open$/m);
  const easy = lkOk(env, ["new", "task", "--title", "easy", "--tier", "standard"]);
  assert.equal(lkOkIn(env, lane, ["next", "--take", "--max-tier", "deep"]), `${easy}:-:m-std`);

  lkOkIn(env, lane, ["precheck"]);
  assert.equal(fs.readFileSync(path.join(lane, "precheck.log"), "utf8"), "light from-profile\n");
  fs.rmSync(path.join(lane, "precheck.log"));
  commitIn(lane, "work.txt");
  const landed = lkIn(env, lane, ["land"]);
  assert.equal(landed.status, 2);
  assert.match(landed.stderr, /profile runs the light set, and lk land needs the full gate/);

  lkOk(env, ["config", "set", "--machine", "m", "set", "--unset"]);
  lkOkIn(env, lane, ["precheck"]);
  assert.equal(fs.readFileSync(path.join(lane, "precheck.log"), "utf8"), "full\n");
  assert.equal(lkOk(env, ["check"]).split("\n")[0], "ok");
});
