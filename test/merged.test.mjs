import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { git } from "./helpers.mjs";
import { judge, mergeVerdicts, recordedTips, resolveTargets, VERDICTS } from "../src/merged.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const runs = (...records) => `Body.\n\n## Runs\n\n${records.map((r) => `- 2026-01-01T00:00:00.000Z m:a ${r}`).join("\n")}\n`;
const task = (id, body = "", state = "review") => ({ stem: id, fm: { id, kind: "task", state }, body });

// A bare origin and a clone of it. Work happens in the clone; `push` publishes a branch.
function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lk-merged-")));
  const origin = path.join(root, "origin.git");
  git(root, "init", "--bare", "-q", "-b", "main", origin);
  const dir = path.join(root, "work");
  git(root, "clone", "-q", origin, dir);
  let n = 0;
  const r = {
    dir,
    commit(subject = `commit ${++n}`) {
      fs.writeFileSync(path.join(dir, `f${++n}.txt`), `${n}\n`);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", subject);
      return r.sha();
    },
    sha: (rev = "HEAD") => git(dir, "rev-parse", rev).trim(),
    time: (rev) => git(dir, "show", "-s", "--format=%cI", rev).trim(),
    on(branch, from) {
      git(dir, "checkout", "-q", ...(from ? ["-B", branch, from] : [branch]));
    },
    merge(branch, subject = `Merge branch '${branch}'`) {
      git(dir, "merge", "-q", "--no-ff", "-m", subject, branch);
      return r.sha();
    },
    push(...branches) {
      for (const b of branches) git(dir, "push", "-q", "--force", "origin", `${b}:refs/heads/${b}`);
      git(dir, "fetch", "-q", "--prune", "origin");
    },
    drop(branch) {
      git(dir, "push", "-q", "origin", `:refs/heads/${branch}`);
      git(dir, "fetch", "-q", "--prune", "origin");
    },
    verdicts(records, branches = ["main"], opts) {
      return mergeVerdicts(dir, records, resolveTargets(dir, branches).targets, opts);
    },
  };
  r.commit("init");
  r.push("main");
  return r;
}

// A review branch with two commits cut from main; returns its tip.
function work(r, id, { from = "main", subject } = {}) {
  r.on(`review/${id}`, from);
  r.commit(subject);
  const tip = r.commit(subject);
  r.push(`review/${id}`);
  r.on("main");
  return tip;
}

test("recordedTips reads the tip of commits= in the review run records only", () => {
  assert.deepEqual(recordedTips(""), { last: null, older: [] });
  assert.deepEqual(recordedTips(undefined), { last: null, older: [] });
  assert.deepEqual(recordedTips(runs(`review commits=${A}..${B} result=ok`)), { last: B, older: [] });
  assert.deepEqual(recordedTips(runs(`review commits=${A}...${B}`)), { last: B, older: [] });
  assert.deepEqual(recordedTips(runs("review commits=abc1234")), { last: "abc1234", older: [] });
  assert.deepEqual(recordedTips(runs(`review commits=${A}`, "open", `review commits=${B}`, `review commits=${C}`)), { last: C, older: [A, B] });
  assert.deepEqual(recordedTips(runs(`review commits=${A}`, "review result=again")), { last: null, older: [A] }, "the last review record names no commit");
  assert.deepEqual(recordedTips(runs(`landed commits=${A}`, `claimed commits=${B}`)), { last: null, older: [] }, "other states do not count");
  assert.deepEqual(recordedTips(runs("review commits=main..HEAD")), { last: null, older: [] }, "a symbolic name is not a commit");
  assert.deepEqual(recordedTips(runs(`review result=see commits=${A}`)), { last: null, older: [] }, "commits= inside the result text");
  assert.deepEqual(recordedTips(runs(`reviewed commits=${A}`)), { last: null, older: [] });
  assert.deepEqual(recordedTips(`- 2026-01-01T00:00:00.000Z m:a review commits=${A}\n`), { last: null, older: [] }, "outside ## Runs");
  assert.deepEqual(recordedTips(`${runs(`review commits=${A}`)}\n## Parked\n\n- t m:a review commits=${B}\n`), { last: A, older: [] }, "a later section");
});

