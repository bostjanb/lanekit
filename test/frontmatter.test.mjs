import assert from "node:assert/strict";
import test from "node:test";
import { FrontmatterError, parse, serialise } from "../src/frontmatter.mjs";

const canonical = [
  "---",
  "id: DEMO-0001",
  "title: Plain title",
  "paths: [src/a/, src/b.ts]",
  "waits_on: user",
  "---",
  "",
  "Body with --- inside\n\n  and trailing spaces  ",
  "",
].join("\n");

test("canonical text round-trips byte for byte, key order and body included", () => {
  const { fm, body } = parse(canonical, "x.md");
  assert.deepEqual(Object.keys(fm), ["id", "title", "paths", "waits_on"]);
  assert.equal(serialise(fm, body), canonical);
});

test("values that need quoting survive parse after serialise", () => {
  const values = ["", " leading", "trailing ", "[bracket", '"quote', "colon: space", "a #hash", 'back\\slash and "quotes"', "plain", "has,comma"];
  const fm = { single: "x" };
  values.forEach((v, i) => (fm[`k${i}`] = v));
  fm.list = ["a", "b, c", "d]e", "", " sp", "[x", '"y', "p: q", "plain"];
  fm.empty = [];
  assert.deepEqual(parse(serialise(fm, ""), "x.md").fm, fm);
});

test("quoting is applied only when needed", () => {
  const text = serialise({ a: "plain", b: "a, b", c: ["a, b", "c"], d: "x: y", e: "" }, "");
  assert.equal(text, '---\na: plain\nb: a, b\nc: ["a, b", c]\nd: "x: y"\ne: ""\n---\n');
});

test("a malformed line is an error naming the file and line", () => {
  const text = "---\nid: ok\nthis line has no colon\n---\n";
  assert.throws(
    () => parse(text, "items/DEMO-0001.md"),
    (e) => e instanceof FrontmatterError && e.message.startsWith("items/DEMO-0001.md:3:"),
  );
});

test("unterminated quote, bad escape, unterminated list, trailing text and missing fences are errors", () => {
  for (const bad of ['k: "abc', 'k: "a\\qb"', "k: [a, b", 'k: "a" tail', "k: [a,,b]"]) {
    assert.throws(() => parse(`---\n${bad}\n---\n`, "f"), FrontmatterError, bad);
  }
  assert.throws(() => parse("---\nk: v\n", "f"), /f:2: missing closing/);
  assert.throws(() => parse("k: v\n", "f"), /f:1: expected opening/);
  assert.throws(() => parse("---\na: 1\na: 2\n---\n", "f"), /f:3: duplicate key a/);
});
