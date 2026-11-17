import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildState, findDefects } from "../src/items.mjs";
import { lk, lkOk, setup, storeDir } from "./helpers.mjs";

const rec = (id, extra = {}, kind = "task", file) => {
  const dir = kind === "plan" ? "plans" : "items";
  return {
    file: file ?? `${dir}/${id}.md`,
    stem: file ? path.basename(file, ".md") : id,
    dir,
    fm: { id, kind, title: `t ${id}`, state: kind === "plan" ? "active" : "open", created: "2026-01-01", ...extra },
    body: "",
  };
};
const defects = (records, { counters = { DEMO: 99 }, gaps = [] } = {}) =>
  findDefects(
    buildState({ config: { idPrefix: "DEMO" }, counters, gaps: new Map(gaps), problems: [] }, records),
  ).map((d) => d.msg);

test("a clean store has no defects", () => {
  assert.deepEqual(
    defects([rec("p", { phases: ["a"] }, "plan"), rec("DEMO-0001", { plan: "p", phase: "a", depends_on: ["GAP-0001"] })], {
      gaps: [["GAP-0001", "closed"]],
      counters: { DEMO: 99, GAP: 1 },
    }),
    [],
  );
});

test("check: malformed frontmatter names file and line, and the CLI exits 1", () => {
  const env = setup();
  lkOk(env, ["new", "task", "--title", "x"]);
  fs.writeFileSync(path.join(storeDir(env), "items", "DEMO-0002.md"), "---\nid: DEMO-0002\nbroken line\n---\n");
  const r = lk(env, ["check"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /malformed: items\/DEMO-0002\.md:3: expected "key: value"/);
  assert.equal(lk(env, ["status"]).status, 1);
});

test("check: unknown key", () => {
  assert.deepEqual(defects([rec("DEMO-0001", { colour: "red" })]), ["items/DEMO-0001.md: unknown key colour"]);
});

test("check: key not valid for the kind", () => {
  assert.deepEqual(defects([rec("DEMO-0001", { lane: "dev" }, "question")]), [
    "items/DEMO-0001.md: key lane is not valid for question",
  ]);
});

test("check: missing key", () => {
  const r = rec("DEMO-0001");
  delete r.fm.created;
  assert.deepEqual(defects([r]), ["items/DEMO-0001.md: missing key created"]);
});

test("check: id not matching the file name", () => {
  const r = rec("DEMO-0002", {}, "task", "items/DEMO-0001.md");
  assert.deepEqual(defects([r]), ["items/DEMO-0001.md: id DEMO-0002 does not match file name"]);
});

test("check: duplicate ids", () => {
  const msgs = defects([rec("DEMO-0001"), rec("DEMO-0001", {}, "task", "items/DEMO-0002.md")]);
  assert.ok(msgs.includes("duplicate id DEMO-0001: items/DEMO-0001.md, items/DEMO-0002.md"), msgs.join("\n"));
});

test("check: state invalid for the kind", () => {
  assert.deepEqual(defects([rec("DEMO-0001", { state: "answered" })]), [
    "items/DEMO-0001.md: state answered is not valid for task",
  ]);
  assert.deepEqual(defects([rec("DEMO-0001", { state: "landed" }, "question")]), [
    "items/DEMO-0001.md: state landed is not valid for question",
  ]);
});

test("check: unknown plan", () => {
  assert.deepEqual(defects([rec("DEMO-0001", { plan: "ghost" })]), ["items/DEMO-0001.md: unknown plan ghost"]);
});

test("check: unknown phase, only when the plan lists phases", () => {
  assert.deepEqual(
    defects([rec("p", { phases: ["a", "b"] }, "plan"), rec("DEMO-0001", { plan: "p", phase: "z" })]),
    ["items/DEMO-0001.md: phase z is not in plan p"],
  );
  assert.deepEqual(defects([rec("p", {}, "plan"), rec("DEMO-0001", { plan: "p", phase: "z" })]), []);
});

test("check: dependency on an unknown id", () => {
  assert.deepEqual(defects([rec("DEMO-0001", { depends_on: ["DEMO-0404"] })]), [
    "items/DEMO-0001.md: depends_on unknown id DEMO-0404",
  ]);
});

test("check: dependency cycle is printed", () => {
  const msgs = defects([
    rec("DEMO-0001", { depends_on: ["DEMO-0002"] }),
    rec("DEMO-0002", { depends_on: ["DEMO-0003"] }),
    rec("DEMO-0003", { depends_on: ["DEMO-0001"] }),
  ]);
  assert.deepEqual(msgs, ["dependency cycle: DEMO-0001 -> DEMO-0002 -> DEMO-0003 -> DEMO-0001"]);
  assert.deepEqual(defects([rec("DEMO-0001", { depends_on: ["DEMO-0001"] })]), [
    "dependency cycle: DEMO-0001 -> DEMO-0001",
  ]);
});

test("check: a non-resolved item depending on a dropped one", () => {
  const dropped = rec("DEMO-0001", { state: "dropped" });
  assert.deepEqual(defects([dropped, rec("DEMO-0002", { depends_on: ["DEMO-0001"] })]), [
    "items/DEMO-0002.md: depends on dropped DEMO-0001",
  ]);
  assert.deepEqual(defects([dropped, rec("DEMO-0002", { state: "landed", depends_on: ["DEMO-0001"] })]), []);
});

test("check: two claimed or review tasks with overlapping paths", () => {
  const msgs = defects([
    rec("DEMO-0001", { state: "claimed", claimed_by: "x", paths: ["src/a/"] }),
    rec("DEMO-0002", { state: "review", paths: ["src/a/b.ts"] }),
    rec("DEMO-0003", { state: "claimed", claimed_by: "y", paths: ["src/ab"] }),
  ]);
  assert.deepEqual(msgs, ["tasks DEMO-0001 and DEMO-0002 have overlapping paths"]);
});

test("check: a counter lower than the highest allocated number, and a missing one", () => {
  assert.deepEqual(defects([rec("DEMO-0007")], { counters: { DEMO: 3 } }), [
    "counter DEMO is 3 but the highest allocated number is 7",
  ]);
  assert.deepEqual(defects([rec("DEMO-0007")], { counters: {} }), [
    "counter DEMO is missing but the highest allocated number is 7",
  ]);
  assert.deepEqual(defects([], { counters: { GAP: 1 }, gaps: [["GAP-0005", "open"]] }), [
    "counter GAP is 1 but the highest allocated number is 5",
  ]);
});

test("check: a claimed task without claimed_by", () => {
  assert.deepEqual(defects([rec("DEMO-0001", { state: "claimed" })]), [
    "items/DEMO-0001.md: claimed task has no claimed_by",
  ]);
});