test("judge: the rule table", () => {
  const commits = [{ sha: A, subject: "feat: x (DEMO-0001)" }];
  const branches = [{ name: "review/DEMO-0001-t2", sha: B }];
  const cases = [
    [{ branch: A, branchIn: true }, "merged", "branch", A],
    [{ branch: A, branchIn: true, last: B, lastIn: false }, "merged", "branch", A],
    [{ last: B, lastIn: true }, "merged", "recorded", B],
    [{ branch: A, last: B, lastIn: true }, "partly merged", "recorded", B],
    [{ branch: A, olderIn: [B, C] }, "partly merged", "older", C],
    [{ last: A, olderIn: [B] }, "partly merged", "older", B],
    [{ last: B, lastIn: true, commits, branches }, "merged", "recorded", B],
    [{ branch: C, commits }, "candidate", "subject", A],
    [{ commits, branches }, "candidate", "renamed", B],
    [{ branch: A }, "no evidence", null, null],
    [{ last: A }, "no evidence", null, null],
    [{}, "no evidence", null, null],
  ];
  for (const [facts, verdict, rule, tip] of cases) assert.deepEqual(judge(facts), { verdict, rule, tip }, JSON.stringify(facts));
  assert.deepEqual(VERDICTS, ["merged", "partly merged", "candidate", "no evidence"]);
});

test("resolveTargets keeps the existing branches in order, once each, and names the missing ones", () => {
  const r = repo();
  r.on("dev", "main");
  r.push("dev");
  const { targets, missing } = resolveTargets(r.dir, ["dev", null, "gone", "main", "dev", undefined, ""]);
  assert.deepEqual(targets.map((t) => t.branch), ["dev", "main"]);
  assert.equal(targets[1].ref, "refs/remotes/origin/main");
  assert.equal(targets[1].sha, r.sha("origin/main"));
  assert.deepEqual(missing, ["gone"]);
});

test("a review branch merged with a merge commit is merged, landed at that merge", () => {
  const r = repo();
  const tip = work(r, "DEMO-0001");
  r.commit();
  const merge = r.merge("review/DEMO-0001");
  r.commit();
  r.push("main");
  const [v] = r.verdicts([task("DEMO-0001")]);
  assert.deepEqual(v, { id: "DEMO-0001", verdict: "merged", rule: "branch", tip, target: "main", branch: tip, outside: null, commits: [], branches: [], landed: { commit: merge, at: r.time(merge) } });
});

test("a fast-forwarded branch lands at its own tip", () => {
  const r = repo();
  const tip = work(r, "DEMO-0001");
  git(r.dir, "merge", "-q", "--ff-only", "review/DEMO-0001");
  r.commit();
  r.push("main");
  const [v] = r.verdicts([task("DEMO-0001")]);
  assert.equal(v.verdict, "merged");
  assert.deepEqual(v.landed, { commit: tip, at: r.time(tip) });
});

test("a branch that reached the target through another branch lands at the merge on the first-parent line", () => {
  const r = repo();
  const tip = work(r, "DEMO-0001");
  r.commit();
  r.on("train", "main");
  r.merge("review/DEMO-0001", "train takes the task");
  r.commit();
  r.on("main");
  r.commit();
  const merge = r.merge("train");
  r.commit();
  r.push("main");
  const [v] = r.verdicts([task("DEMO-0001")]);
  assert.equal(v.verdict, "merged");
  assert.equal(v.tip, tip);
  assert.deepEqual(v.landed, { commit: merge, at: r.time(merge) });
});

