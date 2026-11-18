import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../src/config.mjs";
import { buildState, findDefects } from "../src/items.mjs";
import { legacyStamps } from "../src/hygiene.mjs";
import { sizeClass, weights } from "../src/progress.mjs";
import { legacyStamp, resolveModel } from "../src/tiers.mjs";
import { rec } from "./fixtures.mjs";
import { lk, lkOk, setup } from "./helpers.mjs";

function projectDir(json) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-cfg-"));
  fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify(json));
  return dir;
}
const valid = { project: "demo", idPrefix: "DEMO", store: { remote: "/x.git" } };
const task = (id, fm = {}) => rec(id, { kind: "task", title: id, state: "open", ...fm });
const stateOf = (records, config = { idPrefix: "DEMO" }) => buildState({ config, counters: { DEMO: 99 }, gaps: new Map(), problems: [] }, records);
const agent = (extra) => ({ tiers: ["fast", "standard", "deep"], efforts: ["low", "medium", "high"], models: {}, rules: null, configured: true, ...extra });
const withAgent = (a, rest = {}) => ({ idPrefix: "DEMO", agent: agent(a), ...rest });
const setProject = (env, extra) => fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, ...extra }));

test("agent config has defaults and rejects what cannot work", () => {
  const cfg = loadProject(projectDir(valid), "/");
  assert.deepEqual(cfg.agent, { tiers: ["fast", "standard", "deep"], efforts: ["low", "medium", "high"], models: {}, rules: null, configured: false });
  const set = loadProject(projectDir({ ...valid, agent: { tiers: ["a", "b"], efforts: ["x"], models: { b: "m", default: "d" }, rules: "docs/rules.md" } }), "/");
  assert.deepEqual(set.agent, { tiers: ["a", "b"], efforts: ["x"], models: { b: "m", default: "d" }, rules: "docs/rules.md", configured: true });
  const bad = [
    [{ colour: 1 }, /unknown key "agent.colour"/],
    [{ tiers: [] }, /"agent.tiers" must be a non-empty list of distinct lowercase names/],
    [{ tiers: ["a", "a"] }, /"agent.tiers" must be a non-empty list of distinct lowercase names/],
    [{ efforts: ["High"] }, /"agent.efforts" must be a non-empty list of distinct lowercase names/],
    [{ models: { deep: "" } }, /"agent.models.deep" must be a non-empty string/],
    [{ models: { huge: "m" } }, /"agent.models.huge" is not in "agent.tiers"/],
    [{ rules: "../outside.md" }, /"agent.rules" must be a path inside the project/],
    [{ rules: "/etc/passwd" }, /"agent.rules" must be a path inside the project/],
  ];
  for (const [agentBlock, re] of bad) assert.throws(() => loadProject(projectDir({ ...valid, agent: agentBlock }), "/"), re);
});

test("check validates role, tier and effort against the configured lists", () => {
  const defects = (fm, config) => findDefects(stateOf([task("DEMO-0001", fm)], config)).map((d) => d.msg);
  assert.deepEqual(defects({ role: "build", tier: "deep", effort: "high" }), []);
  assert.deepEqual(defects({ tier: "huge" }), ["items/DEMO-0001.md: tier huge is not one of fast, standard, deep"]);
  assert.deepEqual(defects({ effort: "max" }), ["items/DEMO-0001.md: effort max is not one of low, medium, high"]);
  assert.deepEqual(defects({ role: "two words" }), ["items/DEMO-0001.md: role two words is not a single word"]);
  assert.deepEqual(defects({ tier: "huge" }, withAgent({ tiers: ["huge"] })), []);
  assert.deepEqual(defects({ result_red: "false" }), ["items/DEMO-0001.md: result_red false is not true"]);
});

