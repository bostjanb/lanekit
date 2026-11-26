import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parse } from "../src/frontmatter.mjs";
import { appendSection } from "../src/items.mjs";
import { git, lk, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir } from "./helpers.mjs";

const models = { fast: "m-fast", standard: "m-std", deep: "m-deep" };
const read = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");
const commitCount = (env) => Number(git(env.remote, "rev-list", "--count", "main").trim());
const withAgent = (env) => fs.writeFileSync(path.join(env.proj, "lanekit.json"), JSON.stringify({ ...env.config, agent: { models } }));
const take = (env, extra = []) => lk(env, ["next", "--take", "--max-tier", "standard", "--as", "m:q", ...extra]);

test("lk park writes the same change as lk release, plus a Parked section with the note and patch", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "t", "--paths", "src/a/"]);
  lkOk(env, ["claim", id, "--as", "m:q"]);
  lkOk(env, ["release", id]);
  const releasedText = read(env, id);
  lkOk(env, ["claim", id, "--as", "m:q"]);
  const patch = path.join(env.root, `${id}.patch`);
  fs.writeFileSync(patch, "diff\n");
  const out = lkOk(env, ["park", id, "--note", "stopped at the turn limit", "--patch", patch]);
  assert.equal(out, `parked ${id} (patch ${patch})`);
  const a = parse(releasedText);
  const b = parse(read(env, id));
  assert.deepEqual(b.fm, a.fm);
  const at = b.body.indexOf("## Parked\n\n");
  assert.ok(at >= 0, b.body);
  const section = b.body.slice(at + "## Parked\n\n".length).replace(/\n$/, "");
  assert.equal(b.body, appendSection(a.body, "Parked", section));
  const [note, where, by] = section.split("\n\n");
  assert.equal(note, "stopped at the turn limit");
  assert.equal(where, `Patch: ${patch}`);
  assert.match(by, /^Parked by m:q at \d{4}-\d\d-\d\dT/);
  assert.match(git(env.remote, "log", "-1", "--format=%s", "main"), new RegExp(`^park\\(${id}\\): t`));
});

test("lk park needs a claimed task, a note and an existing patch file, and writes nothing otherwise", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "t"]);
  const before = commitCount(env);
  const open = lk(env, ["park", id, "--note", "n"]);
  assert.equal(open.status, 2);
  assert.match(open.stderr, new RegExp(`${id} is open, not claimed`));
  lkOk(env, ["claim", id, "--as", "m:q"]);
  const claimed = commitCount(env);
  assert.equal(claimed, before + 1);
  assert.equal(lk(env, ["park", id]).status, 1);
  assert.equal(lk(env, ["park", id, "--note", "  "]).status, 1);
  assert.match(lk(env, ["park", id, "--note", "n", "--patch", path.join(env.root, "none.patch")]).stderr, /no such file/);
  assert.equal(commitCount(env), claimed);
  assert.equal(lkOk(env, ["park", id, "--note", "nothing changed"]), `parked ${id}`);
  assert.doesNotMatch(read(env, id), /^Patch:/m);
});

test("inside a lane, lk park sets the lane's activity to idle", () => {
  const env = setup();
  projectRepo(env, { agent: { models } });
  const lane = makeLane(env, "a");
  const id = lkOk(env, ["new", "task", "--title", "t", "--tier", "standard"]);
  lkOkIn(env, lane, ["next", "--take", "--max-tier", "standard"]);
  assert.equal(JSON.parse(git(env.remote, "show", "main:activity/m/a.json")).activity, `building ${id}`);
  lkOkIn(env, lane, ["park", id, "--note", "n"]);
  assert.equal(JSON.parse(git(env.remote, "show", "main:activity/m/a.json")).activity, "idle");
  assert.match(read(env, id), /^state: open$/m);
});

test("--take refuses while the actor holds a claimed task, unless --allow-held; a parked task is not held", () => {
  const env = setup();
  withAgent(env);
  const [a, b, c] = ["a", "b", "c"].map((p, i) => lkOk(env, ["new", "task", "--title", p, "--tier", "standard", "--priority", String(10 + i), "--paths", `src/${p}/`]));
  assert.equal(take(env).stdout.trim(), `${a}:-:m-std`);
  const before = commitCount(env);
  const held = take(env);
  assert.equal(held.status, 2);
  assert.match(held.stderr, new RegExp(`m:q still holds ${a}; finish, park or release it first, or pass --allow-held`));
  assert.equal(commitCount(env), before);
  assert.equal(lk(env, ["next", "--take", "--max-tier", "standard", "--as", "n:other"]).stdout.trim(), `${b}:-:m-std`);
  assert.equal(take(env, ["--allow-held"]).stdout.trim(), `${c}:-:m-std`);
  for (const id of [a, b, c]) lkOk(env, ["park", id, "--note", "n"]);
  assert.equal(take(env).stdout.trim(), `${a}:-:m-std`);
});

test("--take --skip passes over the named tasks", () => {
  const env = setup();
  withAgent(env);
  const [a, b, c] = ["a", "b", "c"].map((p, i) => lkOk(env, ["new", "task", "--title", p, "--tier", "standard", "--priority", String(10 + i), "--paths", `src/${p}/`]));
  assert.equal(take(env, ["--skip", `${a}, ${b}`]).stdout.trim(), `${c}:-:m-std`);
  lkOk(env, ["park", c, "--note", "n"]);
  assert.equal(take(env, ["--skip", `${a},${b},${c}`]).status, 3);
});