test("without a branch, the tip of the last review record decides", () => {
  const r = repo();
  const base = r.sha();
  const tip = work(r, "DEMO-0001");
  const other = work(r, "DEMO-0002");
  const merge = r.merge("review/DEMO-0001");
  r.push("main");
  r.drop("review/DEMO-0001");
  r.drop("review/DEMO-0002");
  const [a, b, c, d] = r.verdicts([
    task("DEMO-0001", runs(`review commits=${base}..${tip}`)),
    task("DEMO-0002", runs(`review commits=${base}..${other}`)),
    task("DEMO-0003", runs(`review commits=${base}..${tip.slice(0, 10)}`)),
    task("DEMO-0004", runs(`review commits=${"d".repeat(40)}`)),
  ]);
  assert.deepEqual([a.verdict, a.rule, a.tip, a.branch], ["merged", "recorded", tip, null]);
  assert.deepEqual(a.landed, { commit: merge, at: r.time(merge) });
  assert.deepEqual([b.verdict, b.target, b.outside], ["no evidence", null, 2], "a recorded tip outside the target");
  assert.deepEqual([c.verdict, c.tip], ["merged", tip], "a short name resolves to the full one");
  assert.deepEqual([d.verdict, d.outside], ["no evidence", null], "a commit this checkout does not have");
});

test("a branch that moved on after its recorded tip was merged is partly merged, never merged", () => {
  const r = repo();
  const first = work(r, "DEMO-0001");
  r.merge("review/DEMO-0001");
  r.push("main");
  r.on("review/DEMO-0001");
  r.commit();
  r.commit();
  const moved = r.commit();
  r.push("review/DEMO-0001");
  r.on("main");
  const [last, older, none] = r.verdicts([
    task("DEMO-0001", runs(`review commits=${first}`)),
    task("DEMO-0001", runs(`review commits=${first}`, "open", `review commits=${moved}`)),
    task("DEMO-0001"),
  ]);
  assert.deepEqual([last.verdict, last.rule, last.tip, last.branch, last.outside, last.landed], ["partly merged", "recorded", first, moved, 3, null]);
  assert.deepEqual([older.verdict, older.rule, older.tip, older.outside], ["partly merged", "older", first, 3]);
  assert.deepEqual([none.verdict, none.rule, none.outside], ["candidate", "subject", 3], "without a record only the merge subject is left");
});

test("an older recorded tip in the target with the branch gone is partly merged", () => {
  const r = repo();
  const first = work(r, "DEMO-0001");
  r.merge("review/DEMO-0001");
  r.push("main");
  r.on("review/DEMO-0001");
  const moved = r.commit();
  r.on("main");
  r.drop("review/DEMO-0001");
  const [v] = r.verdicts([task("DEMO-0001", runs(`review commits=${first}`, `review commits=${moved}`))]);
  assert.deepEqual([v.verdict, v.rule, v.tip, v.branch, v.outside], ["partly merged", "older", first, null, 1]);
});

test("a subject or a renamed branch alone is a candidate, with its commits", () => {
  const r = repo();
  work(r, "DEMO-0001");
  const squash = r.commit("feat: the squashed work (DEMO-0001)");
  const taken = r.commit("take review/DEMO-0002 by hand");
  work(r, "DEMO-0003-t2");
  const merged = r.merge("review/DEMO-0003-t2");
  const quoted = r.commit("Merge branch 'review/DEMO-0004' into main");
  r.commit("fix (DEMO-0005) is not at the end");
  r.commit("feat: other (DEMO-00011)");
  r.commit("take review/DEMO-00061");
  r.push("main");
  const got = r.verdicts(["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004", "DEMO-0005", "DEMO-0006"].map((id) => task(id)));
  const [a, b, c, d, e, f] = got;
  assert.deepEqual([a.verdict, a.rule, a.tip, a.target, a.outside], ["candidate", "subject", squash, "main", 2]);
  assert.deepEqual(a.commits, [{ sha: squash, subject: "feat: the squashed work (DEMO-0001)" }]);
  assert.deepEqual(a.landed, { commit: squash, at: r.time(squash) });
  assert.deepEqual([b.verdict, b.rule, b.tip], ["candidate", "subject", taken]);
  assert.deepEqual([c.verdict, c.rule, c.landed.commit], ["candidate", "renamed", merged]);
  assert.deepEqual(c.branches, [{ name: "review/DEMO-0003-t2", sha: r.sha("origin/review/DEMO-0003-t2") }]);
  assert.deepEqual(c.commits.map((x) => x.sha), [merged], "the merge subject names the branch too");
  assert.deepEqual([d.verdict, d.tip], ["candidate", quoted]);
  assert.equal(e.verdict, "no evidence", "an id in the middle of a subject");
  assert.equal(f.verdict, "no evidence", "a longer id is another task");
  assert.ok(got.every((v) => v.verdict !== "merged"), "a name never merges");
});

