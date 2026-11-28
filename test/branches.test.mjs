import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { aheadLine, workAhead } from "../src/branches.mjs";
import { loadProject } from "../src/config.mjs";
import { commitIn, git, lkIn, lkOkIn, makeLane, projectRepo, setup } from "./helpers.mjs";

const DAY = 86400000;

// A repository whose origin/dev and origin/next are set by hand: `next` has two bundles
// (three tasks), one direct commit and, below them, the oldest first-parent commit.
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-branches-"));
  git(dir, "init", "-q", "-b", "dev");
  const commit = (msg, days) => {
    process.env.GIT_COMMITTER_DATE = new Date(Date.UTC(2026, 10, 28) - days * DAY).toISOString();
    git(dir, "commit", "-q", "--allow-empty", "-m", msg);
  };
  const merge = (name, msg, days) => {
    git(dir, "checkout", "-q", "-b", name);
    commit(`work of ${name}`, days);
    git(dir, "checkout", "-q", "next");
    process.env.GIT_COMMITTER_DATE = new Date(Date.UTC(2026, 10, 28) - days * DAY).toISOString();
    git(dir, "merge", "-q", "--no-ff", "-m", msg, name);
  };
  commit("base", 10);
  git(dir, "update-ref", "refs/remotes/origin/dev", "HEAD");
  git(dir, "checkout", "-q", "-b", "next");
  merge("t1", "bundle: DEMO-0001, DEMO-0002", 2);
  commit("direct", 1);
  merge("t2", "bundle: DEMO-0003", 1);
  delete process.env.GIT_COMMITTER_DATE;
  git(dir, "update-ref", "refs/remotes/origin/next", "HEAD");
  return { dir };
}

test("workAhead counts the bundles on the first-parent line, the tasks they name and the oldest age", () => {
  const { dir } = repo();
  const now = Date.UTC(2026, 10, 28);
  const a = workAhead(dir, "dev", "next", now);
  assert.deepEqual(a, { commits: 3, bundles: 2, tasks: 3, direct: 1, oldestMs: 2 * DAY });
  assert.equal(aheadLine("next", "dev", a), "next is 3 tasks in 2 bundles and 1 commit landed without one ahead of dev, oldest 2d");
  assert.equal(aheadLine("next", "dev", { ...a, direct: 0, bundles: 1, tasks: 1 }), "next is 1 task in 1 bundle ahead of dev, oldest 2d");
  assert.equal(aheadLine("next", "dev", { ...a, bundles: 0 }), null);
  assert.equal(workAhead(dir, "dev", "dev", now), null);
  assert.equal(workAhead(dir, "dev", "nothing", now), null);
});

test("the dashboard says how far the work branch is ahead in bundles, and the commit count without them", () => {
  const w = world({ branches: { base: "main", work: "next" } });
  git(w.owner, "checkout", "-q", "-b", "next", "origin/main");
  git(w.owner, "checkout", "-q", "-b", "t1");
  commitIn(w.owner, "t1.txt");
  git(w.owner, "checkout", "-q", "next");
  git(w.owner, "merge", "-q", "--no-ff", "-m", "bundle: DEMO-0001, DEMO-0002", "t1");
  git(w.owner, "push", "-q", "origin", "next");
  git(w.env.proj, "fetch", "-q", "origin");
  assert.match(lkOkIn(w.env, w.env.proj, []), /^next is 2 tasks in 1 bundle ahead of main, oldest 0m$/m);
  const json = JSON.parse(lkOkIn(w.env, w.env.proj, ["--json"]));
  assert.equal(json.landAhead, 2);
  assert.deepEqual([json.landBundles.bundles, json.landBundles.tasks], [1, 2]);
  git(w.owner, "checkout", "-q", "-b", "plain", "origin/main");
  commitIn(w.owner, "plain.txt");
  git(w.owner, "push", "-q", "origin", "plain:next", "--force");
  git(w.env.proj, "fetch", "-q", "origin");
  assert.match(lkOkIn(w.env, w.env.proj, []), /^1 commit waiting to be merged into main$/m);
});

