import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { storeLockName } from "../src/bundle.mjs";
import { tryLock } from "../src/lock.mjs";
import { parseVmStat } from "../src/resources.mjs";
import { bundleRecorder, retried } from "../src/runner.mjs";
import { git, lk, lkIn, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, remoteLog, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lk.mjs");

function world({ steps = [], gate = [], run = {}, runner = {}, tasks = 1, extra = {}, reviewPrompt = false } = {}) {
  const env = setup();
  if (reviewPrompt) fs.writeFileSync(path.join(env.proj, "review.md"), "Review {id}. Findings so far: {findings}\nOutcome file: {outcome}\n");
  const origin = projectRepo(env, {
    gate,
    run: { models: { default: "m1" }, ...(reviewPrompt ? { reviewPrompt: "review.md", reviewModel: "m2" } : {}), ...run },
    ...extra,
  });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0, ...runner } });
  const lane = makeLane(env, "s", ["--kind", "server"]);
  for (let i = 0; i < tasks; i++) lkOk(env, ["new", "task", "--title", `work ${i + 1}`, "--lane", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  const w = { env, origin, lane, scenario, home: path.join(env.root, "home-a") };
  setSteps(w, steps);
  return w;
}

function setSteps(w, steps) {
  fs.writeFileSync(w.scenario, JSON.stringify({ steps }));
  fs.rmSync(`${w.scenario}.n`, { force: true });
  process.env.FAKE_SCENARIO = w.scenario;
}

function addSteps(w, steps) {
  const cur = JSON.parse(fs.readFileSync(w.scenario, "utf8"));
  fs.writeFileSync(w.scenario, JSON.stringify({ steps: [...cur.steps, ...steps] }));
}

const calls = (w) => (fs.existsSync(`${w.scenario}.calls`) ? fs.readFileSync(`${w.scenario}.calls`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const tick = (w, args = []) => lkOkIn(w.env, w.lane, ["run", "--once", ...args]);
const item = (w, id = "DEMO-0001") => fs.readFileSync(path.join(storeDir(w.env), "items", `${id}.md`), "utf8");
const state = (w, id = "DEMO-0001") => /^state: (.+)$/m.exec(item(w, id))[1];
const journalPath = (w) => path.join(w.home, "runs", "demo", "s.json");
const journal = (w) => JSON.parse(fs.readFileSync(journalPath(w), "utf8"));
const remoteRef = (w, ref) => git(w.origin, "rev-parse", "--verify", "-q", ref).trim();
const hasRemoteRef = (w, ref) => {
  try {
    return remoteRef(w, ref) !== "";
  } catch {
    return false;
  }
};
const laneClean = (w) => {
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), git(w.lane, "rev-parse", "origin/main").trim());
};
const within = async (spawned, ms = 15000) => {
  const timer = setTimeout(() => spawned.child.kill("SIGKILL"), ms);
  try {
    return await spawned.done;
  } finally {
    clearTimeout(timer);
  }
};
// One tick as a child of its own, killed after `ms`: a tick that would never end fails its test.
const tickWithin = async (w, ms = 60000) => {
  const r = await within(lkSpawn(w.env, w.lane, ["run", "--once"]), ms);
  assert.equal(r.status, 0, `${r.signal ?? ""}${r.stderr}${r.stdout}`);
  return r.stdout;
};
const runLog = (w) => fs.readFileSync(path.join(w.home, "runs", "demo", "s.log"), "utf8");
const done = { commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } };
const pass = { outcome: { verdict: "pass", findings: [] } };

test("happy path: implement, review, gate, publish to review/<id> and never to main", () => {
  const w = world({ steps: [done, pass], gate: ["test -f a.txt"], reviewPrompt: true });
  const mainBefore = remoteRef(w, "refs/heads/main");
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.match(item(w), /lane=s model=m1\+m2 sessions=[^ ]+,[^ ]+ turns=6 cost=\$0\.0200 verdict=pass gate=pass/);
  assert.equal(remoteRef(w, "refs/heads/main"), mainBefore);
  assert.notEqual(remoteRef(w, "refs/heads/review/DEMO-0001"), mainBefore);
  assert.equal(git(w.origin, "show", "refs/heads/review/DEMO-0001:a.txt"), "x\n");
  assert.equal(fs.existsSync(journalPath(w)), false);
  laneClean(w);
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.ok(c[0].argv.includes("--session-id") && c[1].argv.includes("--session-id"));
  assert.notEqual(c[0].argv.at(-1), c[1].argv.at(-1));
  assert.equal(c[0].argv[c[0].argv.indexOf("--model") + 1], "m1");
  assert.equal(c[1].argv[c[1].argv.indexOf("--model") + 1], "m2");
  assert.equal(fs.realpathSync(c[0].cwd), w.lane);
  assert.match(tick(w), /tick: idle/);
});

for (const phase of ["implement", "review", "gate"]) {
  test(`killed in ${phase}: the next tick continues, same session resumed, no second claim`, async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-gate-"));
    const hangGate = `if [ -f ${scratch}/go ]; then exit 0; fi; echo $$ > ${scratch}/gate.pid; sleep 60`;
    const w = world({ tasks: 2, reviewPrompt: true, gate: phase === "gate" ? [hangGate] : [] });
    const steps = { implement: [{ hang: true }, done, pass], review: [done, { hang: true }, pass], gate: [done, pass] }[phase];
    setSteps(w, steps);
    const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
    if (phase === "gate") await waitFor(() => fs.existsSync(`${scratch}/gate.pid`), "gate start");
    else await waitFor(() => fs.existsSync(`${w.scenario}.pid`), "agent hang");
    const before = calls(w);
    const sessionBefore = journal(w).sessionId;
    run.child.kill("SIGKILL");
    await run.done;
    for (const f of [`${w.scenario}.pid`, `${scratch}/gate.pid`]) {
      try {
        process.kill(Number(fs.readFileSync(f, "utf8")), "SIGKILL");
      } catch {}
    }
    fs.rmSync(`${w.scenario}.pid`, { force: true });
    assert.equal(state(w), "claimed");
    assert.equal(state(w, "DEMO-0002"), "open");
    fs.writeFileSync(`${scratch}/go`, "");
    assert.match(tick(w), /tick: finished DEMO-0001/);
    assert.equal(state(w), "review");
    assert.equal(state(w, "DEMO-0002"), "open");
    const after = calls(w);
    if (phase === "implement") {
      assert.equal(after.length, 3);
      const first = before[0].argv;
      assert.equal(first[first.indexOf("--session-id") + 1], sessionBefore);
      const second = after[1].argv;
      assert.equal(second[second.indexOf("--resume") + 1], sessionBefore);
    } else if (phase === "review") {
      assert.equal(after.length, 3);
      const hung = after[1].argv;
      const resumed = after[2].argv;
      assert.equal(hung[hung.indexOf("--session-id") + 1], sessionBefore);
      assert.equal(resumed[resumed.indexOf("--resume") + 1], sessionBefore);
    } else {
      assert.equal(after.length, 2);
      assert.equal(after.length, before.length);
    }
  });
}

test("a usage limit pauses the machine without counting an attempt, and resume continues", () => {
  const w = world({ steps: [{ exit: 1, error: "Claude usage limit reached" }, done] });
  assert.match(tick(w), /tick: stopped DEMO-0001 \(limit\)/);
  const control = JSON.parse(fs.readFileSync(path.join(storeDir(w.env), "control", "m.json"), "utf8"));
  assert.equal(control.reason, "limit");
  assert.ok(Date.parse(control.pausedUntil) > Date.now());
  assert.equal(journal(w).attempts, 0);
  assert.equal(state(w), "claimed");
  assert.match(tick(w), /tick: paused/);
  assert.equal(calls(w).length, 1);
  lkOk(w.env, ["resume"]);
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(calls(w).length, 2);
  assert.equal(state(w), "review");
});

test("a pause written by another machine stops this runner before it claims anything", () => {
  const w = world({ steps: [done] });
  const other = path.join(w.env.root, "other-machine.json");
  fs.writeFileSync(other, JSON.stringify({ machine: "other", actor: "other" }));
  const env2 = { ...w.env, machine: other };
  lkOk(env2, ["pause", "--machine", "m", "--reason", "maintenance"], "b");
  assert.match(tick(w), /tick: paused \(maintenance\)/);
  assert.equal(state(w), "open");
  assert.equal(calls(w).length, 0);
  lkOk(env2, ["resume", "--machine", "m"], "b");
  assert.match(tick(w), /tick: finished/);
  assert.equal(state(w), "review");
});

test("short of memory: the tick claims nothing", () => {
  const w = world({ steps: [done], runner: { minFreeMemMb: 100000000 } });
  assert.match(tick(w), /tick: resources/);
  assert.equal(state(w), "open");
  assert.equal(calls(w).length, 0);
});

test("free memory on macOS counts free, inactive, purgeable and speculative pages", () => {
  const out = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                                    1000.",
    "Pages active:                                  5000.",
    "Pages inactive:                                2000.",
    "Pages speculative:                              300.",
    "Pages wired down:                              4000.",
    "Pages purgeable:                                 40.",
  ].join("\n");
  assert.equal(parseVmStat(out), (3340 * 16384) / 1024 / 1024);
  assert.equal(parseVmStat("garbage"), null);
});

test("short of disk: the tick claims nothing", () => {
  const w = world({ steps: [done], runner: { minFreeDiskGb: 100000000 } });
  assert.match(tick(w), /tick: resources/);
  assert.equal(state(w), "open");
});

test("a re-planned item is parked on a wip ref and the lane is left clean", () => {
  const w = world({ steps: [{ commit: [{ file: "b.txt" }], exit: 1, error: "crashed" }], tasks: 1 });
  assert.match(tick(w), /tick: stopped/);
  fs.writeFileSync(path.join(w.lane, "scratch.txt"), "uncommitted\n");
  lkOk(w.env, ["set", "DEMO-0001", "state=dropped", "claimed_by="]);
  assert.match(tick(w), /tick: idle/);
  const ref = "refs/wip/m/s/DEMO-0001";
  assert.equal(git(w.origin, "show", `${ref}:b.txt`), "x\n");
  assert.equal(git(w.origin, "show", `${ref}:scratch.txt`), "uncommitted\n");
  assert.equal(fs.existsSync(journalPath(w)), false);
  laneClean(w);
  assert.equal(fs.existsSync(path.join(w.lane, "b.txt")), false);
});

test("a blocked outcome moves the item to needs-input with the question and parks the work", () => {
  const w = world({ steps: [{ commit: [{ file: "b.txt" }], outcome: { status: "blocked", question: "which database?" } }] });
  assert.match(tick(w), /tick: finished/);
  assert.equal(state(w), "needs-input");
  assert.match(item(w), /which database\?/);
  assert.match(item(w), /parked at refs\/wip\/m\/s\/DEMO-0001/);
  assert.ok(hasRemoteRef(w, "refs/wip/m/s/DEMO-0001"));
  assert.equal(fs.existsSync(journalPath(w)), false);
  laneClean(w);
});

test("attempts are bounded: the item is blocked after run.attempts failed runs", () => {
  const w = world({ steps: [{ exit: 2, error: "boom" }, { exit: 2, error: "boom" }], run: { attempts: 2 } });
  assert.match(tick(w), /tick: stopped/);
  assert.equal(state(w), "claimed");
  assert.equal(journal(w).attempts, 1);
  assert.match(tick(w), /tick: finished/);
  assert.equal(state(w), "needs-input");
  assert.match(item(w), /gave up after 2 attempts/);
  assert.equal(calls(w).length, 2);
  const second = calls(w)[1];
  assert.match(second.prompt, /the previous run failed: agent exited 2: boom/);
  assert.ok(second.argv.includes("--resume"));
});

test("done with no commits is a failed attempt, not a publish", () => {
  const w = world({ steps: [{ outcome: { status: "done" } }], run: { attempts: 3 } });
  assert.match(tick(w), /tick: stopped/);
  assert.equal(state(w), "claimed");
  assert.match(journal(w).lastError, /no commits/);
});

test("the review fix loop is bounded by reviewRounds and feeds findings back", () => {
  const fix = { outcome: { verdict: "fix", findings: ["handle empty input"] } };
  const w = world({
    reviewPrompt: true,
    run: { reviewRounds: 1 },
    steps: [done, fix, { commit: [{ file: "b.txt" }], outcome: { status: "done" } }, fix],
  });
  assert.match(tick(w), /tick: finished/);
  assert.equal(state(w), "needs-input");
  assert.match(item(w), /still failing after 1 fix round/);
  assert.match(item(w), /handle empty input/);
  const c = calls(w);
  assert.equal(c.length, 4);
  assert.match(c[2].prompt, /Fix these findings[\s\S]*handle empty input/);
  assert.notEqual(c[2].argv.at(-1), c[0].argv.at(-1));
  assert.ok(c[2].argv.includes("--session-id"));
  assert.equal(hasRemoteRef(w, "refs/heads/review/DEMO-0001"), false);
});

test("a failing gate feeds the command and its output to the next implement round", () => {
  const w = world({
    gate: ["test ! -f a.txt || { echo boom-output; exit 1; }"],
    run: { reviewRounds: 1 },
    steps: [done, { commit: [{ file: "b.txt" }], outcome: { status: "done" } }],
  });
  assert.match(tick(w), /tick: finished/);
  assert.equal(state(w), "needs-input");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /gate command failed: test ! -f a\.txt \|\| \{ echo boom-output; exit 1; \}\nboom-output/);
  assert.equal(hasRemoteRef(w, "refs/heads/review/DEMO-0001"), false);
});

