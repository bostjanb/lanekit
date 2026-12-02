import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadProject } from "../src/config.mjs";
import { idleGapCandidates } from "../src/idle-work.mjs";
import { lk, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const n4 = (n) => `DEMO-${String(n).padStart(4, "0")}`;
const RULE = { max: 2, severity: ["blocking", "deferred"], paths: ["src"] };

function gap(env, id, sev, surface) {
  const dir = path.join(env.proj, "docs", "gaps");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.md`), `---\nid: ${id}\nsev: ${sev}\nsurface: [${surface}]\nverified: 2026-11-01\n---\n\n## Gap\n\nGap ${id} is open. More text.\n\n## Safe to do anyway\n\nAnything.\n\n## Closed by\n\nA fix.\n`);
}

function world({ rule = RULE, run = {}, agent, tasks = 0 } = {}) {
  const env = setup({ gaps: true });
  gap(env, "GAP-0001", "blocking", "src/a.js");
  gap(env, "GAP-0002", "deferred", "src/b.js");
  gap(env, "GAP-0003", "watch", "src/c.js");
  gap(env, "GAP-0004", "blocking", "docs/x.md");
  gap(env, "GAP-0005", "blocking", "src/busy/y.js");
  gap(env, "GAP-0006", "blocking", "decision:client");
  gap(env, "GAP-0007", "deferred", "src/d.js");
  projectRepo(env, { run: { models: { default: "m1" }, ...(rule ? { whenIdle: { gaps: rule } } : {}), ...run }, ...(agent ? { agent } : {}) });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lane = makeLane(env, "s", ["--kind", "server"]);
  const busy = lkOk(env, ["new", "task", "--title", "busy work", "--paths", "src/busy"]);
  lkOk(env, ["claim", busy, "--as", "laptop:a"]);
  for (let i = 0; i < tasks; i++) lkOk(env, ["new", "task", "--title", `real ${i + 1}`, "--lane", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  const steps = Array.from({ length: 4 }, (_, i) => ({ commit: [{ file: `f${i}.txt` }], outcome: { status: "done", summary: "ok" } }));
  fs.writeFileSync(scenario, JSON.stringify({ steps }));
  process.env.FAKE_SCENARIO = scenario;
  return { env, lane, scenario };
}

const tick = (w) => lkOkIn(w.env, w.lane, ["run", "--once"]);
const item = (w, id) => fs.readFileSync(path.join(storeDir(w.env), "items", `${id}.md`), "utf8");
const ids = (w) => fs.readdirSync(path.join(storeDir(w.env), "items")).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)).sort();
const prompts = (w) => fs.readFileSync(`${w.scenario}.calls`, "utf8").trim().split("\n").map((l) => JSON.parse(l).prompt);

test("with nothing eligible the runner makes one gap task by the rule, claims it and runs it like any task", () => {
  const w = world({ tasks: 1 });
  assert.match(tick(w), new RegExp(`tick: finished ${n4(2)}$`), "a real eligible task goes first");
  assert.deepEqual(ids(w), [n4(1), n4(2)]);
  assert.match(tick(w), new RegExp(`tick: finished ${n4(3)}$`));
  const text = item(w, n4(3));
  assert.match(text, /^title: Close up to 2 gaps$/m);
  assert.match(text, /^handle: when-idle-gaps$/m);
  assert.match(text, /^lane: server$/m);
  assert.match(text, /^paths: \[src\/a\.js, src\/b\.js\]$/m);
  assert.match(text, /^closes: \[GAP-0001, GAP-0002\]$/m);
  assert.match(text, /^state: review$/m);
  assert.match(text, /^claimed_by: m:s$/m);
  assert.match(text, /Open gaps of severity blocking, deferred whose surface lies under src and does not overlap the paths of any claimed or review task/);
  assert.match(text, /^- GAP-0001 \(blocking\): Gap GAP-0001 is open\. Surface: src\/a\.js\.$/m);
  for (const other of ["GAP-0003", "GAP-0004", "GAP-0005", "GAP-0006", "GAP-0007"]) assert.doesNotMatch(text, new RegExp(`- ${other} `), other);
  assert.match(prompts(w)[1], /Close up to 2 gaps/, "the agent gets the brief as the item");
  assert.equal(tick(w), "tick: idle", "at most one such task open per lane, also while it is in review");
  assert.deepEqual(ids(w), [n4(1), n4(2), n4(3)]);
  const checked = lk(w.env, ["check"]);
  assert.doesNotMatch(checked.stdout + checked.stderr, /DEMO-0003/, "lk check finds nothing wrong with the made task");
});

test("the gap task counts in maxTasksPerDay, and none is made when the limit is reached", () => {
  const w = world({ tasks: 1, run: { maxTasksPerDay: 1 } });
  assert.match(tick(w), new RegExp(`tick: finished ${n4(2)}$`));
  assert.match(tick(w), /^tick: idle \(maxTasksPerDay 1 reached; the next task starts on \d{4}-\d\d-\d\d\)$/);
  assert.deepEqual(ids(w), [n4(1), n4(2)]);
});

test("no task is made when the rule selects no gap, when the tier has no model, or without whenIdle", () => {
  for (const opts of [{ rule: { max: 1, severity: ["watch"], paths: ["docs"] } }, { rule: { ...RULE, tier: "deep" }, agent: { models: { fast: "m1" } } }, { rule: null }]) {
    const w = world(opts);
    assert.equal(tick(w), "tick: idle");
    assert.deepEqual(ids(w), [n4(1)], JSON.stringify(opts));
  }
});

test("the gap task carries the configured tier and runs on its model", () => {
  const w = world({ rule: { max: 1, paths: ["src"], tier: "deep" }, agent: { models: { deep: "big" } } });
  assert.match(tick(w), new RegExp(`tick: finished ${n4(2)}$`));
  assert.match(item(w, n4(2)), /^tier: deep$/m);
  assert.match(item(w, n4(2)), /^closes: \[GAP-0001\]$/m, "severity defaults to all, max 1");
  const argv = JSON.parse(fs.readFileSync(`${w.scenario}.calls`, "utf8").split("\n")[0]).argv;
  assert.equal(argv[argv.indexOf("--model") + 1], "big");
});

test("a machine profile's whenIdle.gaps replaces the project's rule, and max 0 makes no gap task", () => {
  const off = world();
  lkOk(off.env, ["config", "set", "--machine", "m", "whenIdle.gaps.max", "0"]);
  assert.equal(tick(off), "tick: idle", "the project's rule is off on this machine");
  assert.deepEqual(ids(off), [n4(1)]);

  const on = world({ rule: null });
  lkOk(on.env, ["config", "set", "--machine", "m", "whenIdle", '{"gaps":{"max":1,"severity":["deferred"],"paths":["src"]}}']);
  assert.match(tick(on), new RegExp(`tick: finished ${n4(2)}$`), "the profile's rule works without a project rule");
  assert.match(item(on, n4(2)), /^closes: \[GAP-0002\]$/m);
  const bad = lk(on.env, ["config", "set", "--machine", "m", "whenIdle.gaps.tier", "huge"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /"whenIdle.gaps.tier" names huge, which is not in "agent.tiers"/);
});

test("run.whenIdle is validated against the gap register and the tiers", () => {
  const env = setup({ gaps: true });
  projectRepo(env);
  const write = (json) => fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, ...json }));
  for (const [json, message] of [
    [{ gaps: undefined, run: { whenIdle: { gaps: { max: 1 } } } }, /"run.whenIdle.gaps" needs a "gaps" register/],
    [{ run: { whenIdle: { gaps: {} } } }, /"run.whenIdle.gaps.max" is required/],
    [{ run: { whenIdle: { gaps: { max: 0 } } } }, /"run.whenIdle.gaps.max" must be an integer >= 1/],
    [{ run: { whenIdle: { gaps: { max: 1, severity: ["urgent"] } } } }, /names urgent, which is not in "gaps.severities"/],
    [{ run: { whenIdle: { gaps: { max: 1, tier: "huge" } } } }, /"run.whenIdle.gaps.tier" names huge, which is not in "agent.tiers"/],
    [{ run: { whenIdle: { gaps: { max: 1, paths: ["../out"] } } } }, /"run.whenIdle.gaps.paths" are paths inside the project/],
    [{ run: { whenIdle: { tasks: {} } } }, /unknown key "run.whenIdle.tasks"/],
  ]) {
    write(json);
    const r = lk(env, ["status"]);
    assert.equal(r.status, 1, JSON.stringify(json));
    assert.match(r.stderr, message);
  }
});

test("without a main checkout the rule reads the register from origin/<landBranch> of a lane", () => {
  const w = world();
  const empty = fs.mkdtempSync(path.join(w.env.root, "ws-"));
  const project = { ...loadProject(w.env.proj, w.env.proj), root: empty, checkout: null, workspace: empty };
  fs.rmSync(path.join(w.lane, "docs", "gaps", "GAP-0002.md"));
  const keep = process.env.LANEKIT_MACHINE;
  process.env.LANEKIT_MACHINE = w.env.machine;
  try {
    assert.deepEqual(idleGapCandidates(project, { records: [] }, { ...RULE, severity: ["blocking", "deferred"] }).map((g) => g.id), ["GAP-0001", "GAP-0005", "GAP-0002", "GAP-0007"]);
  } finally {
    if (keep === undefined) delete process.env.LANEKIT_MACHINE;
    else process.env.LANEKIT_MACHINE = keep;
  }
});
