import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hasPassed, precheckValue, tailOf } from "../src/precheck.mjs";
import { commitIn, git, lk, lkIn, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");

function started(precheck, { claim = true, machine = {} } = {}) {
  const env = setup();
  projectRepo(env, { precheck });
  if (Object.keys(machine).length) writeMachine(env, machine);
  const dir = makeLane(env, "a");
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  if (claim) lkOkIn(env, dir, ["start"]);
  return { env, dir, id };
}

test("precheck runs the commands in the lane and records passed, the time and HEAD on the claimed item", () => {
  const { env, dir, id } = started(["echo {lane} {base} > seen.txt", "test -f seen.txt"]);
  const out = lkOkIn(env, dir, ["precheck"]);
  const head = git(dir, "rev-parse", "HEAD").trim();
  assert.equal(out, `precheck passed at ${head.slice(0, 7)}; recorded on ${id}`);
  assert.equal(fs.readFileSync(path.join(dir, "seen.txt"), "utf8"), "a origin/main\n");
  assert.match(item(env, id), new RegExp(`^precheck: passed \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z ${head}$`, "m"));
  assert.equal(lkOkIn(env, dir, ["check"]), "ok");
});

test("a failing command stops the run, prints only that command and the last 40 lines of its output, and records nothing", () => {
  const { env, dir, id } = started(["echo first-ok", "seq 1 100; echo broken >&2; exit 3", "touch never"]);
  const r = lkIn(env, dir, ["precheck"]);
  assert.equal(r.status, 2);
  const lines = r.stderr.trim().split("\n");
  assert.equal(lines[0], "lk: precheck failed: seq 1 100; echo broken >&2; exit 3");
  assert.deepEqual(lines.slice(1), [...Array.from({ length: 39 }, (_, i) => String(i + 62)), "broken"]);
  assert.doesNotMatch(r.stdout + r.stderr, /first-ok/);
  assert.equal(fs.existsSync(path.join(dir, "never")), false);
  assert.doesNotMatch(item(env, id), /precheck/);
});

test("tailOf keeps the last N lines and drops trailing blank lines", () => {
  assert.equal(tailOf("a\nb\nc\n", 2), "b\nc");
  assert.equal(tailOf("a\n\n\n", 5), "a");
  assert.equal(tailOf("", 5), "");
  assert.equal(precheckValue(new Date("2026-01-01T00:00:00Z"), "abc1234"), "passed 2026-01-01T00:00:00.000Z abc1234");
  assert.equal(hasPassed({ fm: { precheck: "passed 2026-01-01T00:00:00.000Z abc1234" } }, "abc1234"), true);
  assert.equal(hasPassed({ fm: { precheck: "passed 2026-01-01T00:00:00.000Z abc1234" } }, "def5678"), false);
  assert.equal(hasPassed({ fm: {} }, "abc1234"), false);
});

test("without a claimed task the run still happens and says nothing was recorded", () => {
  const { env, dir } = started(["true"], { claim: false });
  assert.match(lkOkIn(env, dir, ["precheck"]), /^precheck passed at [0-9a-f]{7}; no claimed task, nothing recorded$/);
});

test("done to review warns when the claimed item has no passing precheck for the current HEAD", () => {
  const { env, dir, id } = started(["true"]);
  commitIn(dir, "x.txt");
  const head = () => git(dir, "rev-parse", "--short=7", "HEAD").trim();
  const first = lkOkIn(env, dir, ["done", id]);
  assert.match(first, new RegExp(`^${id} -> review\\nwarning: ${id} has no passing precheck for HEAD ${head()}; run lk precheck$`));
  assert.deepEqual(JSON.parse(lkOkIn(env, dir, ["set", id, "state=claimed"]) && lkOkIn(env, dir, ["show", id, "--json"])).frontmatter.state, "claimed");
  lkOkIn(env, dir, ["precheck"]);
  assert.equal(lkOkIn(env, dir, ["done", id]), `${id} -> review`);
  lkOkIn(env, dir, ["set", id, "state=claimed"]);
  commitIn(dir, "y.txt");
  assert.match(lkOkIn(env, dir, ["done", id]), /warning: .* has no passing precheck for HEAD/);
  const json = JSON.parse(lkOkIn(env, dir, ["done", id, "--landed", "--json"]));
  assert.deepEqual(json.warnings, []);
});

test("done does not warn when the project has no precheck", () => {
  const { env, dir, id } = started([]);
  commitIn(dir, "work.txt");
  assert.equal(lkOkIn(env, dir, ["done", id]), `${id} -> review`);
});

test("precheck needs a lane and a precheck list", () => {
  const { env, dir } = started([]);
  assert.match(lkIn(env, dir, ["precheck"]).stderr, /"precheck" is required for this command/);
  const r = lk(env, ["precheck"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /runs inside a registered lane/);
});

test("check rejects a malformed precheck record", () => {
  const { env, id } = started(["true"]);
  assert.equal(lk(env, ["set", id, "precheck=maybe"]).status, 1);
  lkOk(env, ["set", id, "precheck=passed 2026-01-01T00:00:00.000Z abc1234"]);
});

test("a precheck command that matches runner.heavy waits for the machine lock", async () => {
  const { env, dir } = started(["echo heavy-precheck"], { machine: { runner: { heavy: ["echo heavy"] } } });
  const release = path.join(env.root, "release");
  const hold = lkSpawn(env, env.proj, ["exclusive", "--", "sh", "-c", `echo held > ${env.root}/held; while [ ! -e ${release} ]; do sleep 0.05; done`]);
  await waitFor(() => fs.existsSync(path.join(env.root, "held")), "holder");
  const waiter = lkSpawn(env, dir, ["precheck"]);
  let exited = false;
  waiter.child.on("exit", () => (exited = true));
  try {
    await waitFor(() => /^waiting for tester/.test(waiter.stderr()), "the waiting line");
    assert.equal(exited, false);
  } finally {
    fs.writeFileSync(release, "");
  }
  const r = await waiter.done;
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^waiting for tester \(sh -c echo held/);
  await hold.done;
});