test("a renamed branch outside the target is no evidence", () => {
  const r = repo();
  work(r, "DEMO-0001-t2");
  const [v] = r.verdicts([task("DEMO-0001")]);
  assert.deepEqual([v.verdict, v.branches], ["no evidence", []]);
});

test("only tasks in review are judged", () => {
  const r = repo();
  work(r, "DEMO-0001");
  r.merge("review/DEMO-0001");
  r.push("main");
  const records = [...["open", "claimed", "needs-input", "landed", "dropped"].map((s) => task("DEMO-0001", "", s)), { stem: "plan-a", fm: { kind: "plan", state: "review" }, body: "" }, { stem: "DEMO-0009", fm: { kind: "question", state: "review" }, body: "" }];
  assert.deepEqual(r.verdicts(records), []);
  assert.deepEqual(r.verdicts([...records, task("DEMO-0001")]).map((v) => v.id), ["DEMO-0001"]);
});

test("across targets the strongest verdict wins, and the first target on a tie", () => {
  const r = repo();
  work(r, "DEMO-0001");
  work(r, "DEMO-0002");
  work(r, "DEMO-0003");
  r.on("next", "main");
  r.merge("review/DEMO-0001");
  r.merge("review/DEMO-0002");
  r.commit("feat: by hand (DEMO-0003)");
  r.on("main");
  r.merge("review/DEMO-0001");
  r.push("main", "next");
  const tasks = ["DEMO-0001", "DEMO-0002", "DEMO-0003", "DEMO-0004"].map((id) => task(id));
  assert.deepEqual(r.verdicts(tasks, ["next", "main"]).map((v) => [v.verdict, v.target]), [["merged", "next"], ["merged", "next"], ["candidate", "next"], ["no evidence", null]]);
  const [a, b, c] = r.verdicts(tasks, ["main", "next"]);
  assert.deepEqual([a.verdict, a.target, a.landed.commit], ["merged", "main", r.sha("origin/main")]);
  assert.deepEqual([b.verdict, b.target], ["merged", "next"]);
  assert.deepEqual([c.verdict, c.target], ["candidate", "next"]);
});

test("no target gives no evidence for every review task", () => {
  const r = repo();
  const tip = work(r, "DEMO-0001");
  assert.deepEqual(r.verdicts([task("DEMO-0001")], ["gone"]), [{ id: "DEMO-0001", verdict: "no evidence", rule: null, tip: null, target: null, branch: null, outside: null, commits: [], branches: [], landed: null }]);
  assert.equal(r.verdicts([task("DEMO-0001")])[0].branch, tip);
});

test("another branch prefix is read the same way", () => {
  const r = repo();
  r.on("lanekit/task/DEMO-0001", "main");
  const tip = r.commit();
  r.on("main");
  r.merge("lanekit/task/DEMO-0001");
  const named = r.commit("take lanekit/task/DEMO-0002");
  r.push("main", "lanekit/task/DEMO-0001");
  const [a, b] = r.verdicts([task("DEMO-0001"), task("DEMO-0002")], ["main"], { prefix: "lanekit/task/" });
  assert.deepEqual([a.verdict, a.tip], ["merged", tip]);
  assert.deepEqual([b.verdict, b.tip], ["candidate", named]);
  assert.equal(r.verdicts([task("DEMO-0001")])[0].verdict, "no evidence", "the default prefix does not see it");
});

test("the local refs are read as they are: nothing is fetched", () => {
  const r = repo();
  work(r, "DEMO-0001");
  r.merge("review/DEMO-0001");
  git(r.dir, "push", "-q", "origin", "main");
  git(r.dir, "update-ref", "refs/remotes/origin/main", "origin/main~1");
  assert.equal(r.verdicts([task("DEMO-0001")])[0].verdict, "no evidence");
});
