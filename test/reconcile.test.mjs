import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commitIn, git, lkIn, lkOkIn, makeLane, projectRepo, remoteLog, setup, storeDir } from "./helpers.mjs";

const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");
const stateOf = (env, id) => /^state: (.*)$/m.exec(item(env, id))[1];

// A project with one lane and an owner's clone, where branches are merged by hand.
function world(extra = {}) {
  const env = setup();
  const origin = projectRepo(env, extra);
  const lane = makeLane(env, "a");
  const owner = path.join(env.root, "owner");
  git(env.root, "clone", "-q", origin, owner);
  return { env, lane, owner };
}

// A task taken to review in the lane, its two commits pushed as review/<id>. Returns the id.
function reviewed(w, { push = true, commits, newArgs = [], subject } = {}) {
  const { env, lane } = w;
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "work", ...newArgs]);
  lkOkIn(env, lane, ["start", id]);
  commitIn(lane, `${id}-1.txt`);
  commitIn(lane, `${id}-2.txt`);
  if (subject) git(lane, "commit", "-q", "--amend", "-m", subject);
  const tip = git(lane, "rev-parse", "HEAD").trim();
  if (push) git(lane, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOkIn(env, lane, ["done", id, ...(commits ? ["--commits", commits === true ? tip : commits] : [])]);
  git(lane, "checkout", "-q", "-B", "lane/a", "origin/main");
  return { id, tip };
}

function ownerMerges(w, ref, { into = "main", squash = null } = {}) {
  const { owner } = w;
  git(owner, "fetch", "-q", "origin");
  git(owner, "checkout", "-q", "-B", into, `origin/${into}`);
  if (squash) {
    git(owner, "merge", "-q", "--squash", `origin/${ref}`);
    git(owner, "commit", "-q", "-m", squash);
  } else git(owner, "merge", "-q", "--no-ff", "-m", `Merge branch '${ref}'`, `origin/${ref}`);
  git(owner, "push", "-q", "origin", into);
  return git(owner, "rev-parse", "HEAD").trim();
}

const configure = (w, extra) => fs.writeFileSync(path.join(w.env.proj, "lanekit.json"), JSON.stringify({ ...w.env.config, ...extra }));
const reconcile = (w, ...args) => lkIn(w.env, w.env.proj, ["reconcile", ...args]);
const ok = (w, ...args) => lkOkIn(w.env, w.env.proj, ["reconcile", ...args]);

test("the dry run prints the verdict table and writes nothing", () => {
  const w = world();
  const a = reviewed(w);
  const b = reviewed(w);
  ownerMerges(w, `review/${a.id}`);
  const before = remoteLog(w.env);
  const out = ok(w);
  assert.match(out, /^targets: origin\/main$/m);
  assert.match(out, new RegExp(`^merged: 1\\n  ${a.id}  branch ${a.tip.slice(0, 7)} in main, merged \\d{4}-`, "m"));
  assert.match(out, new RegExp(`^no evidence: 1\\n  ${b.id}$`, "m"));
  assert.match(out, /^dry run: lk reconcile --apply lands 1$/m);
  assert.equal(stateOf(w.env, a.id), "review");
  assert.deepEqual(remoteLog(w.env), before);
});

test("--apply lands the merged task with the merge time and a run record, in one commit; a second run writes nothing", () => {
  const w = world();
  const a = reviewed(w);
  const b = reviewed(w);
  const c = reviewed(w);
  const mergeA = ownerMerges(w, `review/${a.id}`);
  ownerMerges(w, `review/${b.id}`);
  const before = remoteLog(w.env).length;
  const out = ok(w, "--apply");
  assert.match(out, /^merged: 2$/m);
  assert.match(out, /^2 landed \(main\)$/m);
  assert.match(out, /^still in review: 1 without evidence \(lk reconcile lists them\)$/m);
  assert.equal(remoteLog(w.env).length, before + 1);
  assert.equal(remoteLog(w.env)[0], "reconcile: 2 landed (main)");
  const text = item(w.env, a.id);
  assert.match(text, /^state: landed$/m);
  const at = new Date(git(w.owner, "show", "-s", "--format=%cI", mergeA).trim()).toISOString();
  assert.match(text, new RegExp(`^landed_at: ${at.replaceAll(".", "\\.")}$`, "m"));
  assert.match(text, new RegExp(`^- \\S+ reconcile landed commits=${mergeA} — merged into main; evidence branch ${a.tip}$`, "m"));
  assert.match(text, /^claimed_by: m:a$/m);
  assert.match(text, /^review_at: /m);
  assert.equal(stateOf(w.env, c.id), "review");
  assert.equal(git(path.join(w.env.root, "project.git"), "rev-parse", `review/${a.id}`).trim(), a.tip, "no branch is deleted");
  const again = ok(w, "--apply");
  assert.match(again, /^nothing to reconcile$/m);
  assert.equal(remoteLog(w.env).length, before + 1);
  assert.match(ok(w), /^nothing to reconcile$/m);
  lkOkIn(w.env, w.env.proj, ["check"]);
});