test("a rebase conflict blocks the item naming the files, parks the work and aborts the rebase", () => {
  const other = (root) => `git clone -q ${path.join(root, "project.git")} ../other && cd ../other && echo theirs > a.txt && git add -A && git commit -qm theirs && git push -q origin main`;
  const w = world({ steps: [] });
  setSteps(w, [{ shell: other(w.env.root), commit: [{ file: "a.txt", text: "mine\n" }], outcome: { status: "done" } }]);
  const mainBefore = remoteRef(w, "refs/heads/main");
  assert.match(tick(w), /tick: finished/);
  assert.equal(state(w), "needs-input");
  assert.match(item(w), /conflicts in: a\.txt/);
  assert.ok(hasRemoteRef(w, "refs/wip/m/s/DEMO-0001"));
  assert.notEqual(remoteRef(w, "refs/heads/main"), mainBefore);
  assert.equal(git(w.origin, "show", "refs/heads/main:a.txt"), "theirs\n");
  assert.equal(hasRemoteRef(w, "refs/heads/review/DEMO-0001"), false);
  laneClean(w);
});

test("two ticks at once: the second does nothing and the first is untouched", async () => {
  const w = world({ steps: [{ hang: true }, done] });
  const first = lkSpawn(w.env, w.lane, ["run", "--once"]);
  await waitFor(() => fs.existsSync(`${w.scenario}.pid`), "agent hang");
  const second = await within(lkSpawn(w.env, w.lane, ["run", "--once"]));
  assert.equal(second.status, 0);
  assert.match(second.stdout, /tick: locked/);
  assert.equal(calls(w).length, 1);
  first.child.kill("SIGTERM");
  await within(first);
});

test("SIGTERM is forwarded to the agent, the journal is kept and the runner exits 0", async () => {
  const w = world({ steps: [{ hang: true }, done] });
  const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
  await waitFor(() => fs.existsSync(`${w.scenario}.pid`), "agent hang");
  const sessionId = journal(w).sessionId;
  run.child.kill("SIGTERM");
  const r = await within(run);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /stopped; the journal is kept/);
  assert.equal(fs.readFileSync(`${w.scenario}.sigterm`, "utf8"), "1");
  assert.equal(journal(w).sessionId, sessionId);
  assert.equal(state(w), "claimed");
  fs.rmSync(`${w.scenario}.pid`, { force: true });
  assert.match(tick(w), /tick: finished/);
  assert.equal(calls(w)[1].argv[calls(w)[1].argv.indexOf("--resume") + 1], sessionId);
});