test("a legacy stamp keeps parsing and check suggests the equivalent fields", () => {
  assert.deepEqual(legacyStamp(task("DEMO-0001", { stamp: "[deep @ high]" })), { role: "deep", effort: "high" });
  assert.equal(legacyStamp(task("DEMO-0001", { stamp: "big" })), null);
  const state = stateOf([task("DEMO-0001", { stamp: "[assay @ high]" }), task("DEMO-0002", { stamp: "[assay @ high]", role: "assay", effort: "high" }), task("DEMO-0003", { stamp: "[x @ odd]" }), task("DEMO-0004", { stamp: "plain" })]);
  assert.deepEqual(legacyStamps(state), ['DEMO-0001 has the legacy stamp "[assay @ high]": set role=assay effort=high', 'DEMO-0003 has the legacy stamp "[x @ odd]": set role=x']);
  const env = setup();
  lkOk(env, ["new", "task", "--title", "t", "--stamp", "[assay @ high]"]);
  assert.match(lkOk(env, ["check"]), /^warning: DEMO-0001 has the legacy stamp "\[assay @ high\]": set role=assay effort=high$/m);
  assert.equal(JSON.parse(lkOk(env, ["check", "--json"])).ok, true);
});

test("lk new takes role, tier and effort, and rejects a tier outside the list", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "t", "--role", "build", "--tier", "deep", "--effort", "high"]);
  const fm = JSON.parse(lkOk(env, ["show", id, "--json"])).frontmatter;
  assert.deepEqual([fm.role, fm.tier, fm.effort], ["build", "deep", "high"]);
  const r = lk(env, ["new", "task", "--title", "t", "--tier", "huge"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /tier huge is not one of fast, standard, deep/);
});

test("the model comes from the tier through agent.models; an unmapped tier has no model and says why", () => {
  const config = withAgent({ models: { fast: "mf", deep: "md", default: "mdef" } }, { run: { models: { assay: "legacy", default: "legacy-default" } } });
  assert.deepEqual(resolveModel(config, task("DEMO-0001", { tier: "deep", role: "assay" })), { model: "md", why: null });
  const none = resolveModel(withAgent({ models: { fast: "mf" } }), task("DEMO-0001", { tier: "deep" }));
  assert.deepEqual(none, { model: null, why: "no model for tier deep" });
  assert.equal(resolveModel(config, task("DEMO-0001", { stamp: "[assay @ high]" })).model, "legacy");
  assert.equal(resolveModel(config, task("DEMO-0001", { role: "assay" })).model, "legacy");
  assert.equal(resolveModel(config, task("DEMO-0001", { stamp: "[other @ high]" })).model, "legacy-default");
  assert.equal(resolveModel(withAgent({ models: { default: "mdef" } }, { run: { models: {} } }), task("DEMO-0001")).model, "mdef");
  assert.deepEqual(resolveModel(withAgent({}, { run: { models: {} } }), task("DEMO-0001", { stamp: "[x @ low]" })), { model: null, why: "no model for stamp [x @ low] and no default" });
});

test("claim --tier refuses a task that needs a stronger tier and names both", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "hard", "--tier", "deep"]);
  lkOk(env, ["new", "task", "--title", "easy", "--tier", "fast"]);
  lkOk(env, ["new", "task", "--title", "plain"]);
  const refused = lk(env, ["claim", "DEMO-0001", "--tier", "standard"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /DEMO-0001 needs tier deep; this session is tier standard/);
  assert.match(lkOk(env, ["show", "DEMO-0001"]), /^state: open$/m);
  const unknown = lk(env, ["claim", "DEMO-0001", "--tier", "huge"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /--tier huge is not one of fast, standard, deep/);

  assert.match(lkOk(env, ["claim", "DEMO-0002", "--tier", "standard"]), /claimed DEMO-0002/);
  assert.match(lkOk(env, ["claim", "DEMO-0003", "--tier", "fast"]), /claimed DEMO-0003/);
  assert.match(lkOk(env, ["claim", "DEMO-0001", "--tier", "deep"]), /claimed DEMO-0001/);
});

test("without --tier there is no tier check", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "hard", "--tier", "deep"]);
  assert.match(lkOk(env, ["claim", "DEMO-0001"]), /claimed DEMO-0001/);
});