test("with nothing in review it prints nothing to reconcile", () => {
  const w = world();
  assert.equal(ok(w, "--apply"), "nothing to reconcile");
  assert.equal(ok(w), "targets: origin/main\nnothing to reconcile");
});

test("a deleted branch is judged by the recorded commit; a branch that moved on is partly merged and stays", () => {
  const w = world();
  const a = reviewed(w, { commits: true });
  const b = reviewed(w, { commits: true });
  ownerMerges(w, `review/${a.id}`);
  ownerMerges(w, `review/${b.id}`);
  git(w.owner, "push", "-q", "origin", `:refs/heads/review/${a.id}`);
  git(w.lane, "checkout", "-q", "-B", "more", `origin/review/${b.id}`);
  commitIn(w.lane, "more.txt");
  git(w.lane, "push", "-q", "origin", `HEAD:refs/heads/review/${b.id}`);
  git(w.lane, "checkout", "-q", "-B", "lane/a", "origin/main");
  const out = ok(w, "--apply");
  assert.match(out, new RegExp(`${a.id}  recorded ${a.tip.slice(0, 7)} in main`));
  assert.match(out, /^1 landed \(main\)$/m);
  assert.match(out, /^still in review: 1 partly merged/m);
  assert.match(item(w.env, a.id), new RegExp(`evidence recorded ${a.tip}$`, "m"));
  assert.equal(stateOf(w.env, b.id), "review");
  assert.match(ok(w), new RegExp(`^partly merged: 1 \\(never landed by reconcile\\)\\n  ${b.id}  recorded ${b.tip.slice(0, 7)} in main; 1 commit outside$`, "m"));
  const refused = reconcile(w, "--apply", "--accept", b.id);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, new RegExp(`--accept ${b.id}: it is not a candidate \\(partly merged\\)`));
});

test("a candidate is listed with its commits and lands only when named in --accept", () => {
  const w = world();
  const a = reviewed(w);
  const b = reviewed(w);
  const squashA = ownerMerges(w, `review/${a.id}`, { squash: `feat: squashed (${a.id})` });
  ownerMerges(w, `review/${b.id}`, { squash: `feat: squashed too (${b.id})` });
  const dry = ok(w);
  assert.match(dry, new RegExp(`^candidate: 2 \\(land with --apply --accept <ids>\\)\\n  ${a.id}  in main: ${squashA.slice(0, 7)} feat: squashed \\(${a.id}\\)$`, "m"));
  assert.match(dry, /^nothing to reconcile$/m);
  assert.match(ok(w, "--apply"), /^nothing to reconcile\nstill in review: 2 candidate/);
  assert.equal(stateOf(w.env, a.id), "review");
  assert.match(ok(w, "--accept", a.id), new RegExp(`\\(accepted\\)$[\\s\\S]*^dry run: lk reconcile --apply --accept ${a.id} lands 1$`, "m"));
  assert.equal(stateOf(w.env, a.id), "review");
  const out = ok(w, "--apply", "--accept", a.id);
  assert.match(out, /^1 landed \(main\)$/m);
  assert.match(item(w.env, a.id), new RegExp(`reconcile landed commits=${squashA} — accepted as merged into main; evidence subject ${squashA}$`, "m"));
  assert.equal(stateOf(w.env, b.id), "review");
  assert.match(ok(w, "--apply", "--accept", a.id), /^nothing to reconcile$/m, "an accepted id that is landed is not an error");
});

test("--accept refuses what is not a candidate in review", () => {
  const w = world();
  const a = reviewed(w);
  const open = lkOkIn(w.env, w.env.proj, ["new", "task", "--title", "later"]);
  for (const [id, status, message] of [[a.id, 2, /is not a candidate \(no evidence\)/], [open, 2, /it is open, not review/], ["DEMO-0999", 1, /no such task/]]) {
    const r = reconcile(w, "--apply", "--accept", id);
    assert.equal(r.status, status);
    assert.match(r.stderr, message);
  }
});