test("a killed publish is finished by the next tick without a second run record", async () => {
  const w = world({ steps: [done] });
  tick(w);
  assert.equal(state(w), "review");
  fs.writeFileSync(journalPath(w), JSON.stringify({ ...journalTemplate(), id: "DEMO-0001", phase: "publish" }));
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(fs.existsSync(journalPath(w)), false);
  assert.equal((item(w).match(/## Run/g) ?? []).length, 1);
  assert.equal(calls(w).length, 1);
});

function journalTemplate() {
  return {
    sessionId: "00000000-0000-4000-8000-000000000000",
    sessionStarted: true,
    attempts: 0,
    round: 0,
    bodyHash: "x",
    base: "x",
    startedAt: "2026-01-01T00:00:00.000Z",
    lastError: null,
    bodyChanged: false,
    findings: [],
    turns: 0,
    cost: 0,
    sessions: [],
    models: [],
    verdict: null,
    gate: null,
  };
}

test("a changed item text prefixes the next prompt with a note", () => {
  const w = world({ steps: [{ exit: 1, error: "crashed" }, done] });
  tick(w);
  const file = path.join(storeDir(w.env), "items", "DEMO-0001.md");
  fs.appendFileSync(file, "\nNew requirement: also handle X.\n");
  tick(w);
  assert.match(calls(w)[1].prompt, /^Note: the item text changed/);
  assert.match(calls(w)[1].prompt, /also handle X/);
});

test("a task whose stamp maps to no model is not taken when there is no default", () => {
  const w = world({ steps: [done], run: { models: { deep: "o" } } });
  assert.match(tick(w), /tick: idle/);
  assert.equal(state(w), "open");
  assert.equal(calls(w).length, 0);
});

function published(extra = {}) {
  const w = world({ steps: [done], gate: ["test -f a.txt"], ...extra });
  tick(w);
  assert.equal(state(w), "review");
  return w;
}

test("accept lands the published work, marks it landed and deletes review/<id>", () => {
  const w = published();
  const dev = makeLane(w.env, "d");
  const out = lkOkIn(w.env, dev, ["accept", "DEMO-0001"]);
  assert.match(out, /landed \w+\.\.\w+ on main/);
  assert.equal(state(w), "landed");
  assert.equal(git(w.origin, "show", "refs/heads/main:a.txt"), "x\n");
  assert.equal(hasRemoteRef(w, "refs/heads/review/DEMO-0001"), false);
});

test("accept refuses an item that is not in review and a dirty lane", () => {
  const w = world({ steps: [] });
  const dev = makeLane(w.env, "d");
  const r = lkIn(w.env, dev, ["accept", "DEMO-0001"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /DEMO-0001 is open, not review/);
  const p = published();
  const dev2 = makeLane(p.env, "d");
  fs.writeFileSync(path.join(dev2, "dirty.txt"), "x");
  assert.equal(lkIn(p.env, dev2, ["accept", "DEMO-0001"]).status, 2);
  assert.equal(state(p), "review");
});

test("accept with a failing gate pushes nothing, leaves the item in review and resets the lane", () => {
  const w = published();
  const cfg = JSON.parse(fs.readFileSync(path.join(w.env.proj, "lanekit.json"), "utf8"));
  const dev = makeLane(w.env, "d");
  cfg.gate = ["false"];
  fs.writeFileSync(path.join(dev, "lanekit.json"), JSON.stringify(cfg));
  git(dev, "update-index", "--assume-unchanged", "lanekit.json");
  const mainBefore = remoteRef(w, "refs/heads/main");
  const r = lkIn(w.env, dev, ["accept", "DEMO-0001"]);
  assert.equal(r.status, 2);
  assert.equal(git(dev, "rev-parse", "HEAD").trim(), git(dev, "rev-parse", "origin/main").trim());
  assert.equal(remoteRef(w, "refs/heads/main"), mainBefore);
  assert.equal(state(w), "review");
  assert.ok(hasRemoteRef(w, "refs/heads/review/DEMO-0001"));
});

test("reject reopens the item with the note, keeps the work under wip/rejected and deletes review/<id>", () => {
  const w = published();
  const sha = remoteRef(w, "refs/heads/review/DEMO-0001");
  assert.equal(lk(w.env, ["reject", "DEMO-0001"]).status, 1);
  lkOk(w.env, ["reject", "DEMO-0001", "--note", "wrong approach"]);
  assert.equal(state(w), "open");
  assert.match(item(w), /wrong approach/);
  assert.doesNotMatch(item(w), /claimed_by/);
  assert.equal(hasRemoteRef(w, "refs/heads/review/DEMO-0001"), false);
  assert.equal(remoteRef(w, "refs/wip/rejected/DEMO-0001"), sha);
  assert.equal(lk(w.env, ["reject", "DEMO-0001", "--note", "again"]).status, 2);
});

test("pause and resume write control/<machine>.json and bare lk shows the pause and the journal phase", async () => {
  const w = world({ steps: [{ hang: true }] });
  const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
  await waitFor(() => fs.existsSync(`${w.scenario}.pid`), "agent hang");
  lkOk(w.env, ["pause", "--reason", "deploy window"]);
  const control = JSON.parse(fs.readFileSync(path.join(storeDir(w.env), "control", "m.json"), "utf8"));
  assert.deepEqual(control, { pausedUntil: null, reason: "deploy window" });
  const bare = lkOk(w.env, []);
  assert.match(bare, /paused until resumed: deploy window/);
  assert.match(bare, /run s: implement DEMO-0001/);
  assert.equal(JSON.parse(lkOk(w.env, ["--json"])).runs[0].phase, "implement");
  lkOk(w.env, ["resume"]);
  assert.doesNotMatch(lkOk(w.env, []), /paused/);
  run.child.kill("SIGTERM");
  await run.done;
  assert.equal(lk(w.env, ["pause", "--until", "not-a-date"]).status, 1);
});

test("check and status ignore control/", () => {
  const env = setup();
  lkOk(env, ["pause", "--reason", "x"]);
  fs.writeFileSync(path.join(storeDir(env), "control", "garbage.md"), "---\nnot frontmatter at all\n");
  assert.equal(lk(env, ["check"]).status, 0, lk(env, ["check"]).stdout);
  assert.equal(lk(env, ["status"]).status, 0);
});

test("lk run in a lane needs a run block, and refuses a lane that does not exist", () => {
  const w = world({ steps: [] });
  const r = lk(w.env, ["run", "--once", "--lane", "nope"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no lane nope for demo/);
  const plain = setup();
  projectRepo(plain);
  const lane = makeLane(plain, "s", ["--kind", "server"]);
  const p = lkIn(plain, lane, ["run", "--once"]);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /"run" is required/);
});

test("the journal records the agent, and a journal of another agent is refused untouched", () => {
  const w = world({ steps: [{ exit: 1, error: "crashed" }, done] });
  tick(w);
  assert.equal(journal(w).agent, "claude-code");
  const other = { ...journal(w), agent: "other" };
  fs.writeFileSync(journalPath(w), JSON.stringify(other));
  const r = lkIn(w.env, w.lane, ["run", "--once"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /was written by agent other but the machine file selects claude-code/);
  assert.deepEqual(journal(w), other);
  assert.equal(calls(w).length, 1);
  assert.equal(state(w), "claimed");
});

test("a journal without an agent field is a Claude Code journal and is resumed", () => {
  const w = world({ steps: [{ exit: 1, error: "crashed" }, done] });
  tick(w);
  const { agent, ...old } = journal(w);
  assert.equal(agent, "claude-code");
  fs.writeFileSync(journalPath(w), JSON.stringify(old));
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(calls(w).length, 2);
});

test("an unknown runner.agent is a usage error that names the known agents", () => {
  const w = world({ steps: [done], runner: { agent: "nope" } });
  const r = lkIn(w.env, w.lane, ["run", "--once"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown agent "nope"; known agents: claude-code/);
  assert.equal(calls(w).length, 0);
});

test("the deprecated runner.claude still selects the binary", () => {
  const w = world({ steps: [done], runner: { bin: undefined, claude: FAKE } });
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(calls(w).length, 1);
});

test("a limit that states its reset time pauses until exactly that time", () => {
  const w = world({ steps: [{ exit: 1, error: "usage limit reached, resets 2099-01-02T03:04:05Z" }] });
  assert.match(tick(w), /tick: stopped DEMO-0001 \(limit\)/);
  const control = JSON.parse(fs.readFileSync(path.join(storeDir(w.env), "control", "m.json"), "utf8"));
  assert.equal(control.pausedUntil, "2099-01-02T03:04:05.000Z");
});

test("a resume that lost its session rotates to a new session and starts it", () => {
  const w = world({ steps: [{ exit: 1, error: "crashed" }, { exit: 1, error: "No conversation found with session ID x" }, done] });
  tick(w);
  const first = journal(w).sessionId;
  tick(w);
  const rotated = journal(w).sessionId;
  assert.notEqual(rotated, first);
  assert.equal(journal(w).sessionStarted, false);
  assert.match(tick(w), /tick: finished DEMO-0001/);
  const last = calls(w)[2].argv;
  assert.equal(last[last.indexOf("--session-id") + 1], rotated);
});

test("the runner picks the model from the tier through agent.models", () => {
  const w = world({ steps: [done], run: { models: {} }, extra: { agent: { models: { fast: "mf", deep: "md" } } } });
  lkOk(w.env, ["set", "DEMO-0001", "tier=deep"]);
  tick(w);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c[0].argv[c[0].argv.indexOf("--model") + 1], "md");
});

test("a task whose tier has no model is not started, and the reason is logged", () => {
  const w = world({ steps: [done], run: { models: { default: "m1" } }, extra: { agent: { models: { fast: "mf" } } } });
  lkOk(w.env, ["set", "DEMO-0001", "tier=deep"]);
  assert.match(tick(w), /tick: idle/);
  assert.equal(state(w), "open");
  assert.equal(calls(w).length, 0);
  assert.match(fs.readFileSync(path.join(w.home, "runs", "demo", "s.log"), "utf8"), /not starting DEMO-0001: no model for tier deep/);
});

test("an existing run.models key still selects the model of a task without a tier", () => {
  const w = world({ steps: [done], run: { models: { deep: "legacy" } }, extra: { agent: { models: { default: "unused" } } } });
  lkOk(w.env, ["set", "DEMO-0001", "stamp=[deep @ high]"]);
  tick(w);
  const c = calls(w);
  assert.equal(c[0].argv[c[0].argv.indexOf("--model") + 1], "legacy");
});

test("the runner stores the agent's result file on the item and its prompt names it", () => {
  const w = world({ steps: [{ ...done, result: "built: a.txt\nchecks: unit: 2/2\nquestions: Keep the flag?\n" }] });
  tick(w);
  assert.equal(state(w), "review");
  assert.match(calls(w)[0].prompt, /Result file: \S+s\.result/);
  assert.match(item(w), /## Result\n\nbuilt: a\.txt\nchecks: unit: 2\/2\nquestions: DEMO-0002 Keep the flag\?\n/);
  assert.match(item(w), /lane=s model=m1 .* gate=pass/);
  assert.match(item(w, "DEMO-0002"), /^waits_on: user$/m);
  assert.equal(fs.existsSync(path.join(w.home, "runs", "demo", "s.result")), false);
});

test("an invalid result file is a failed attempt and its error is fed to the next prompt", () => {
  const w = world({ steps: [{ ...done, result: "checks: all green\n" }, { outcome: done.outcome, result: "built: ok\n" }] });
  tick(w);
  assert.equal(state(w), "claimed");
  assert.match(journal(w).lastError, /the result file is invalid: .*checks entry/);
  tick(w);
  assert.equal(state(w), "review");
  assert.match(calls(w)[1].prompt, /the previous run failed: the result file is invalid/);
});

test("the runner runs precheck before publishing, records it, and feeds a failure back as the next prompt", () => {
  const w = world({ steps: [done, { commit: [{ file: "b.txt" }], outcome: done.outcome }], extra: { precheck: ["echo checking-{lane}", "test ! -f a.txt || test -f b.txt || { echo b.txt is missing; exit 1; }"] } });
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /Fix these findings from the last review:\n- precheck failed: test ! -f a\.txt \|\| test -f b\.txt \|\| \{ echo b\.txt is missing; exit 1; \}\nb\.txt is missing/);
  assert.doesNotMatch(c[1].prompt, /checking-s/);
  assert.match(item(w), /^precheck: passed \d{4}-\d\d-\d\dT\S+ [0-9a-f]{40}$/m);
  assert.equal(git(w.origin, "show", "refs/heads/review/DEMO-0001:b.txt"), "x\n");
});

test("precheck rounds are bounded at two, then the item needs input with the output attached", () => {
  const w = world({ steps: [done, { outcome: done.outcome }, { outcome: done.outcome }], extra: { precheck: ["test ! -f a.txt || { echo never-green; exit 1; }"] } });
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(calls(w).length, 3);
  assert.equal(state(w), "needs-input");
  assert.match(item(w), /## Question\n\nprecheck failed: test ! -f a\.txt \|\| \{ echo never-green; exit 1; \}\nnever-green\n\(gave up after 2 fix rounds\)/);
  assert.doesNotMatch(item(w), /^precheck:/m);
  assert.equal(hasRemoteRef(w, "refs/heads/review/DEMO-0001"), false);
});

test("a gate command of the runner that matches runner.heavy waits for the machine lock and logs it", async () => {
  const w = world({ steps: [done], gate: ["echo heavy-gate"], runner: { heavy: ["echo heavy"] } });
  const release = path.join(w.env.root, "release");
  const hold = lkSpawn(w.env, w.env.proj, ["exclusive", "--", "sh", "-c", `echo held > ${w.env.root}/held; while [ ! -e ${release} ]; do sleep 0.05; done`]);
  await waitFor(() => fs.existsSync(path.join(w.env.root, "held")), "holder");
  const waiter = lkSpawn(w.env, w.lane, ["run", "--once"]);
  let exited = false;
  waiter.child.on("exit", () => (exited = true));
  const log = path.join(w.home, "runs", "demo", "s.log");
  try {
    await waitFor(() => fs.existsSync(log) && /waiting for tester \(sh -c echo held/.test(fs.readFileSync(log, "utf8")), "the waiting line in the log");
    assert.equal(exited, false);
  } finally {
    fs.writeFileSync(release, "");
  }
  const r = await waiter.done;
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /tick: finished DEMO-0001/);
  await hold.done;
});

// The second rerun of this tick waits for the heavy slot: the tick is a child with a time limit,
// so a slot the first rerun did not release fails the test instead of holding the suite.
test("a precheck or gate command that fails on the base too is noted on the task and passed, without a fix round", { timeout: 90000 }, async () => {
  const w = world({ steps: [done], gate: ["echo gate-red; exit 1"], extra: { precheck: ["echo pre-red; exit 1"] } });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /^- \d{4}-\d\d-\d\d m:s: precheck command fails on the base [0-9a-f]{7} too, so it is not the task's and was passed: echo pre-red; exit 1$/m);
  assert.match(item(w), /^- \d{4}-\d\d-\d\d m:s: gate command fails on the base [0-9a-f]{7} too, so it is not the task's and was passed: echo gate-red; exit 1$/m);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: precheck echo pre-red; exit 1; echo gate-red; exit 1\)$/m);
  assert.equal(git(w.origin, "show", "refs/heads/review/DEMO-0001:a.txt"), "x\n");
  const log = fs.readFileSync(path.join(w.home, "runs", "demo", "s.log"), "utf8");
  assert.match(log, /gate alone echo gate-red; exit 1 -> 1/);
  assert.match(log, /gate on base [0-9a-f]{7} echo gate-red; exit 1 -> 1/);
  laneClean(w);
});

for (const what of ["gate", "precheck"]) {
  test(`a ${what} command red on the base to which the task adds a failure: the fix round names only the new one`, { timeout: 180000 }, async () => {
    const file = (...names) => `import test from "node:test";\n${names.map((n) => `test("${n}", () => { throw new Error("${n} says no"); });\n`).join("")}`;
    const line = "env -u NODE_TEST_CONTEXT node --test test/*.test.mjs";
    const w = world({
      steps: [
        { commit: [{ file: "test/some.test.mjs", text: file("old red", "new red") }], outcome: done.outcome },
        { commit: [{ file: "test/some.test.mjs", text: `${file("old red")}// fixed\n` }], outcome: done.outcome },
      ],
      ...(what === "gate" ? { gate: [line] } : { extra: { precheck: [line], bundle: {} } }),
    });
    fs.mkdirSync(path.join(w.env.proj, "test"));
    fs.writeFileSync(path.join(w.env.proj, "test", "some.test.mjs"), file("old red"));
    git(w.env.proj, "add", "-A");
    git(w.env.proj, "commit", "-q", "-m", "a test that is red");
    git(w.env.proj, "push", "-q", "origin", "main");
    assert.match(await tickWithin(w, 150000), /tick: finished DEMO-0001/);
    assert.equal(state(w), "review");
    const c = calls(w);
    assert.equal(c.length, 2);
    assert.ok(c[1].prompt.includes(`${what === "gate" ? "gate command" : "precheck"} failed: ${line}\nThe command is red on the base `), c[1].prompt);
    assert.match(c[1].prompt, /These failures are new with the task:\n- test\/some\.test\.mjs: new red\n/);
    assert.match(c[1].prompt, /new red says no/);
    assert.doesNotMatch(c[1].prompt, /old red/);
    // The fix leaves only what the base has: passed as before.
    assert.match(item(w), new RegExp(`gate=${what === "gate" ? "pass" : "off"}\\(red on base [0-9a-f]{7}: `));
    assert.match(runLog(w), new RegExp(`${what} command fails on the base [0-9a-f]{7} too, and the task adds 1 failure\\(s\\): test/some\\.test\\.mjs: new red`));
    laneClean(w);
  });
}

test("without a gate run a precheck red on the base too is still named in the gate result", () => {
  const w = world({ steps: [done], gate: ["true"], extra: { precheck: ["echo pre-red; exit 1"], bundle: {} } });
  assert.match(tick(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /gate=off\(red on base [0-9a-f]{7}: precheck echo pre-red; exit 1\)$/m);
  laneClean(w);
});

test("a gate command that fails only beside a heavy command of another lane passes on the lone rerun", async () => {
  const busy = path.join(os.tmpdir(), `lk-busy-${process.pid}-${Date.now()}`);
  fs.writeFileSync(busy, "");
  const w = world({ steps: [done], gate: [`test ! -e ${busy} || { echo busy-beside; exit 1; }`] });
  const release = path.join(w.env.root, "release");
  const hold = lkSpawn(w.env, w.env.proj, ["exclusive", "--", "sh", "-c", `echo held > ${w.env.root}/held; while [ ! -e ${release} ]; do sleep 0.05; done; rm -f ${busy}`]);
  await waitFor(() => fs.existsSync(path.join(w.env.root, "held")), "holder");
  const runner = lkSpawn(w.env, w.lane, ["run", "--once"]);
  const log = path.join(w.home, "runs", "demo", "s.log");
  try {
    await waitFor(() => fs.existsSync(log) && /waiting for tester \(sh -c echo held/.test(fs.readFileSync(log, "utf8")), "the lone rerun waiting for the lock");
    assert.match(fs.readFileSync(log, "utf8"), /gate failed: test ! -e .* running it again alone under the heavy lock/);
  } finally {
    fs.writeFileSync(release, "");
  }
  const r = await within(runner);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /tick: finished DEMO-0001/);
  await hold.done;
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /gate command passed when run again alone, after failing beside other work: test ! -e /);
  assert.doesNotMatch(item(w), /fails on the base/);
});

test("with two heavy slots the lone rerun waits for another lane's command on heavy-2 too", async () => {
  const busy = path.join(os.tmpdir(), `lk-busy2-${process.pid}-${Date.now()}`);
  fs.writeFileSync(busy, "");
  const w = world({ steps: [done], gate: [`test ! -e ${busy} || { echo busy-beside; exit 1; }`] });
  const machines = path.join(storeDir(w.env), "config", "machines");
  fs.mkdirSync(machines, { recursive: true });
  const file = path.join(machines, "m.json");
  fs.writeFileSync(file, JSON.stringify({ ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}), heavySlots: 2 }));
  const release = path.join(w.env.root, "release");
  const hold = lkSpawn(w.env, w.env.proj, ["exclusive", "--name", "heavy-2", "--", "sh", "-c", `echo held > ${w.env.root}/held; while [ ! -e ${release} ]; do sleep 0.05; done; rm -f ${busy}`]);
  await waitFor(() => fs.existsSync(path.join(w.env.root, "held")), "holder");
  const runner = lkSpawn(w.env, w.lane, ["run", "--once"]);
  const log = path.join(w.home, "runs", "demo", "s.log");
  try {
    await waitFor(() => fs.existsSync(log) && /waiting for tester \(sh -c echo held/.test(fs.readFileSync(log, "utf8")), "the lone rerun waiting for heavy-2");
  } finally {
    fs.writeFileSync(release, "");
  }
  const r = await within(runner);
  assert.equal(r.status, 0, r.stderr);
  await hold.done;
  assert.equal(state(w), "review");
  assert.match(item(w), /gate command passed when run again alone, after failing beside other work: test ! -e /);
  assert.doesNotMatch(item(w), /fails on the base/);
});

// A gate red on the task's commits that hangs on the base, so the runner can be stopped there,
// and that passes once `go` exists, holding there until `finish` exists.
function baseHangGate(scratch) {
  return `if [ -f ${scratch}/go ]; then echo $$ > ${scratch}/again.pid; while [ ! -f ${scratch}/finish ]; do sleep 0.05; done; exit 0; fi; if [ -f a.txt ]; then exit 1; fi; echo $$ > ${scratch}/base.pid; exec sleep 60`;
}

test("a run killed while the lane is on the base: the next tick goes back to the task's commits first", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-onbase-"));
  const w = world({ steps: [done], gate: [baseHangGate(scratch)] });
  const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
  await waitFor(() => fs.existsSync(`${scratch}/base.pid`), "the gate on the base");
  run.child.kill("SIGKILL");
  await run.done;
  try {
    process.kill(Number(fs.readFileSync(`${scratch}/base.pid`, "utf8")), "SIGKILL");
  } catch {}
  assert.equal(journal(w).onBase, "lane/s");
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), journal(w).base);
  assert.equal(fs.existsSync(path.join(w.lane, "a.txt")), false);
  fs.writeFileSync(`${scratch}/go`, "");
  const again = lkSpawn(w.env, w.lane, ["run", "--once"]);
  try {
    await waitFor(() => fs.existsSync(`${scratch}/again.pid`), "the gate run again");
    assert.equal(git(w.lane, "symbolic-ref", "--short", "HEAD").trim(), "lane/s");
    assert.equal(fs.readFileSync(path.join(w.lane, "a.txt"), "utf8"), "x\n");
    assert.equal("onBase" in journal(w), false);
  } finally {
    fs.writeFileSync(`${scratch}/finish`, "");
  }
  const r = await within(again);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(git(w.origin, "show", "refs/heads/review/DEMO-0001:a.txt"), "x\n");
  assert.equal(calls(w).length, 1);
});

test("a park while the lane is on the base keeps the task's commits on the wip ref, not the base", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-onbase-"));
  const w = world({ steps: [done], gate: [baseHangGate(scratch)] });
  const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
  await waitFor(() => fs.existsSync(`${scratch}/base.pid`), "the gate on the base");
  assert.equal(journal(w).onBase, "lane/s");
  run.child.kill("SIGINT");
  await waitFor(() => /Ctrl-C again parks/.test(run.stderr()), "the first SIGINT taken");
  run.child.kill("SIGINT");
  const r = await within(run);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /parked/);
  assert.equal(state(w), "open");
  assert.match(item(w), /the work is at refs\/wip\/m\/s\/DEMO-0001/);
  assert.equal(git(w.origin, "show", "refs/wip/m/s/DEMO-0001:a.txt"), "x\n");
  assert.equal(fs.existsSync(journalPath(w)), false);
  laneClean(w);
});

test("a gate command green on the base only by its own output there is the task's: the earlier commands run on the base first", { timeout: 90000 }, async () => {
  const w = world({
    steps: [
      { commit: [{ file: "src.txt", text: "bad\n" }], outcome: done.outcome },
      { commit: [{ file: "src.txt", text: "good again\n" }], outcome: done.outcome },
    ],
    gate: ["cp src.txt dist.out", "grep -q good dist.out"],
  });
  fs.writeFileSync(path.join(w.env.proj, "src.txt"), "good\n");
  fs.writeFileSync(path.join(w.env.proj, ".gitignore"), "dist.out\n");
  git(w.env.proj, "add", "-A");
  git(w.env.proj, "commit", "-q", "-m", "a source and its ignored output");
  git(w.env.proj, "push", "-q", "origin", "main");
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /gate command failed: grep -q good dist\.out/);
  assert.match(item(w), /gate=pass$/m);
  assert.doesNotMatch(item(w), /fails on the base/);
  const log = runLog(w);
  assert.match(log, /gate on base [0-9a-f]{7} cp src\.txt dist\.out -> 0\n/);
  assert.match(log, /gate on base [0-9a-f]{7} grep -q good dist\.out -> 0\n/);
  // The fix round starts on the task's output, not on what the base run left in the tree.
  assert.match(log, /gate on base [0-9a-f]{7} grep -q good dist\.out -> 0\n[^]*?gate again after the base cp src\.txt dist\.out -> 0\n/);
  assert.equal(git(w.origin, "show", "refs/heads/review/DEMO-0001:src.txt"), "good again\n");
});