function world(extra = {}) {
  const env = setup();
  const origin = projectRepo(env, extra);
  const lane = makeLane(env, "a");
  const owner = path.join(env.root, "owner");
  git(env.root, "clone", "-q", origin, owner);
  return { env, origin, lane, owner };
}

function reviewed(w) {
  const { env, lane } = w;
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  lkOkIn(env, lane, ["start", id]);
  commitIn(lane, `${id}.txt`);
  const tip = git(lane, "rev-parse", "HEAD").trim();
  git(lane, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOkIn(env, lane, ["done", id]);
  git(lane, "checkout", "-q", "-B", "lane/a", "origin/main");
  return { id, tip };
}

function ownerMerges(w, id) {
  git(w.owner, "fetch", "-q", "origin");
  git(w.owner, "checkout", "-q", "-B", "main", "origin/main");
  git(w.owner, "merge", "-q", "--no-ff", "-m", `Merge branch 'review/${id}'`, `origin/review/${id}`);
  git(w.owner, "push", "-q", "origin", "main");
}

const heads = (w) => git(w.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/review/").trim().split("\n").filter(Boolean);
const tags = (w) => git(w.origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/tags/").trim().split("\n").filter(Boolean);
const reconcile = (w) => lkOkIn(w.env, w.env.proj, ["reconcile", "--apply"]);

test("with deleteMerged a landed task's branch goes once the base branch holds it; the others stay", () => {
  const w = world({ branches: { base: "main", deleteMerged: true } });
  const [a, b, c] = [reviewed(w), reviewed(w), reviewed(w)];
  ownerMerges(w, a.id);
  ownerMerges(w, c.id);
  lkOkIn(w.env, w.env.proj, ["set", b.id, "state=landed"]);
  const out = reconcile(w);
  assert.match(out, new RegExp(`^deleted merged branches: review/${a.id} review/${c.id}$`, "m"));
  assert.deepEqual(heads(w), [`review/${b.id}`]);
  assert.deepEqual(tags(w), []);
  assert.deepEqual(JSON.parse(lkOkIn(w.env, w.env.proj, ["reconcile", "--apply", "--json"])).deleted, []);
});

test("archiveTags keeps a tag at the tip of each branch it deletes", () => {
  const w = world({ branches: { base: "main", deleteMerged: true, archiveTags: true } });
  const a = reviewed(w);
  ownerMerges(w, a.id);
  reconcile(w);
  assert.deepEqual(heads(w), []);
  assert.deepEqual(tags(w), [`archive/${a.id} ${a.tip}`]);
});

test("without deleteMerged nothing is deleted", () => {
  const w = world({ branches: { base: "main" } });
  const a = reviewed(w);
  ownerMerges(w, a.id);
  assert.doesNotMatch(reconcile(w), /deleted merged/);
  assert.deepEqual(heads(w), [`review/${a.id}`]);
});

test("deleteMerged and archiveTags are booleans, and deleteMerged needs branches.base set under that name", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-cfg-"));
  const base = { project: "demo", idPrefix: "DEMO", store: { remote: "/x.git" } };
  const load = (extra) => {
    fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify({ ...base, ...extra }));
    return loadProject(dir, "/");
  };
  assert.deepEqual(load({ branches: { base: "dev" } }).branches, { deleteMerged: false, archiveTags: false });
  assert.deepEqual(load({ branches: { base: "dev", deleteMerged: true, archiveTags: true } }).branches, { deleteMerged: true, archiveTags: true });
  assert.throws(() => load({ integrationBranch: "dev", branches: { deleteMerged: true } }), /"branches.deleteMerged" needs "branches.base" set explicitly/);
  assert.throws(() => load({ branches: { deleteMerged: true } }), /needs "branches.base"/);
  assert.throws(() => load({ branches: { base: "dev", archiveTags: "yes" } }), /"branches.archiveTags" must be true or false/);
});
