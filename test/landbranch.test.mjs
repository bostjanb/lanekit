import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../src/config.mjs";
import { UsageError } from "../src/errors.mjs";
import { commitIn, git, lk, lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const ref = (env, name) => git(path.join(env.root, "project.git"), "rev-parse", name).trim();

function withLandBranch(extra = {}) {
  const env = setup();
  projectRepo(env, { landBranch: "land", ...extra });
  git(env.proj, "push", "-q", "origin", "main:land");
  const dir = makeLane(env, "a");
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  return { env, dir, id };
}

test("with landBranch set, start cuts from it and land pushes only to it", () => {
  const marker = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "lk-base-")), "base");
  const { env, dir, id } = withLandBranch({ gate: [`echo {base} > ${marker}`] });
  const mainBefore = ref(env, "refs/heads/main");
  commitIn(path.join(env.proj), "later.txt");
  git(env.proj, "push", "-q", "origin", "main");
  const mainMoved = ref(env, "refs/heads/main");
  lkOkIn(env, dir, ["start"]);
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), ref(env, "refs/heads/land"));
  assert.notEqual(git(dir, "rev-parse", "HEAD").trim(), mainMoved);
  commitIn(dir, "feature.txt");
  const head = git(dir, "rev-parse", "HEAD").trim();
  lkOkIn(env, dir, ["land"]);
  assert.equal(ref(env, "refs/heads/land"), head);
  assert.equal(ref(env, "refs/heads/main"), mainMoved);
  assert.notEqual(mainBefore, mainMoved);
  assert.equal(fs.readFileSync(marker, "utf8").trim(), "origin/land");
  assert.match(fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8"), /^state: landed$/m);
});

test("with landBranch set, land --to the integration branch is refused", () => {
  const { env, dir } = withLandBranch();
  lkOkIn(env, dir, ["start"]);
  commitIn(dir, "feature.txt");
  const mainBefore = ref(env, "refs/heads/main");
  const r = lkIn(env, dir, ["land", "--to", "main"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /only changed by a merge request/);
  assert.equal(ref(env, "refs/heads/main"), mainBefore);
});

test("bare lk says how far landBranch is ahead of the integration branch", () => {
  const { env, dir } = withLandBranch();
  lkOkIn(env, dir, ["start"]);
  commitIn(dir, "feature.txt");
  lkOkIn(env, dir, ["land"]);
  assert.match(lkOkIn(env, dir, []), /1 commit waiting to be merged into main/);
  assert.equal(JSON.parse(lkOkIn(env, dir, ["--json"])).landAhead, 1);
});

test("landBranch must be a non-empty string and defaults to the integration branch", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "lk-cfg-"));
  const base = { project: "demo", idPrefix: "DEMO", store: { remote: "/x.git" }, integrationBranch: "main" };
  fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify(base));
  assert.equal(loadProject(dir, "/").landBranch, "main");
  fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify({ ...base, landBranch: "" }));
  assert.throws(() => loadProject(dir, "/"), (e) => e instanceof UsageError && /"landBranch" must be a non-empty string/.test(e.message));
});

test("branches.base and branches.work name the branches, and the old names still read", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "lk-cfg-"));
  const base = { project: "demo", idPrefix: "DEMO", store: { remote: "/x.git" } };
  const load = (extra) => {
    fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify({ ...base, ...extra }));
    return loadProject(dir, "/");
  };
  const fails = (extra, re) => assert.throws(() => load(extra), (e) => e instanceof UsageError && re.test(e.message));
  let p = load({ branches: { base: "dev", work: "lanekit/next" } });
  assert.deepEqual([p.integrationBranch, p.landBranch, p.branchKeys], ["dev", "lanekit/next", { base: "branches.base", work: "branches.work" }]);
  p = load({ branches: { base: "dev" } });
  assert.deepEqual([p.integrationBranch, p.landBranch], ["dev", "dev"], "the work branch defaults to the base");
  p = load({ integrationBranch: "dev", branches: { work: "next" } });
  assert.deepEqual([p.integrationBranch, p.landBranch, p.branchKeys], ["dev", "next", { base: "integrationBranch", work: "branches.work" }]);
  p = load({});
  assert.deepEqual([p.integrationBranch, p.landBranch], [null, null], "the default branch of origin is read when a command runs");
  assert.equal(load({ landBranch: "next", branches: { work: "next" } }).landBranch, "next");
  fails({ landBranch: "land", branches: { work: "next" } }, /"branches.work" and "landBranch" \(its old name\) differ/);
  fails({ branches: { base: "" } }, /"branches.base" must be a non-empty string/);
  fails({ branches: { task: "x" } }, /unknown key "branches.task"/);
});