test("claimed and open tasks are never touched, even when their branch is merged", () => {
  const w = world();
  const id = lkOkIn(w.env, w.env.proj, ["new", "task", "--title", "work"]);
  lkOkIn(w.env, w.lane, ["start", id]);
  commitIn(w.lane, "x.txt");
  git(w.lane, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  ownerMerges(w, `review/${id}`);
  assert.equal(ok(w, "--apply"), "nothing to reconcile");
  assert.equal(stateOf(w.env, id), "claimed");
});

test("a merged task with a red result lands and is reported as red", () => {
  const w = world();
  const id = lkOkIn(w.env, w.env.proj, ["new", "task", "--title", "work"]);
  lkOkIn(w.env, w.lane, ["start", id]);
  commitIn(w.lane, "x.txt");
  git(w.lane, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  const file = path.join(w.env.root, "result.txt");
  fs.writeFileSync(file, "built: x\nchecks: unit: 1/2\n");
  lkOkIn(w.env, w.lane, ["done", id, "--result-file", file]);
  ownerMerges(w, `review/${id}`);
  assert.match(ok(w, "--apply"), new RegExp(`${id}  branch .*\\(red result\\)$`, "m"));
  assert.equal(stateOf(w.env, id), "landed");
});

test("targets: the land branch and the integration branch that exist, plus --into; none is exit 1 naming the keys", () => {
  const w = world();
  const a = reviewed(w);
  const none = reviewed(w);
  configure(w, { integrationBranch: "main", landBranch: "next" });
  git(w.owner, "push", "-q", "origin", "origin/main:refs/heads/train");
  ownerMerges(w, `review/${a.id}`, { into: "train" });
  const dry = ok(w);
  assert.match(dry, /^warning: origin\/next does not exist; it is not a target$/m);
  assert.match(dry, /^targets: origin\/main$/m);
  assert.match(dry, /^nothing to reconcile$/m);
  const into = ok(w, "--into", "train", "--into", "gone", "--apply");
  assert.match(into, /^warning: origin\/gone does not exist/m);
  assert.match(into, /^1 landed \(train\)$/m);
  assert.match(item(w.env, a.id), /merged into train; evidence branch/);
  assert.equal(stateOf(w.env, none.id), "review");

  configure(w, { integrationBranch: "gone", landBranch: "gone-too" });
  const r = reconcile(w);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no target branch exists on origin \(landBranch gone-too, integrationBranch gone\)/);
});

test("a task that lands while the task it is stacked on stays in review gets a warning", () => {
  const w = world();
  const base = reviewed(w, { push: false });
  const { env, lane } = w;
  const id = lkOkIn(env, env.proj, ["new", "task", "--title", "on top"]);
  lkOkIn(env, lane, ["start", id]);
  commitIn(lane, "top.txt");
  git(lane, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
  lkOkIn(env, lane, ["done", id]);
  lkOkIn(env, env.proj, ["set", id, `stacked_on=${base.id}`]);
  ownerMerges(w, `review/${id}`);
  assert.match(ok(w, "--apply"), new RegExp(`^warning: ${id} lands, but ${base.id}, which it is stacked on, stays in review$`, "m"));
  assert.equal(stateOf(env, id), "landed");
});

test("--json holds the verdicts; --offline reads the refs of the last fetch and refuses --apply", () => {
  const w = world();
  const a = reviewed(w);
  ok(w);
  ownerMerges(w, `review/${a.id}`);
  const stale = JSON.parse(ok(w, "--offline", "--json"));
  assert.equal(stale.verdicts[0].verdict, "no evidence");
  const fresh = JSON.parse(ok(w, "--json"));
  assert.deepEqual([fresh.targets, fresh.missing, fresh.applied, fresh.landed], [["main"], [], false, []]);
  assert.deepEqual([fresh.verdicts[0].id, fresh.verdicts[0].verdict, fresh.verdicts[0].lands, fresh.verdicts[0].red], [a.id, "merged", true, false]);
  const r = reconcile(w, "--apply", "--offline");
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(ok(w, "--apply", "--json")).landed, [a.id]);
});

test("it runs from a lane, and from a project root that is no repository through a registered lane", () => {
  const w = world();
  const a = reviewed(w);
  ownerMerges(w, `review/${a.id}`);
  assert.match(lkOkIn(w.env, w.lane, ["reconcile"]), /lands 1$/m);
  fs.rmSync(path.join(w.env.proj, ".git"), { recursive: true });
  assert.match(ok(w, "--apply"), /^1 landed \(main\)$/m);
});

test("a task that lands while a gap it closes is still open gets the reminder", () => {
  const w = world({ gaps: { dir: "docs/gaps", prefix: "GAP" } });
  lkOkIn(w.env, w.env.proj, ["id", "GAP"]);
  const a = reviewed(w, { newArgs: ["--closes", "GAP-0001"] });
  fs.mkdirSync(path.join(w.env.proj, "docs/gaps"), { recursive: true });
  fs.writeFileSync(path.join(w.env.proj, "docs/gaps/GAP-0001.md"), "---\nid: GAP-0001\n---\n");
  ownerMerges(w, `review/${a.id}`);
  assert.match(ok(w, "--apply"), new RegExp(`^reminder: ${a.id} closes GAP-0001, which is still open`, "m"));
});