test("a gate command that reads what a precheck command built is run on the base after the precheck commands", { timeout: 90000 }, async () => {
  const w = world({
    steps: [
      { commit: [{ file: "src.txt", text: "bad\n" }], outcome: done.outcome },
      { commit: [{ file: "src.txt", text: "good again\n" }], outcome: done.outcome },
    ],
    gate: ["grep -q good dist.out"],
    extra: { precheck: ["cp src.txt dist.out"] },
  });
  fs.writeFileSync(path.join(w.env.proj, "src.txt"), "good\n");
  fs.writeFileSync(path.join(w.env.proj, ".gitignore"), "dist.out\n");
  git(w.env.proj, "add", "-A");
  git(w.env.proj, "commit", "-q", "-m", "a source and its ignored output");
  git(w.env.proj, "push", "-q", "origin", "main");
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /gate command failed: grep -q good dist\.out/);
  assert.match(item(w), /gate=pass$/m);
  assert.doesNotMatch(item(w), /fails on the base/);
  const log = runLog(w);
  assert.match(log, /precheck on base [0-9a-f]{7} cp src\.txt dist\.out -> 0\n[^]*?gate on base [0-9a-f]{7} grep -q good dist\.out -> 0\n[^]*?precheck again after the base cp src\.txt dist\.out -> 0\n/);
});

test("two commands of one list red on the base are both passed: the first, passed already, does not stop the base run of the second", { timeout: 90000 }, async () => {
  const w = world({ steps: [done], gate: ["echo r1; exit 1", "echo r2; exit 1", "test -f a.txt"] });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: echo r1; exit 1; echo r2; exit 1\)$/m);
  const log = runLog(w);
  assert.doesNotMatch(log, /cannot tell/);
  assert.doesNotMatch(log, /failed when run again after the base/);
  assert.match(log, /gate on base [0-9a-f]{7} echo r1; exit 1 -> 1\n[^]*?gate on base [0-9a-f]{7} echo r2; exit 1 -> 1\n/);
});

test("an earlier command red on the base: the base cannot tell, the failure stays the task's and the log names the command", { timeout: 90000 }, async () => {
  const w = world({ steps: [done, { commit: [{ file: "b.txt" }], outcome: done.outcome }], gate: ["test -f a.txt", "test -f b.txt"] });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /gate command failed: test -f b\.txt/);
  assert.match(item(w), /gate=pass$/m);
  assert.doesNotMatch(item(w), /fails on the base/);
  const log = runLog(w);
  assert.match(log, /gate on base [0-9a-f]{7} test -f a\.txt -> 1\n/);
  assert.doesNotMatch(log, /gate on base [0-9a-f]{7} test -f b\.txt/);
  assert.match(log, /gate: cannot tell whether test -f b\.txt fails on the base [0-9a-f]{7} too, so the failure stays the task's: the earlier command test -f a\.txt is red on the base \(exit 1\)/);
});

test("after a command red on the base the earlier commands run again on the task's commits, for the commands that follow", { timeout: 90000 }, async () => {
  const w = world({
    steps: [{ commit: [{ file: "src.txt", text: "task\n" }], outcome: done.outcome }],
    gate: ["cp src.txt dist.out", "echo base-red; exit 1", "grep -q task dist.out"],
  });
  fs.writeFileSync(path.join(w.env.proj, "src.txt"), "base\n");
  fs.writeFileSync(path.join(w.env.proj, ".gitignore"), "dist.out\n");
  git(w.env.proj, "add", "-A");
  git(w.env.proj, "commit", "-q", "-m", "a source and its ignored output");
  git(w.env.proj, "push", "-q", "origin", "main");
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: echo base-red; exit 1\)$/m);
  const log = runLog(w);
  assert.match(log, /gate on base [0-9a-f]{7} cp src\.txt dist\.out -> 0\n/);
  assert.match(log, /gate on base [0-9a-f]{7} echo base-red; exit 1 -> 1\n/);
  assert.match(log, /gate again after the base cp src\.txt dist\.out -> 0\n/);
  assert.equal(fs.readFileSync(path.join(w.lane, "dist.out"), "utf8"), "task\n");
});

test("an earlier command that is red when run again after the base is a failure as any: a fix round, no note, no mark", { timeout: 90000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-again-"));
  // Green on the base and once on the task's commits, red on those from the second run on, green with b.txt.
  const flaky = `test -f b.txt && exit 0; test -f a.txt || exit 0; n=$(cat ${scratch}/n 2>/dev/null || echo 0); echo $((n + 1)) > ${scratch}/n; test $n -lt 1 || { echo second-run-red; exit 1; }`;
  const w = world({ steps: [done, { commit: [{ file: "b.txt" }], outcome: done.outcome }], gate: [flaky, "echo base-red; exit 1"] });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /gate command failed: test -f b\.txt && exit 0; [^\n]*\nsecond-run-red/);
  assert.doesNotMatch(c[1].prompt, /gate command failed: echo base-red/);
  assert.match(runLog(w), /gate failed when run again after the base: test -f b\.txt && exit 0/);
  // The note and the mark are those of the second gate run, where the earlier command stayed green.
  assert.equal(item(w).match(/gate command fails on the base/g).length, 1);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: echo base-red; exit 1\)$/m);
});

test("a base run that did not complete cannot tell: a command ended by a signal there stays the task's failure", { timeout: 90000 }, async () => {
  const w = world({
    steps: [done, { commit: [{ file: "b.txt" }], outcome: done.outcome }],
    gate: ["test -f b.txt && exit 0; if [ -f a.txt ]; then echo task-red; exit 1; fi; kill -9 $$"],
  });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /gate command failed: test -f b\.txt && exit 0; [^\n]*\ntask-red/);
  assert.match(item(w), /gate=pass$/m);
  assert.doesNotMatch(item(w), /fails on the base/);
  assert.match(runLog(w), /cannot tell whether test -f b\.txt [^\n]* fails on the base [0-9a-f]{7} too, so the failure stays the task's: the run on the base did not complete \(exit 128\)/);
});

test("a lane that cannot be checked out at the base: the failure stays the task's", { timeout: 90000 }, async () => {
  const lock = '"$(git rev-parse --git-dir)/index.lock"';
  const w = world({
    steps: [done, { shell: `rm -f ${lock}`, commit: [{ file: "b.txt" }], outcome: done.outcome }],
    gate: [`if [ -f a.txt ] && [ ! -f b.txt ]; then touch ${lock}; echo task-red; exit 1; fi`],
  });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 2);
  assert.match(c[1].prompt, /gate command failed: if \[ -f a\.txt \][^\n]*\ntask-red/);
  assert.match(item(w), /gate=pass$/m);
  assert.doesNotMatch(item(w), /fails on the base/);
  const log = runLog(w);
  assert.match(log, /could not check out the base [0-9a-f]{7}: /);
  assert.match(log, /so the failure stays the task's: the lane could not be checked out at the base/);
  assert.doesNotMatch(log, /gate on base/);
});

test("the base is checked out over what the command left in the lane: a changed tracked file does not stand in the way", { timeout: 90000 }, async () => {
  const w = world({ steps: [done], gate: ["echo more >> a.txt; exit 1"] });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: echo more >> a\.txt; exit 1\)$/m);
  assert.equal(git(w.origin, "show", "refs/heads/review/DEMO-0001:a.txt"), "x\n");
  laneClean(w);
});

test("a mark of an earlier gate run does not reach the gate result after a fix round", { timeout: 90000 }, async () => {
  const w = world({
    steps: [done, { commit: [{ file: "b.txt" }, { file: "c.txt" }], outcome: done.outcome }],
    gate: ["test -f c.txt", "test ! -f a.txt || test -f b.txt"],
  });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 2);
  // The first gate run passed `test -f c.txt` as red on the base; the second finds it green.
  assert.equal(item(w).match(/gate command fails on the base [0-9a-f]{7} too[^\n]*: test -f c\.txt$/gm).length, 1);
  assert.match(item(w), /gate=pass$/m);
});

test("the run on the base holds the heavy slots", { timeout: 90000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-slots-"));
  const w = world({ steps: [done], gate: [`if [ -f a.txt ]; then exit 1; fi; ls "$LANEKIT_HOME/locks" > ${scratch}/locks; echo "$LANEKIT_EXCLUSIVE_HELD" > ${scratch}/held; exit 1`] });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.match(fs.readFileSync(`${scratch}/locks`, "utf8"), /^heavy$/m);
  assert.equal(fs.readFileSync(`${scratch}/held`, "utf8").trim(), "heavy");
  assert.equal(fs.existsSync(path.join(w.home, "locks", "heavy")), false);
});

test("a command passed as red on the base is no review round, and its note is written once for a base", { timeout: 90000 }, async () => {
  const w = world({
    steps: [done, { commit: [{ file: "b.txt" }], outcome: done.outcome }],
    gate: ["echo base-red; exit 1", "test ! -f a.txt || test -f b.txt"],
    run: { reviewRounds: 1 },
  });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 2);
  assert.equal(item(w).match(/gate command fails on the base/g).length, 1);
  assert.equal(runLog(w).match(/gate command fails on the base/g).length, 2);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: echo base-red; exit 1\)$/m);
});

test("with the gate on, a precheck command red on the base is named in the gate result", { timeout: 90000 }, async () => {
  const w = world({ steps: [done], gate: ["true"], extra: { precheck: ["echo pre-red; exit 1"] } });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: precheck echo pre-red; exit 1\)$/m);
});

test("a task with no commits of its own left on the base: a red command was run on the base, so it is passed", { timeout: 90000 }, async () => {
  const upstream = "echo x > a.txt && git add -A && git commit -qm 'feat: a upstream' && git push -q origin HEAD:main && git reset -q --hard HEAD~1";
  const w = world({ steps: [{ shell: upstream, ...done }], gate: ["echo always-red; exit 1"] });
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /^- \d{4}-\d\d-\d\d m:s: gate command fails on the base [0-9a-f]{7}, and the task has no commits of its own on it, so it is not the task's and was passed: echo always-red; exit 1$/m);
  assert.match(item(w), /gate=pass\(red on base [0-9a-f]{7}: echo always-red; exit 1\)$/m);
  const log = runLog(w);
  assert.match(log, /gate alone echo always-red; exit 1 -> 1\n/);
  assert.doesNotMatch(log, /gate on base/);
});

test("a paused tick after a runner killed on the base still takes the lane back to the task's commits", { timeout: 90000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-onbase-"));
  const w = world({ steps: [done], gate: [baseHangGate(scratch)] });
  const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
  await waitFor(() => fs.existsSync(`${scratch}/base.pid`), "the gate on the base");
  run.child.kill("SIGKILL");
  await run.done;
  try {
    process.kill(Number(fs.readFileSync(`${scratch}/base.pid`, "utf8")), "SIGKILL");
  } catch {}
  assert.equal(journal(w).onBase, "lane/s");
  assert.equal(git(w.lane, "rev-parse", "HEAD").trim(), journal(w).base);
  lkOk(w.env, ["pause", "--reason", "deploy window"]);
  assert.match(await tickWithin(w), /paused/);
  assert.equal("onBase" in journal(w), false);
  assert.equal(git(w.lane, "symbolic-ref", "--short", "HEAD").trim(), "lane/s");
  assert.equal(fs.readFileSync(path.join(w.lane, "a.txt"), "utf8"), "x\n");
  assert.equal(state(w), "claimed");
});

