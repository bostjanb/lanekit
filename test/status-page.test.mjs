import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadMachine, loadProject } from "../src/config.mjs";
import { comparable, renderStatusPage, statusPageModel } from "../src/status-page.mjs";
import { createStore } from "../src/store.mjs";
import { git, homeEnv, lk, lkOk, lkOkIn, makeLane, projectRepo, remoteLog, setup, storeDir, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const page = (env, file = "STATUS.md") => git(env.remote, "show", `main:${file}`);

function world() {
  const env = setup();
  projectRepo(env);
  writeMachine(env, { user: "sam" });
  const dir = makeLane(env, "a");
  lkOk(env, ["new", "plan", "--id", "alpha", "--title", "Alpha release"]);
  const id = lkOk(env, ["new", "task", "--title", "work", "--plan", "alpha"]);
  lkOk(env, ["new", "task", "--title", "more", "--plan", "alpha"]);
  lkOk(env, ["ask", "--title", "Which colour?", "--who", "sam", "--option", "A=red", "--option", "B=blue", "--default", "A"]);
  lkOk(env, ["ask", "--title", "For someone else", "--who", "laptop"]);
  lkOkIn(env, dir, ["start", id]);
  return { env, dir, id };
}

function inProcess(env) {
  const keep = process.env.LANEKIT_MACHINE;
  process.env.LANEKIT_MACHINE = env.machine;
  try {
    const project = loadProject(env.proj, env.proj);
    const home = homeEnv(env, "a").LANEKIT_HOME;
    const store = createStore(project, home);
    return { project, store, home, machine: loadMachine(), lane: null, actor: "tester", values: {}, positionals: [], state: store.load() };
  } finally {
    if (keep === undefined) delete process.env.LANEKIT_MACHINE;
    else process.env.LANEKIT_MACHINE = keep;
  }
}

test("lk status-page writes a Markdown page into the store: dashboard, results and the user's inbox digest", () => {
  const { env, id } = world();
  assert.equal(lkOk(env, ["status-page"]), "wrote STATUS.md in the store");
  const text = page(env);
  assert.match(text, /^# demo status\n\nGenerated \d{4}-\d\d-\d\d \d\d:\d\d UTC by m\.\n/);
  for (const h of ["Now", "Plans", "Needs sam (1)", "Results of the last 7 days", "Next up", "Lanes and hosts"]) assert.match(text, new RegExp(`^## ${h.replace(/[()]/g, "\\$&")}$`, "m"));
  assert.match(text, new RegExp(`^- ${id} work · m:a · claimed since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC$`, "m"));
  assert.match(text, /^- \*\*alpha\*\* `[▓█░]{10}` 0% · 0\/2 · 1 in flight$/m);
  assert.match(text, /^- Landed in 7 days: 0$/m);
  assert.doesNotMatch(text, /ETA|forecast/);
  assert.match(text, /^1\. Which colour\? \(DEMO-0003\)\n {3}- Blocks nothing yet\n {3}- A\) red\n {3}- B\) blue\n {3}- Recommended: A$/m);
  assert.doesNotMatch(text, /For someone else/, "only the machine user's questions are in the digest");
  assert.match(text, /^## Waiting on others\n\n- laptop: 1 item, blocks 0$/m);
  assert.match(text, /^ {2}- m:a: DEMO-0001 since .* UTC$/m);
  assert.doesNotMatch(text, /\x1b\[|\d+[mhd] ago|Reply with/);
  assert.ok(text.split("\n").every((l) => !/ {3,}\S/.test(l.replace(/^ +/, ""))), "no column padding");
});

test("the page counts review per actor and folds finished plans, as the dashboard does", () => {
  const { env, dir, id } = world();
  lkOk(env, ["new", "plan", "--id", "old", "--title", "Old"]);
  lkOk(env, ["set", "old", "state=dropped"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  lkOkIn(env, dir, ["done", id]);
  lkOk(env, ["status-page"]);
  const text = page(env);
  assert.match(text, /^## Now\n\n- m:a · 1 in review, oldest since \d{4}-\d\d-\d\d \d\d:\d\d UTC, 1 needs a look\n\n## Plans$/m);
  assert.match(text, /^- Plans finished: 1 dropped$/m);
  assert.doesNotMatch(text, /^- \*\*old\*\*/m);
});

test("a page unchanged apart from its Generated line makes no commit; a change makes exactly one", () => {
  const { env } = world();
  lkOk(env, ["status-page"]);
  const n = remoteLog(env).length;
  assert.equal(lkOk(env, ["status-page"]), "STATUS.md unchanged");
  assert.equal(remoteLog(env).length, n);
  lkOk(env, ["new", "task", "--title", "third", "--plan", "alpha"]);
  const m = remoteLog(env).length;
  lkOk(env, ["status-page"]);
  assert.equal(remoteLog(env).length, m + 1);
  assert.equal(remoteLog(env)[0], "status: STATUS.md");
  assert.match(page(env), /- DEMO-0005 third/);
});

test("the page uses absolute times: rendered an hour later with nothing changed it compares equal", () => {
  const { env } = world();
  lkOk(env, ["claim", "DEMO-0002", "--as", "laptop:b"]);
  const ctx = inProcess(env);
  const now = new Date();
  const a = renderStatusPage(statusPageModel(ctx, now));
  assert.match(a, /^ {2}- laptop:b: DEMO-0002 since \d{4}-\d\d-\d\d \d\d:\d\d UTC$/m);
  const b = renderStatusPage(statusPageModel(ctx, new Date(now.getTime() + 3600000)));
  assert.notEqual(a, b);
  assert.equal(comparable(a), comparable(b));
});

test("--out must name a Markdown file inside the store, away from the store's own files", () => {
  const { env } = world();
  for (const bad of ["items/x.md", "../x.md", "/tmp/x.md", "control/x.md", "activity/x.md", "status.txt"]) {
    const r = lk(env, ["status-page", "--out", bad]);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /--out must be a \.md path inside the store/);
  }
  assert.equal(lkOk(env, ["status-page", "--out", "pages/status.md"]), "wrote pages/status.md in the store");
  assert.match(page(env, "pages/status.md"), /^# demo status/);
  assert.equal(fs.existsSync(path.join(storeDir(env), "STATUS.md")), false);
  assert.equal(lk(env, ["check"]).status, 0);
});

test("the runner writes the status page at the end of a tick", () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lane = makeLane(env, "s", ["--kind", "server"]);
  lkOk(env, ["new", "task", "--title", "work", "--lane", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  fs.writeFileSync(scenario, JSON.stringify({ steps: [{ commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } }] }));
  process.env.FAKE_SCENARIO = scenario;
  assert.match(lkOkIn(env, lane, ["run", "--once"]), /finished DEMO-0001/);
  const text = page(env);
  assert.match(text, /^- m:s · 1 in review, oldest since/m);
  assert.match(text, /^ {2}- m:s: idle since .* UTC, heartbeat current$/m);
  const n = remoteLog(env).length;
  lkOkIn(env, lane, ["run", "--once"]);
  assert.equal(remoteLog(env).length, n, "an idle tick that changed nothing writes neither activity nor page");
});