test("start without an id skips tasks stronger than the session tier", async () => {
  const { pickTask } = await import("../src/commands/claim.mjs");
  const state = stateOf([task("DEMO-0001", { tier: "deep", priority: "1" }), task("DEMO-0002", { tier: "standard", priority: "2" })]);
  assert.equal(pickTask(state, null, undefined, false, "standard").stem, "DEMO-0002");
  assert.equal(pickTask(state, null, undefined, false, "deep").stem, "DEMO-0001");
  assert.equal(pickTask(state, null, undefined, false, undefined).stem, "DEMO-0001");
  assert.throws(() => pickTask(state, null, undefined, false, "fast"), /no eligible tasks for tier fast/);
});

test("next shows the tier and its JSON carries role, tier and effort", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "a", "--tier", "deep", "--role", "build", "--effort", "low"]);
  assert.match(lkOk(env, ["next"]), /^DEMO-0001  p50  stamp=-  tier=deep  paths=-  a$/);
  const [t] = JSON.parse(lkOk(env, ["next", "--json"]));
  assert.deepEqual([t.role, t.tier, t.effort], ["build", "deep", "low"]);
});

test("derived weights calibrate by role/tier when present, else by the legacy stamp", () => {
  const timed = (n, fm) => task(`DEMO-${100 + n}`, { state: "landed", claimed_at: "2026-06-01T00:00:00.000Z", landed_at: `2026-06-01T0${n}:00:00.000Z`, ...fm });
  const state = stateOf([
    timed(1, { role: "build", tier: "fast", stamp: "same" }),
    timed(2, { role: "build", tier: "fast", stamp: "other" }),
    timed(3, { role: "build", tier: "fast" }),
    task("DEMO-0001", { role: "build", tier: "fast", stamp: "unrelated" }),
    task("DEMO-0002", { stamp: "same" }),
  ]);
  assert.equal(sizeClass(state.byId.get("DEMO-0001")), "build/fast");
  assert.equal(sizeClass(state.byId.get("DEMO-0002")), "same");
  assert.equal(weights(state).get("DEMO-0001").source, "calibrated");
  assert.equal(weights(state).get("DEMO-0002").source, "default");
});

test("the dashboard shows the tier in Next up and flags a task the runner cannot start", () => {
  const env = setup();
  setProject(env, { run: { models: {} }, agent: { models: { fast: "mf" } } });
  lkOk(env, ["new", "task", "--title", "easy", "--tier", "fast", "--lane", "server"]);
  lkOk(env, ["new", "task", "--title", "hard", "--tier", "deep", "--lane", "server"]);
  const text = lkOk(env, []);
  assert.match(text, /easy\s+DEMO-0001  fast\n/);
  assert.match(text, /hard\s+DEMO-0002  deep  not startable by the runner: no model for tier deep/);
  const next = JSON.parse(lkOk(env, ["--json"])).nextUp;
  assert.deepEqual(next.map((n) => [n.tier, n.noModel]), [["fast", null], ["deep", "no model for tier deep"]]);
});

test("review_at is stamped when a task enters review and cleared when it is rejected", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "t"]);
  lkOk(env, ["claim", "DEMO-0001"]);
  lkOk(env, ["done", "DEMO-0001"]);
  const at = /^review_at: (.+)$/m.exec(lkOk(env, ["show", "DEMO-0001"]))[1];
  assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60000);
  lkOk(env, ["done", "DEMO-0001", "--landed"]);
  assert.equal(/^review_at: (.+)$/m.exec(lkOk(env, ["show", "DEMO-0001"]))[1], at);
  lkOk(env, ["new", "task", "--title", "u"]);
  lkOk(env, ["claim", "DEMO-0002"]);
  lkOk(env, ["done", "DEMO-0002"]);
  lkOk(env, ["reject", "DEMO-0002", "--note", "no"]);
  assert.doesNotMatch(lkOk(env, ["show", "DEMO-0002"]), /review_at/);
});