test("the runner's own note is no change of the item text for the next prompt, and is not written twice for a base", { timeout: 90000 }, async () => {
  const w = world({
    steps: [done, { exit: 1, error: "boom" }, { commit: [{ file: "b.txt" }], outcome: done.outcome }],
    extra: { precheck: ["echo pre-red; exit 1", "test ! -f a.txt || test -f b.txt || { echo b.txt is missing; exit 1; }"] },
  });
  await tickWithin(w);
  assert.equal(state(w), "claimed");
  assert.equal(journal(w).bodyChanged, false);
  assert.match(await tickWithin(w), /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  const c = calls(w);
  assert.equal(c.length, 3);
  assert.match(c[2].prompt, /precheck failed: test ! -f a\.txt/);
  assert.doesNotMatch(c[2].prompt, /the item text changed/);
  assert.equal(item(w).match(/precheck command fails on the base/g).length, 1);
});

test("a command that starts with lk exclusive --name: the lone rerun takes that lock before the heavy slots", { timeout: 90000 }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-named-"));
  fs.mkdirSync(`${scratch}/bin`);
  fs.writeFileSync(`${scratch}/bin/lk`, `#!/bin/sh\nexec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 });
  const w = world({ steps: [done], gate: ["lk exclusive --name db --wait 1 -- true"] });
  const log = path.join(w.home, "runs", "demo", "s.log");
  const path0 = process.env.PATH;
  process.env.PATH = `${scratch}/bin${path.delimiter}${path0}`;
  let holder;
  let runner;
  try {
    // Another process holds db and will ask for a heavy slot while it does.
    holder = lkSpawn(w.env, w.env.proj, ["exclusive", "--name", "db", "--", "sh", "-c", `touch ${scratch}/has-db; while [ ! -e ${scratch}/go ]; do sleep 0.05; done; lk exclusive --wait 10 -- true; echo inner=$?`]);
    await waitFor(() => fs.existsSync(`${scratch}/has-db`), "the holder of db");
    runner = lkSpawn(w.env, w.lane, ["run", "--once"]);
    await waitFor(() => fs.existsSync(log) && /running it again alone under the heavy lock\n\S+ waiting for tester \(sh -c touch /.test(fs.readFileSync(log, "utf8")), "the lone rerun waiting for db");
    assert.equal(fs.existsSync(path.join(w.home, "locks", "heavy")), false);
    assert.equal(fs.existsSync(path.join(w.home, "locks", "db")), true);
  } finally {
    process.env.PATH = path0;
    fs.writeFileSync(`${scratch}/go`, "");
  }
  const held = await within(holder);
  assert.match(held.stdout, /inner=0/);
  const r = await within(runner, 30000);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /tick: finished DEMO-0001/);
  assert.equal(state(w), "review");
  assert.equal(calls(w).length, 1);
  assert.match(item(w), /gate command passed when run again alone, after failing beside other work: lk exclusive --name db --wait 1 -- true/);
  assert.match(item(w), /gate=pass$/m);
  for (const name of ["db", "heavy"]) assert.equal(fs.existsSync(path.join(w.home, "locks", name)), false);
});

test("the runner records runs, turns, cost, its unit and the tier on the item, summed across runs", () => {
  const w = world({ steps: [done], run: { models: {} }, extra: { agent: { models: { deep: "md" } } } });
  lkOk(w.env, ["set", "DEMO-0001", "tier=deep"]);
  tick(w);
  const fm = JSON.parse(lkOk(w.env, ["show", "DEMO-0001", "--json"]));
  assert.deepEqual([fm.frontmatter.agent_runs, fm.frontmatter.agent_turns, fm.frontmatter.agent_cost, fm.frontmatter.agent_cost_unit, fm.frontmatter.agent_tier], ["1", "3", "0.01", "usd", "deep"]);
  assert.deepEqual(fm.usage, { runs: 1, turns: 3, cost: 0.01, costUnit: "usd", tier: "deep" });
  lkOk(w.env, ["reject", "DEMO-0001", "--note", "again"]);
  addSteps(w, [{ commit: [{ file: "c.txt" }], outcome: done.outcome }]);
  tick(w);
  const again = JSON.parse(lkOk(w.env, ["show", "DEMO-0001", "--json"]));
  assert.deepEqual(again.usage, { runs: 2, turns: 6, cost: 0.02, costUnit: "usd", tier: "deep" });
});

test("an agent that reports no cost leaves the cost out, and the run and turns are still counted", () => {
  const w = world({ steps: [{ ...done, noCost: true }] });
  tick(w);
  const fm = JSON.parse(lkOk(w.env, ["show", "DEMO-0001", "--json"]));
  assert.equal(fm.frontmatter.agent_cost, undefined);
  assert.equal(fm.frontmatter.agent_cost_unit, undefined);
  assert.deepEqual(fm.usage, { runs: 1, turns: 3, cost: null, costUnit: null, tier: null });
});

test("with a bundle block a task goes to review on a green precheck without a gate run; without one the gate runs", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-gate-"));
  const extra = (more) => ({ precheck: ["test -f a.txt"], ...more });
  const gate = [`touch ${scratch}/gate-{lane}-ran`];
  const ran = () => fs.existsSync(path.join(scratch, "gate-s-ran"));

  const bundled = world({ steps: [done], gate, extra: extra({ bundle: {} }) });
  assert.match(tick(bundled), /tick: finished DEMO-0001/);
  assert.equal(state(bundled), "review");
  assert.equal(ran(), false);
  assert.match(item(bundled), /lane=s model=m1 .* gate=off/);
  assert.match(item(bundled), /^precheck: passed \S+ [0-9a-f]{40}$/m);
  assert.ok(hasRemoteRef(bundled, "refs/heads/review/DEMO-0001"));

  const forced = world({ steps: [done], gate, run: { gate: true }, extra: extra({ bundle: {} }) });
  tick(forced);
  assert.equal(state(forced), "review");
  assert.equal(ran(), true);
  assert.match(item(forced), /gate=pass/);
  fs.rmSync(path.join(scratch, "gate-s-ran"));

  const plain = world({ steps: [done], gate, extra: extra() });
  tick(plain);
  assert.equal(state(plain), "review");
  assert.equal(ran(), true);
  assert.match(item(plain), /gate=pass/);
});

test("run.gate must be true or false", () => {
  const env = setup();
  projectRepo(env, { run: { gate: "no" } });
  const r = lkIn(env, env.proj, ["status"]);
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /"run\.gate" must be true or false/);
});

// Four dev lanes of a project with a bundle block, each agent waiting for its own go file,
// and a clone that builds review branches while they wait.
function busyLanes({ bundle, open, steps: count = open }) {
  const env = setup();
  const origin = projectRepo(env, { gate: ["true"], run: { models: { default: "m1" } }, bundle });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-busy-"));
  const steps = Array.from({ length: count }, (_, n) => ({
    shell: `while [ ! -f ${scratch}/go${n} ] && [ ! -f ${scratch}/go ]; do sleep 0.05; done`,
    commit: [{ file: `lane${n}.txt` }],
    outcome: { status: "done", summary: "ok" },
  }));
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lanes = ["a", "b", "c", "d"].map((name) => makeLane(env, name));
  for (let i = 0; i < open; i++) lkOk(env, ["new", "task", "--title", `work ${i + 1}`]);
  const scenario = path.join(env.root, "scenario.json");
  const w = { env, origin, lanes, scenario, scratch, clone: path.join(env.root, "work") };
  setSteps(w, steps);
  git(env.root, "clone", "-q", origin, w.clone);
  return w;
}

// A task in review whose branch is not pushed yet.
function inReview(w, file) {
  const id = lkOk(w.env, ["new", "task", "--title", `add ${file}`]);
  lkOk(w.env, ["set", id, "state=review"]);
  return id;
}

function pushReview(w, id, file) {
  git(w.clone, "fetch", "-q", "origin");
  git(w.clone, "checkout", "-q", "-B", "t", "origin/main");
  fs.writeFileSync(path.join(w.clone, file), "x\n");
  git(w.clone, "add", "-A");
  git(w.clone, "commit", "-q", "-m", `add ${file}`);
  git(w.clone, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
}

const bundled = (w) => git(w.origin, "log", "--format=%s", "main").split("\n").find((s) => s.startsWith("bundle: ")) ?? null;

test("with four busy lanes and three ready tasks, the first lane to free up bundles instead of claiming", async () => {
  const w = busyLanes({ bundle: { min: 3 }, open: 6 });
  const ready = ["one.txt", "two.txt", "three.txt"].map((f) => [inReview(w, f), f]);
  const worker = lkSpawn(w.env, w.env.proj, ["run"]);
  try {
    await waitFor(() => calls(w).length === 4, "four agents at work");
    for (const [id, f] of ready) pushReview(w, id, f);
    fs.writeFileSync(`${w.scratch}/go0`, "");
    await waitFor(() => bundled(w) !== null, "a bundle on main", 30000);
    const subject = bundled(w);
    for (const [id] of ready) assert.ok(subject.includes(id), `${id} in ${subject}`);
    await waitFor(() => ready.every(([id]) => state({ env: w.env }, id) === "landed"), "the ready tasks landed");
    const freed = path.basename(calls(w)[0].cwd).replace(/^.*-lane-/, "");
    const log = path.join(w.env.root, "home-a", "runs", "demo", `${freed}.log`);
    await waitFor(() => fs.existsSync(log) && /lk bundle -> 0/.test(fs.readFileSync(log, "utf8")), `the bundle in lane ${freed}`);
    for (const lane of ["a", "b", "c", "d"].filter((l) => l !== freed)) {
      const other = path.join(w.env.root, "home-a", "runs", "demo", `${lane}.log`);
      assert.ok(!fs.existsSync(other) || !/lk bundle/.test(fs.readFileSync(other, "utf8")), `no bundle in lane ${lane}`);
    }
  } finally {
    fs.writeFileSync(`${w.scratch}/go`, "");
    worker.child.kill("SIGKILL");
  }
});

// One ready, pushed task whose review_at is first `early` hours ago and then `late` hours ago:
// `lk run --once` takes the open task without bundling the first time and bundles before it takes
// a new one the second time.
async function overdueBundle(bundle, early, late) {
  const w = busyLanes({ bundle, open: 1, steps: 2 });
  fs.writeFileSync(`${w.scratch}/go0`, "");
  const id = inReview(w, "old.txt");
  pushReview(w, id, "old.txt");
  const hoursAgo = (h) => `review_at=${new Date(Date.now() - h * 3600000).toISOString()}`;
  lkOk(w.env, ["set", id, hoursAgo(early)]);
  assert.equal(lkOkIn(w.env, w.env.proj, ["run", "--once"]), "demo:a tick: finished DEMO-0001");
  assert.equal(bundled(w), null);
  lkOk(w.env, ["set", id, hoursAgo(late)]);
  const next = lkOk(w.env, ["new", "task", "--title", "more work"]);
  // Lane b's agent waits until the bundle has landed, so the two do not write the store at once.
  const run = lkSpawn(w.env, w.env.proj, ["run", "--once"]);
  try {
    await waitFor(() => state({ env: w.env }, id) === "landed", "the overdue task landed", 30000);
  } finally {
    fs.writeFileSync(`${w.scratch}/go1`, "");
  }
  const { stdout } = await within(run, 30000);
  assert.match(stdout, /^demo:a tick: finished \(bundle [0-9a-f]{7} on main: 2 task\(s\) landed/m);
  assert.match(stdout, new RegExp(`^demo:b tick: finished ${next}$`, "m"));
}

test("a ready task that waited longer than bundle.maxWaitHours is bundled before a new task is taken", async () => {
  await overdueBundle({ min: 3, maxWaitHours: 2 }, 1, 3);
});

test("bundle.maxWaitHours defaults to 24: a task ready 23 hours waits, one ready 25 hours is bundled", async () => {
  await overdueBundle({ min: 3 }, 23, 25);
});

// The writer of a lane's record while its bundle runs, with a clock, a store lock and a store
// of the test's own: `at` is the time in milliseconds, `holder` who holds the lock, `fail`
// whether a write fails.
function recorderWorld({ heartbeatSec = 60 } = {}) {
  const w = { at: 0, holder: null, fail: false, record: null, takes: 0, writes: [], log: [] };
  w.record = bundleRecorder({
    heartbeatSec,
    due: (text) => text !== w.written,
    take: () => {
      w.takes += 1;
      return w.holder ? { holder: w.holder } : { release: () => (w.released = (w.released ?? 0) + 1) };
    },
    write: (text) => {
      if (w.fail) throw new Error("push failed\nfatal: no route");
      w.written = text;
      w.writes.push(text);
    },
    log: (line) => w.log.push(line),
    now: () => w.at,
  });
  return w;
}

test("a bundle's heartbeat write that failed is tried again a heartbeat interval later, not at every poll", () => {
  const w = recorderWorld({ heartbeatSec: 60 });
  w.fail = true;
  assert.equal(w.record("bundle gate 1/4: A"), true, "a failed write is settled for this poll");
  assert.deepEqual(w.log, ["activity write failed: push failed"]);
  assert.equal(w.released, 1, "the lock is given back after a write that failed");
  for (w.at = 1000; w.at < 60000; w.at += 1000) assert.equal(w.record("bundle gate 1/4: A"), false);
  assert.equal(w.takes, 1, "59 polls without a try");
  // A new phase waits as well: each try is a push under the lock the bundle needs.
  w.at = 59999;
  assert.equal(w.record("bundle landing A"), false);
  assert.equal(w.takes, 1);
  w.at = 60000;
  assert.equal(w.record("bundle landing A"), true);
  assert.equal(w.takes, 2);
  assert.deepEqual(w.log, ["activity write failed: push failed", "activity write failed: push failed"]);
  w.fail = false;
  w.at = 120000;
  assert.equal(w.record("bundle landing A"), true);
  assert.deepEqual(w.writes, ["bundle landing A"]);
  // The write after the bundle has ended does not wait for the interval.
  w.fail = true;
  w.at = 121000;
  assert.equal(w.record("bundle after: A"), true);
  w.fail = false;
  w.at = 121250;
  assert.equal(w.record("idle"), false);
  assert.equal(w.record("idle", { last: true }), true);
  assert.deepEqual(w.writes, ["bundle landing A", "idle"]);
});

test("after a write of its own the worker leaves the store lock alone for half a second, and writes nothing that is not due", () => {
  const w = recorderWorld();
  assert.equal(w.record("bundle merging A"), true);
  // A timer that the write held up fires again at once: the bundle gets the lock first.
  assert.equal(w.record("bundle gate 1/4: A"), false);
  w.at = 499;
  assert.equal(w.record("bundle gate 1/4: A"), false);
  assert.equal(w.takes, 1);
  w.at = 500;
  assert.equal(w.record("bundle gate 1/4: A"), true);
  assert.deepEqual(w.writes, ["bundle merging A", "bundle gate 1/4: A"]);
  assert.equal(w.released, 2);
  // What the record says already is settled without the lock, at any time.
  assert.equal(w.record("bundle gate 1/4: A"), true);
  assert.equal(w.takes, 2);
  assert.equal(w.record("idle", { last: true }), true, "the last write does not wait");
  assert.deepEqual(w.log, []);
});

test("a write put off for a held store lock is not settled, is tried at every poll, and is logged once", () => {
  const w = recorderWorld();
  w.holder = { pid: 7, info: { actor: "m:a", command: "lk bundle: mark A landed", since: "2026-01-02T03:04:05.000Z" } };
  for (w.at = 0; w.at < 5000; w.at += 1000) assert.equal(w.record("bundle landing A"), false);
  assert.equal(w.takes, 5, "a try at every poll");
  assert.deepEqual(w.log, ["activity write put off: waiting for m:a (lk bundle: mark A landed) since 2026-01-02T03:04:05.000Z"]);
  assert.equal(w.record("idle", { last: true }), false, "the last write is put off as any other");
  w.holder = null;
  assert.equal(w.record("idle", { last: true }), true);
  assert.deepEqual(w.writes, ["idle"]);
  // A later write that waits has a line of its own.
  w.holder = { pid: 8, info: null };
  w.at = 9000;
  assert.equal(w.record("bundle merging B"), false);
  assert.deepEqual(w.log.slice(1), ["activity write put off: waiting for pid 8 (unknown command) since unknown"]);
});

test("the write after a bundle is tried again until it is settled or the wait is over", async () => {
  const clock = { at: 0, slept: [] };
  const opts = { now: () => clock.at, sleep: async (ms) => void (clock.slept.push(ms), (clock.at += ms)) };
  let tries = 0;
  assert.equal(await retried(() => ++tries === 4, 10000, 250, opts), true);
  assert.deepEqual(clock.slept, [250, 250, 250]);
  tries = 0;
  clock.at = 0;
  clock.slept = [];
  assert.equal(await retried(() => (++tries, false), 10000, 250, opts), false);
  assert.equal(tries, 41, "a try at the start and one every 250 ms for 10 s");
  tries = 0;
  assert.equal(await retried(() => (++tries, true), 10000, 250, opts), true);
  assert.equal(tries, 1);
});

// A server lane whose worker reviews what it builds, in a project with a bundle block. The
// tasks have paths: one whose paths overlap a task in review is held, and an idle lane may
// take it stacked (SPEC 8.3).
function stackWorld({ bundle = { maxStack: 2 }, steps = [], gate = [] } = {}) {
  return world({ tasks: 0, reviewPrompt: true, gate, steps, extra: bundle === null ? {} : { bundle } });
}
const newTask = (w, paths, args = []) => lkOk(w.env, ["new", "task", "--title", `work on ${paths}`, "--lane", "server", "--paths", paths, ...args]);
const built = (file, text = "x\n") => ({ commit: [{ file, text }], outcome: { status: "done", summary: "ok" } });
const stackedOn = (w, id) => /^stacked_on: (.+)$/m.exec(item(w, id))?.[1] ?? null;
const reviewTip = (w, id) => remoteRef(w, `refs/heads/review/${id}`);
const holds = (w, older, newer) => git(w.origin, "rev-list", newer).split("\n").includes(older);

// What a bundle landed, in the order it merged the tasks.
const landedOrder = (w) =>
  git(w.origin, "log", "--first-parent", "--reverse", "--format=%s", "main^2", "--not", "main^1")
    .split("\n")
    .map((subject) => /^merge (\S+):/.exec(subject)?.[1])
    .filter(Boolean);
// A commit pushed by hand onto the review branch of a task: a fix round after its review.
function fixRound(w, id, file) {
  const clone = path.join(w.env.root, `fix-${id}`);
  git(w.env.root, "clone", "-q", w.origin, clone);
  git(clone, "checkout", "-q", "-B", "fix", `origin/review/${id}`);
  fs.writeFileSync(path.join(clone, file), "x\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", `fix: ${file}`);
  git(clone, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
}
const times = (text, part) => text.split(part).length - 1;
// One pass of the worker over every lane of the project, started at the project root.
const root = (w) => lkOkIn(w.env, w.env.proj, ["run", "--once"]);

test("an idle lane takes a task held only by a reviewed task, stacked on its tip; an eligible task goes first", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, built("c.txt"), pass, built("a.txt", "y\n"), pass] });
  const base = newTask(w, "a.txt");
  assert.equal(tick(w), `tick: finished ${base}`);
  const held = newTask(w, "a.txt", ["--priority", "1"]);
  const free = newTask(w, "c.txt", ["--priority", "90"]);
  // A lane with an eligible task takes it as ever, whatever the priority of a held one.
  assert.equal(tick(w), `tick: finished ${free}`);
  assert.equal(state(w, held), "open");
  assert.doesNotMatch(runLog(w), /stacked/);
  assert.equal(tick(w), `tick: finished ${held} (stacked on ${base})`);
  assert.match(runLog(w), new RegExp(`^\\S+ claimed ${held} stacked on ${base}$`, "m"));
  assert.equal(stackedOn(w, held), `[${base}]`);
  assert.equal(state(w, held), "review");
  // The lane was cut from the tip the review passed, and the gate phase did not rebase it.
  const tip = reviewTip(w, held);
  assert.equal(git(w.origin, "rev-parse", `${tip}~1`).trim(), reviewTip(w, base));
  assert.match(item(w, base), new RegExp(`commits=[0-9a-f]{40}\\.\\.${reviewTip(w, base)} .* verdict=pass `));
  assert.match(calls(w)[4].prompt, new RegExp(`^Note: this lane was cut from the review branch of ${base}, not from origin/main: the work of ${held} is the commits after ${reviewTip(w, base).slice(0, 7)}\\. Do not rebase the lane\\.$`, "m"));
  laneClean(w);
  assert.equal(tick(w), "tick: idle");
  // One bundle lands the base and then the task stacked on it.
  const dev = makeLane(w.env, "b");
  assert.match(lkOkIn(w.env, dev, ["bundle"]), /3 task\(s\) landed/);
  const order = landedOrder(w);
  assert.deepEqual(order.filter((id) => id !== free), [base, held]);
  assert.equal(git(w.origin, "show", "main:a.txt"), "y\n");
  for (const id of [base, held, free]) assert.equal(state(w, id), "landed");
});

test("a task held by two reviewed tasks is cut from the first tip with the second merged in, and lands after both", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, built("b.txt"), pass, built("c.txt"), pass] });
  const [one, two] = [newTask(w, "a.txt"), newTask(w, "b.txt")];
  tick(w);
  tick(w);
  const both = newTask(w, "a.txt,b.txt,c.txt");
  assert.equal(tick(w), `tick: finished ${both} (stacked on ${one}, ${two})`);
  assert.match(runLog(w), new RegExp(`^\\S+ claimed ${both} stacked on ${one}, ${two}$`, "m"));
  assert.equal(stackedOn(w, both), `[${one}, ${two}]`);
  const tip = reviewTip(w, both);
  assert.equal(git(w.origin, "log", "-1", "--format=%s", `${tip}~1`).trim(), `merge review/${two}: a base of ${both}`);
  assert.equal(git(w.origin, "rev-parse", `${tip}~1^1`).trim(), reviewTip(w, one));
  assert.equal(git(w.origin, "rev-parse", `${tip}~1^2`).trim(), reviewTip(w, two));
  assert.match(calls(w)[4].prompt, new RegExp(`cut from the review branches of ${one}, ${two}, not from origin/main`));
  laneClean(w);
  // A task over all of it would stand on three tasks that have not landed: more than bundle.maxStack.
  const third = newTask(w, "a.txt");
  assert.equal(tick(w), "tick: idle");
  assert.equal(state(w, third), "open");
  const dev = makeLane(w.env, "b");
  assert.match(lkOkIn(w.env, dev, ["bundle"]), /3 task\(s\) landed/);
  const order = landedOrder(w);
  assert.equal(order.at(-1), both);
  assert.deepEqual([...order].sort(), [one, two, both].sort());
});

for (const [name, bundle] of [
  ["bundle.maxStack is 0", { maxStack: 0 }],
  ["the bundle block does not set maxStack", {}],
  ["the project has no bundle block", null],
]) {
  test(`when ${name} the worker stacks nothing and a lane without an eligible task idles`, () => {
    const w = stackWorld({ bundle, steps: [built("a.txt"), pass] });
    const base = newTask(w, "a.txt");
    assert.equal(tick(w), `tick: finished ${base}`);
    const held = newTask(w, "a.txt");
    const log = runLog(w);
    // What a tick may leave behind: the files of the worker and the commits of the store.
    const files = () => fs.readdirSync(path.join(w.home, "runs", "demo")).sort();
    const commits = () => remoteLog(w.env);
    const before = { files: files(), commits: commits() };
    // A tick of the lane and a pass over the project: both idle, and nothing is written.
    for (const run of [tick, root]) {
      assert.equal(run(w), "tick: idle");
      assert.equal(state(w, held), "open");
      assert.equal(stackedOn(w, held), null);
      assert.equal(runLog(w), log);
      assert.deepEqual({ files: files(), commits: commits() }, before);
    }
    assert.equal(calls(w).length, 2);
    assert.equal(fs.existsSync(path.join(w.home, "runs", "demo", "no-stack.json")), false);
    laneClean(w);
  });

  // With stacking off the worker treats a stack as it did before the setting: one made by
  // hand in its lane is built and published, and nothing is parked when the base goes.
  const logs = (w) => ["s", "b"].map((lane) => path.join(w.home, "runs", "demo", `${lane}.log`)).map((file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "")).join("");
  const neverParked = (w, id, base) => {
    assert.equal(state(w, id), "review");
    assert.equal(stackedOn(w, id), `[${base}]`);
    assert.deepEqual(remoteLog(w.env).filter((subject) => /^(reject|park)\(/.test(subject) && subject.includes(id)), []);
    assert.doesNotMatch(logs(w), / parked | took up |is stacked on/);
    assert.equal(hasRemoteRef(w, `refs/wip/rejected/${id}`), false);
  };

  test(`when ${name} a task stacked by hand that the worker published stays in review when its base is rejected: no tick, pass or bundle of the worker parks it`, () => {
    const w = stackWorld({ bundle, steps: [built("a.txt"), pass, built("c.txt"), pass, built("a.txt", "y\n"), pass] });
    const base = newTask(w, "a.txt");
    assert.equal(tick(w), `tick: finished ${base}`);
    const free = newTask(w, "c.txt");
    assert.equal(tick(w), `tick: finished ${free}`);
    const mine = newTask(w, "a.txt");
    lkOkIn(w.env, w.lane, ["start", mine, "--stacked"]);
    // The worker takes up the claim, so the review record is the worker's.
    assert.equal(tick(w), `tick: finished ${mine}`);
    assert.match(item(w, mine), / review commits=\S+ result=lane=s .* verdict=pass /);
    const tip = reviewTip(w, mine);
    lkOk(w.env, ["reject", base, "--note", "another approach"]);
    for (const run of [tick, root]) {
      assert.equal(run(w), "tick: idle");
      neverParked(w, mine, base);
    }
    // A dev lane: with a bundle block the pass bundles there, and the bundle lands what it can.
    makeLane(w.env, "b");
    const out = root(w);
    if (bundle) {
      assert.match(out, /^demo:b tick: finished \(bundle [0-9a-f]{7} on main: 1 task\(s\) landed/);
      assert.match(logs(w), /^\S+ lk bundle -> 0$/m);
      assert.equal(state(w, free), "landed");
    } else assert.equal(out, "tick: idle");
    neverParked(w, mine, base);
    assert.equal(reviewTip(w, mine), tip);
    assert.equal(state(w, base), "open");
    assert.equal(calls(w).length, 6);
  });

  test(`when ${name} a task stacked by hand whose base is rejected while the lane holds it is built to the end`, () => {
    const w = stackWorld({ bundle, steps: [built("a.txt"), pass, built("a.txt", "y\n"), pass] });
    const base = newTask(w, "a.txt");
    assert.equal(tick(w), `tick: finished ${base}`);
    const mine = newTask(w, "a.txt");
    lkOkIn(w.env, w.lane, ["start", mine, "--stacked"]);
    lkOk(w.env, ["reject", base, "--note", "another approach"]);
    assert.equal(tick(w), `tick: finished ${mine}`);
    neverParked(w, mine, base);
    assert.equal(git(w.origin, "show", `refs/heads/review/${mine}:a.txt`), "y\n");
    assert.equal(root(w), "tick: idle");
    neverParked(w, mine, base);
    assert.equal(calls(w).length, 4);
  });
}

test("two reviewed tasks that do not merge: the task over both is not taken, and the reason is logged once; while that cannot be recorded, at every tick with a warning", () => {
  const w = stackWorld({ steps: [built("shared.txt", "one\n"), pass, built("shared.txt", "two\n"), pass, built("a.txt"), pass] });
  const [one, two] = [newTask(w, "a.txt"), newTask(w, "b.txt")];
  tick(w);
  tick(w);
  const both = newTask(w, "a.txt,b.txt", ["--priority", "1"]);
  const line = `not taking ${both} stacked on ${one}, ${two}: review/${two} does not merge into review/${one}: conflicts in shared.txt`;
  // While the file of the takes given up cannot be written, the tick warns and goes on; the take is tried again.
  const given = path.join(w.home, "runs", "demo", "no-stack.json");
  fs.mkdirSync(given);
  assert.equal(tick(w), `tick: idle (${line})`);
  assert.equal(times(runLog(w), `warning: could not write ${given}, so this take is tried again at the next tick: `), 1);
  assert.deepEqual(fs.readdirSync(path.dirname(given)).filter((f) => f.includes(".tmp-")), []);
  fs.rmdirSync(given);
  assert.equal(tick(w), `tick: idle (${line})`);
  assert.equal(times(runLog(w), "warning: could not write"), 1);
  assert.equal(state(w, both), "open");
  laneClean(w);
  assert.equal(tick(w), "tick: idle");
  assert.equal(tick(w), "tick: idle");
  assert.equal(times(runLog(w), line), 2);
  assert.equal(calls(w).length, 4);
  // The next task in line is not held up by the one that cannot be cut.
  const single = newTask(w, "a.txt", ["--priority", "90"]);
  assert.equal(tick(w), `tick: finished ${single} (stacked on ${one})`);
  assert.equal(times(runLog(w), line), 2);
  assert.equal(state(w, both), "open");
});

test("a reviewed task whose branch moved after its review is not stacked on; a task stacked on it before stays as it is", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, built("a.txt", "y\n"), pass] });
  const one = newTask(w, "a.txt");
  tick(w);
  const two = newTask(w, "a.txt,b.txt");
  assert.equal(tick(w), `tick: finished ${two} (stacked on ${one})`);
  const before = reviewTip(w, two);
  fixRound(w, one, "fix.txt");
  const three = newTask(w, "a.txt");
  const line = `not taking ${three} stacked on ${one}, ${two}: origin/review/${one} is not at the commit its review passed`;
  assert.equal(tick(w), `tick: idle (${line})`);
  assert.equal(tick(w), "tick: idle");
  assert.equal(times(runLog(w), line), 1);
  assert.equal(state(w, three), "open");
  // The same for a task that overlaps only the stacked one: the moved branch is under what it would be cut from.
  const over = newTask(w, "b.txt");
  assert.equal(tick(w), `tick: idle (not taking ${over} stacked on ${two}: origin/review/${one} is not at the commit its review passed)`);
  assert.equal(state(w, over), "open");
  // The task that was stacked on the old tip is left alone: in review, on the same commits.
  assert.equal(state(w, two), "review");
  assert.equal(stackedOn(w, two), `[${one}]`);
  assert.equal(reviewTip(w, two), before);
  assert.doesNotMatch(item(w, two), /## (Rejected|Parked)/);
  // The bundle lands the base at its new tip and the stacked task after it.
  const dev = makeLane(w.env, "b");
  assert.match(lkOkIn(w.env, dev, ["bundle"]), /2 task\(s\) landed/);
  assert.deepEqual(landedOrder(w), [one, two]);
  assert.equal(git(w.origin, "show", "main:fix.txt"), "x\n");
  assert.equal(git(w.origin, "show", "main:a.txt"), "y\n");
});

test("a bundle whose gate sends the base back does not land the stacked tasks, and the next tick parks them: the one stacked on it, then the one stacked on that", () => {
  const w = stackWorld({ gate: ["test ! -f red.txt"], steps: [built("a.txt"), pass, built("a.txt", "y\n"), pass, built("b.txt"), pass, built("a.txt", "z\n"), pass] });
  const one = newTask(w, "a.txt");
  tick(w);
  const two = newTask(w, "a.txt,b.txt");
  assert.equal(tick(w), `tick: finished ${two} (stacked on ${one})`);
  const three = newTask(w, "b.txt");
  assert.equal(tick(w), `tick: finished ${three} (stacked on ${two})`);
  const tip = reviewTip(w, two);
  const main = remoteRef(w, "refs/heads/main");
  // The base turns red after its review; the bundle finds it and sends it back.
  fixRound(w, one, "red.txt");
  const dev = makeLane(w.env, "b");
  const out = lkIn(w.env, dev, ["bundle"]);
  assert.equal(remoteRef(w, "refs/heads/main"), main);
  assert.equal(state(w, one), "open");
  assert.equal(state(w, two), "review");
  assert.equal(state(w, three), "review");
  assert.match(`${out.stdout}${out.stderr}`, new RegExp(`^sent back ${one}: the gate failed`, "m"));
  assert.match(`${out.stdout}${out.stderr}`, new RegExp(`^left in review ${two}: needs ${one}, which left the bundle$`, "m"));
  // The worker parks the stacked tasks in the one tick: back to open with a note, the branch kept, nothing built on it.
  assert.equal(tick(w), `tick: finished ${one}`);
  assert.match(runLog(w), new RegExp(`^\\S+ parked ${two}, which was in review: stacked on ${one}, which is open$`, "m"));
  assert.match(runLog(w), new RegExp(`^\\S+ parked ${three}, which was in review: stacked on ${two}, which is open$`, "m"));
  for (const id of [two, three]) {
    assert.equal(state(w, id), "open");
    assert.equal(stackedOn(w, id), null);
  }
  assert.match(item(w, two), new RegExp(`## Rejected\\n\\nParked by the worker: ${two} is stacked on ${one}, which is open, so its branch cannot land as it is\\. The work is kept at refs/wip/rejected/${two}\\.`));
  assert.equal(remoteRef(w, `refs/wip/rejected/${two}`), tip);
  assert.equal(hasRemoteRef(w, `refs/heads/review/${two}`), false);
  assert.equal(calls(w).length, 8);
});

test("a base sent back while the lane holds the task stacked on it: the work is parked and the task given back with a note", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, { commit: [{ file: "b.txt" }], exit: 1, error: "crashed" }] });
  const one = newTask(w, "a.txt");
  tick(w);
  const two = newTask(w, "a.txt");
  assert.equal(tick(w), `tick: stopped ${two} (stacked on ${one}; agent exited 1: crashed)`);
  assert.equal(state(w, two), "claimed");
  assert.deepEqual(journal(w).stack.on, [one]);
  lkOk(w.env, ["reject", one, "--note", "another approach"]);
  assert.equal(tick(w), `tick: parked ${two} (stacked on ${one}, which is open)`);
  assert.equal(state(w, two), "open");
  assert.equal(stackedOn(w, two), null);
  assert.match(item(w, two), new RegExp(`## Parked\\n\\nParked by the worker: ${two} is stacked on ${one}, which is open, so its branch cannot land as it is\\. The work is kept at refs/wip/m/s/${two}\\.\\n\\nParked by m:s at `));
  assert.equal(git(w.origin, "show", `refs/wip/m/s/${two}:b.txt`), "x\n");
  assert.equal(fs.existsSync(journalPath(w)), false);
  laneClean(w);
  assert.equal(calls(w).length, 3);
  assert.match(runLog(w), new RegExp(`^\\S+ ${two} is stacked on ${one}, which is open$`, "m"));
});

test("two idle lanes: a task that overlaps the first lane's stacked task is not taken, one that overlaps only the base is", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-stack-"));
  const waits = { shell: `while [ ! -f ${scratch}/go ]; do sleep 0.05; done`, ...built("a.txt", "y\n") };
  const w = stackWorld({ steps: [built("a.txt"), pass, waits, built("b.txt", "y\n"), pass, pass, built("a.txt", "z\n"), pass] });
  const other = makeLane(w.env, "t", ["--kind", "server"]);
  const base = newTask(w, "a.txt,b.txt");
  tick(w);
  const first = newTask(w, "a.txt", ["--priority", "1"]);
  const second = newTask(w, "a.txt", ["--priority", "2"]);
  const apart = newTask(w, "b.txt", ["--priority", "3"]);
  const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
  try {
    await waitFor(() => calls(w).length === 3, "the first lane at work");
    assert.equal(state(w, first), "claimed");
    // The second lane: the next task by priority overlaps a claimed task now, so it is passed over.
    assert.equal(lkOkIn(w.env, other, ["run", "--once"]), `tick: finished ${apart} (stacked on ${base})`);
    assert.equal(state(w, second), "open");
  } finally {
    fs.writeFileSync(`${scratch}/go`, "");
  }
  const { stdout } = await within(run, 60000);
  assert.equal(stdout.trim(), `tick: finished ${first} (stacked on ${base})`);
  // Once the first lane's task passed its review too, the second task stands on both.
  assert.equal(lkOkIn(w.env, other, ["run", "--once"]), `tick: finished ${second} (stacked on ${base}, ${first})`);
});

const lineOf = (text, part) => text.split("\n").filter((l) => l.includes(part));
const rejectedNote = (id, base, kept) =>
  new RegExp(`## Rejected\\n\\nParked by the worker: ${id} is stacked on ${base}, which is open, so its branch cannot land as it is\\.${kept ? ` The work is kept at refs/wip/rejected/${id}\\.` : ""}\\n`);

test("a pass reopens the tasks stacked on a rejected one, each after the other, and takes the rejected task again", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, built("b.txt"), pass, built("b.txt", "y\n"), pass, built("a.txt", "z\n"), pass] });
  const one = newTask(w, "a.txt");
  assert.equal(root(w), `demo:s tick: finished ${one}`);
  const two = newTask(w, "a.txt,b.txt");
  assert.equal(root(w), `demo:s tick: finished ${two} (stacked on ${one})`);
  const three = newTask(w, "b.txt");
  assert.equal(root(w), `demo:s tick: finished ${three} (stacked on ${two})`);
  const tip = reviewTip(w, two);
  // The review branch of the last one is gone: its note names no ref then.
  git(w.origin, "update-ref", "-d", `refs/heads/review/${three}`);
  lkOk(w.env, ["reject", one, "--note", "another approach"]);
  // The rejected task is held by the paths of the task stacked on it, so no lane has work
  // until the pass has reopened that one; the same pass then takes the rejected task.
  assert.equal(root(w), `demo:s tick: finished ${one}`);
  for (const id of [two, three]) {
    assert.equal(state(w, id), "open");
    assert.equal(stackedOn(w, id), null);
  }
  assert.match(item(w, two), rejectedNote(two, one, true));
  assert.match(item(w, three), rejectedNote(three, two, false));
  assert.equal(remoteRef(w, `refs/wip/rejected/${two}`), tip);
  assert.equal(hasRemoteRef(w, `refs/heads/review/${two}`), false);
  assert.equal(hasRemoteRef(w, `refs/wip/rejected/${three}`), false);
  const parked = lineOf(runLog(w), " parked ").map((l) => l.replace(/^\S+ /, ""));
  assert.deepEqual(parked, [`parked ${two}, which was in review: stacked on ${one}, which is open`, `parked ${three}, which was in review: stacked on ${two}, which is open`]);
  assert.equal(calls(w).length, 8);
});

test("a bundle whose gate sends the base back reopens the task stacked on it, and the next pass takes the base again", () => {
  const w = stackWorld({ gate: ["test ! -f red.txt"], steps: [built("a.txt"), pass, built("a.txt", "y\n"), pass, built("a.txt", "z\n"), pass] });
  const one = newTask(w, "a.txt");
  assert.equal(root(w), `demo:s tick: finished ${one}`);
  const two = newTask(w, "a.txt");
  assert.equal(root(w), `demo:s tick: finished ${two} (stacked on ${one})`);
  const tip = reviewTip(w, two);
  const main = remoteRef(w, "refs/heads/main");
  fixRound(w, one, "red.txt");
  makeLane(w.env, "b");
  // The pass bundles in the dev lane; the bundle sends the base back and leaves the stacked task.
  const out = root(w);
  assert.match(out, /^demo:b tick: /);
  assert.equal(remoteRef(w, "refs/heads/main"), main);
  const log = fs.readFileSync(path.join(w.home, "runs", "demo", "b.log"), "utf8");
  assert.match(log, new RegExp(`^sent back ${one}: the gate failed`, "m"));
  assert.match(log, new RegExp(`^\\S+ parked ${two}, which was in review: stacked on ${one}, which is open$`, "m"));
  assert.equal(state(w, one), "open");
  assert.equal(state(w, two), "open");
  assert.match(item(w, two), rejectedNote(two, one, true));
  assert.equal(remoteRef(w, `refs/wip/rejected/${two}`), tip);
  assert.equal(calls(w).length, 4);
  assert.equal(root(w), `demo:s tick: finished ${one}`);
  assert.equal(state(w, two), "open");
});

test("a pass that finds the store lock held leaves the stacked task in review and writes nothing; the next pass reopens it", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, built("a.txt", "y\n"), pass, built("a.txt", "z\n"), pass] });
  const one = newTask(w, "a.txt");
  assert.equal(root(w), `demo:s tick: finished ${one}`);
  const two = newTask(w, "a.txt");
  assert.equal(root(w), `demo:s tick: finished ${two} (stacked on ${one})`);
  lkOk(w.env, ["reject", one, "--note", "another approach"]);
  const seen = () => ({ log: runLog(w), commits: remoteLog(w.env), state: state(w, two), tip: reviewTip(w, two) });
  const before = seen();
  // A bundle of the project holds this lock for its own writes of the store.
  const lock = tryLock(w.home, storeLockName("demo"), { actor: "m:b", command: "lk bundle: mark landed", since: new Date().toISOString() });
  try {
    assert.equal(root(w), "tick: idle");
    assert.deepEqual(seen(), before);
  } finally {
    lock.release();
  }
  assert.equal(root(w), `demo:s tick: finished ${one}`);
  assert.equal(state(w, two), "open");
  assert.match(item(w, two), rejectedNote(two, one, true));
  assert.equal(calls(w).length, 6);
});

// Two dev lanes of a project whose worker reviews what it builds and may stack; the gate of
// its bundle fails on red.txt.
function devStack(steps) {
  const env = setup();
  fs.writeFileSync(path.join(env.proj, "review.md"), "Review {id}. Findings so far: {findings}\nOutcome file: {outcome}\n");
  const origin = projectRepo(env, { gate: ["test ! -f red.txt"], run: { models: { default: "m1" }, reviewPrompt: "review.md", reviewModel: "m2" }, bundle: { maxStack: 2 } });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lanes = ["a", "b"].map((name) => makeLane(env, name));
  const w = { env, origin, lanes, lane: lanes[0], scenario: path.join(env.root, "scenario.json"), home: path.join(env.root, "home-a") };
  setSteps(w, steps);
  return w;
}

test("dev lanes: a pass stacks a held task, reopens it when its base is rejected or sent back by the bundle, and takes the base again", () => {
  const w = devStack([built("a.txt"), pass, built("a.txt", "y\n"), pass, built("a.txt", "z\n"), pass, built("a.txt", "w\n"), pass, built("a.txt", "v\n"), pass]);
  const task = () => lkOk(w.env, ["new", "task", "--title", "work on a.txt", "--paths", "a.txt"]);
  const log = () => fs.readFileSync(path.join(w.home, "runs", "demo", "a.log"), "utf8");
  const one = task();
  assert.equal(root(w), `demo:a tick: finished ${one}`);
  const two = task();
  assert.equal(root(w), `demo:a tick: finished ${two} (stacked on ${one})`);
  assert.equal(stackedOn(w, two), `[${one}]`);
  const first = reviewTip(w, two);
  assert.equal(git(w.origin, "rev-parse", `${first}~1`).trim(), reviewTip(w, one));
  // Rejected by hand: the pass reopens the stacked task and takes the base in the same pass.
  lkOk(w.env, ["reject", one, "--note", "another approach"]);
  assert.equal(root(w), `demo:a tick: finished ${one}`);
  assert.equal(state(w, two), "open");
  assert.match(item(w, two), rejectedNote(two, one, true));
  assert.equal(remoteRef(w, `refs/wip/rejected/${two}`), first);
  assert.equal(times(log(), ` parked ${two}, which was in review: stacked on ${one}, which is open`), 1);
  // Taken again, the task is built again on the base as it is now; the earlier work stays at its ref.
  assert.equal(root(w), `demo:a tick: finished ${two} (stacked on ${one})`);
  const second = reviewTip(w, two);
  assert.equal(git(w.origin, "rev-parse", `${second}~1`).trim(), reviewTip(w, one));
  assert.equal(holds(w, first, second), false);
  assert.equal(remoteRef(w, `refs/wip/rejected/${two}`), first);
  assert.equal(git(w.origin, "show", `${second}:a.txt`), "w\n");
  // Sent back by the gate of the bundle, which a free dev lane runs.
  const main = remoteRef(w, "refs/heads/main");
  fixRound(w, one, "red.txt");
  assert.match(root(w), /^demo:a tick: /);
  assert.equal(remoteRef(w, "refs/heads/main"), main);
  assert.match(log(), new RegExp(`^sent back ${one}: the gate failed`, "m"));
  assert.equal(state(w, one), "open");
  assert.equal(state(w, two), "open");
  assert.equal(times(log(), ` parked ${two}, which was in review: stacked on ${one}, which is open`), 2);
  assert.equal(remoteRef(w, `refs/wip/rejected/${two}`), second);
  assert.equal(root(w), `demo:a tick: finished ${one}`);
  assert.equal(calls(w).length, 10);
});

test("a task stacked by hand stays in review when its base is rejected: the worker leaves it, and lk check warns", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass] });
  const one = newTask(w, "a.txt");
  tick(w);
  const dev = makeLane(w.env, "b");
  const mine = lkOk(w.env, ["new", "task", "--title", "by hand", "--paths", "a.txt"]);
  lkOkIn(w.env, dev, ["start", mine, "--stacked"]);
  fs.writeFileSync(path.join(dev, "a.txt"), "mine\n");
  git(dev, "commit", "-q", "-am", "feat: by hand");
  lkOkIn(w.env, dev, ["done", mine]);
  git(dev, "push", "-q", "origin", `HEAD:refs/heads/review/${mine}`);
  const tip = reviewTip(w, mine);
  lkOk(w.env, ["reject", one, "--note", "another approach"]);
  const before = runLog(w);
  for (const run of [tick, root]) assert.equal(run(w), "tick: idle");
  assert.equal(state(w, mine), "review");
  assert.equal(stackedOn(w, mine), `[${one}]`);
  assert.equal(reviewTip(w, mine), tip);
  assert.equal(hasRemoteRef(w, `refs/wip/rejected/${mine}`), false);
  assert.doesNotMatch(item(w, mine), /Parked by the worker/);
  assert.equal(runLog(w), before);
  assert.equal(state(w, one), "open");
  assert.deepEqual(JSON.parse(lkOk(w.env, ["check", "--json"])).warnings, [`${mine} is stacked on ${one}, which was rejected or released`]);
});

// A commit on main that the lanes do not have yet.
function moveMain(w, file) {
  const clone = path.join(w.env.root, `main-${file}`);
  git(w.env.root, "clone", "-q", w.origin, clone);
  fs.writeFileSync(path.join(clone, file), "x\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", `add ${file}`);
  git(clone, "push", "-q", "origin", "HEAD:main");
}

test("a stacked take whose journal was lost stays a stack: the lane is not rebased, and the review branch holds the base as it was reviewed", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, { commit: [{ file: "b.txt" }], exit: 1, error: "crashed" }, built("c.txt"), pass] });
  const one = newTask(w, "a.txt");
  tick(w);
  const two = newTask(w, "a.txt");
  assert.equal(tick(w), `tick: stopped ${two} (stacked on ${one}; agent exited 1: crashed)`);
  fs.rmSync(journalPath(w));
  const cut = remoteRef(w, "refs/heads/main");
  moveMain(w, "other.txt");
  assert.equal(tick(w), `tick: finished ${two}`);
  assert.match(runLog(w), new RegExp(`^\\S+ took up ${two} without a journal: the lane stays cut from the review branch of ${one}$`, "m"));
  assert.match(calls(w)[3].prompt, new RegExp(`^Note: this lane was cut from the review branch of ${one}, not from origin/main: the work of ${two} is the commits after ${reviewTip(w, one).slice(0, 7)}\\. Do not rebase the lane\\.$`, "m"));
  // The commits of the base are the base's own, not copies on the new main.
  const tip = reviewTip(w, two);
  assert.equal(git(w.origin, "rev-parse", `${tip}~2`).trim(), reviewTip(w, one));
  assert.equal(holds(w, remoteRef(w, "refs/heads/main"), tip), false);
  assert.match(item(w, two), new RegExp(`commits=${cut}\\.\\.${tip} `));
  assert.equal(stackedOn(w, two), `[${one}]`);
  const dev = makeLane(w.env, "b");
  assert.match(lkOkIn(w.env, dev, ["bundle"]), /2 task\(s\) landed/);
  assert.deepEqual(landedOrder(w), [one, two]);
});

test("a base rejected while the agent of the stacked task works: the task is parked before its next phase", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lk-stack-"));
  const waits = { shell: `while [ ! -f ${scratch}/go ]; do sleep 0.05; done`, ...built("b.txt") };
  const w = stackWorld({ steps: [built("a.txt"), pass, waits, pass] });
  const one = newTask(w, "a.txt");
  tick(w);
  const two = newTask(w, "a.txt");
  const run = lkSpawn(w.env, w.lane, ["run", "--once"]);
  try {
    await waitFor(() => calls(w).length === 3, "the agent of the stacked task at work");
    lkOk(w.env, ["reject", one, "--note", "another approach"]);
  } finally {
    fs.writeFileSync(`${scratch}/go`, "");
  }
  const { stdout } = await within(run, 60000);
  assert.equal(stdout.trim(), `tick: parked ${two} (stacked on ${one}, which is open)`);
  assert.equal(state(w, two), "open");
  assert.equal(calls(w).length, 3);
  assert.equal(git(w.origin, "show", `refs/wip/m/s/${two}:b.txt`), "x\n");
  assert.equal(hasRemoteRef(w, `refs/heads/review/${two}`), false);
});

test("a stacked take that the store no longer allows at the claim is given up for this tick, the lane goes back to the work branch, and the next task in line is taken", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass, built("b.txt"), pass, built("a.txt", "y\n"), pass] });
  const [one, other] = [newTask(w, "a.txt"), newTask(w, "b.txt")];
  tick(w);
  tick(w);
  const both = newTask(w, "a.txt,b.txt", ["--priority", "1"]);
  const next = newTask(w, "a.txt", ["--priority", "90"]);
  // The second base is rejected between the cut of the lane and the claim: a hook of the lane
  // does it once, when the lane is checked out at the first base, from the project's own
  // checkout, so the lane still has the review branch it is about to merge.
  const mark = path.join(w.env.root, "hook-ran");
  const hook = path.join(w.lane, ".git", "hooks", "post-checkout");
  fs.writeFileSync(
    hook,
    `#!/bin/sh\n[ "$2" = "${reviewTip(w, one)}" ] || exit 0\n[ -f "${mark}" ] && exit 0\ntouch "${mark}"\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX\ncd "${w.env.proj}" || exit 0\n"${process.execPath}" "${BIN}" reject ${other} --note "another approach" >/dev/null 2>"${mark}.err"\nexit 0\n`,
    { mode: 0o755 },
  );
  assert.equal(tick(w), `tick: finished ${next} (stacked on ${one})`);
  assert.equal(fs.readFileSync(`${mark}.err`, "utf8"), "");
  assert.equal(state(w, other), "open");
  assert.deepEqual(lineOf(runLog(w), "cannot take ").map((l) => l.replace(/^\S+ /, "")), [`cannot take ${both}: ${both} would now stack on ${one}, not on ${one}, ${other}`]);
  assert.equal(state(w, both), "open");
  assert.equal(stackedOn(w, both), null);
  // The merge of the second base did not stay in the lane: the next task stands on the first base alone.
  const tip = reviewTip(w, next);
  assert.equal(git(w.origin, "rev-parse", `${tip}~1`).trim(), reviewTip(w, one));
  assert.equal(stackedOn(w, next), `[${one}]`);
  assert.equal(calls(w).length, 6);
});

test("the worker stacks nothing in the project's own checkout, and lk start --stacked is refused there", () => {
  const w = stackWorld({ steps: [built("a.txt"), pass] });
  const one = newTask(w, "a.txt");
  tick(w);
  lkOk(w.env, ["lane", "add", "own", "--own", "--worker"]);
  const held = lkOk(w.env, ["new", "task", "--title", "for a dev lane", "--lane", "dev", "--paths", "a.txt"]);
  assert.equal(lkOkIn(w.env, w.env.proj, ["run", "--once", "--lane", "own"]), "tick: idle");
  assert.equal(root(w), "tick: idle");
  assert.equal(state(w, held), "open");
  const log = path.join(w.home, "runs", "demo", "own.log");
  assert.ok(!fs.existsSync(log) || !/cannot take|stacked/.test(fs.readFileSync(log, "utf8")));
  const refused = lkIn(w.env, w.env.proj, ["start", held, "--stacked"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /lane own is the project's own checkout, which has no lane branch to stack on/);
  assert.equal(state(w, held), "open");
  assert.equal(calls(w).length, 2);
});
