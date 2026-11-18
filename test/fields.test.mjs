import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { lk, lkOk, setup, storeDir } from "./helpers.mjs";

const read = (env, id) => fs.readFileSync(path.join(storeDir(env), id.includes("-") && /\d/.test(id) ? "items" : "plans", `${id}.md`), "utf8");

test("estimate is accepted by new, set and batch and must be a positive number", () => {
  const env = setup();
  const id = lkOk(env, ["new", "task", "--title", "sized", "--estimate", "2.5"]);
  assert.match(read(env, id), /^estimate: 2\.5$/m);
  lkOk(env, ["set", id, "estimate=3"]);
  assert.match(read(env, id), /^estimate: 3$/m);
  for (const bad of ["0", "-1", "abc", "1e3"]) {
    const r = lk(env, ["set", id, `estimate=${bad}`]);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /estimate .* is not a positive number/);
  }
  assert.equal(lk(env, ["new", "task", "--title", "bad", "--estimate", "zero"]).status, 1);
  const file = path.join(env.root, "b.json");
  fs.writeFileSync(file, JSON.stringify([{ kind: "task", title: "b", estimate: 5, summary: "Plain words", internal: true }]));
  lkOk(env, ["new", "--batch", file]);
  const batch = read(env, "DEMO-0002");
  assert.match(batch, /^estimate: 5$/m);
  assert.match(batch, /^summary: Plain words$/m);
  assert.match(batch, /^internal: true$/m);
  fs.writeFileSync(file, JSON.stringify([{ kind: "task", title: "c", estimate: -2 }]));
  assert.equal(lk(env, ["new", "--batch", file]).status, 1);
});

test("plans take summary and an integer priority; internal must be true or false", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--title", "Alpha", "--summary", "The first thing", "--priority", "2"]);
  assert.match(read(env, "alpha"), /^summary: The first thing$/m);
  assert.match(read(env, "alpha"), /^priority: 2$/m);
  assert.equal(lk(env, ["set", "alpha", "priority=high"]).status, 1);
  assert.equal(lk(env, ["set", "alpha", "internal=maybe"]).status, 1);
  lkOk(env, ["set", "alpha", "internal=true"]);
});

test("landed_at is stamped when a task lands, by done, set or accept paths, and kept afterwards", () => {
  const env = setup();
  const a = lkOk(env, ["new", "task", "--title", "a"]);
  const b = lkOk(env, ["new", "task", "--title", "b"]);
  lkOk(env, ["claim", a]);
  assert.doesNotMatch(read(env, a), /landed_at/);
  lkOk(env, ["done", a, "--landed"]);
  const stamp = /^landed_at: (.+)$/m.exec(read(env, a))[1];
  assert.ok(Math.abs(Date.parse(stamp) - Date.now()) < 60000);
  lkOk(env, ["set", b, "state=landed"]);
  assert.match(read(env, b), /^landed_at: \d{4}-/m);
  lkOk(env, ["set", b, "state=open"]);
  assert.match(read(env, b), /^landed_at: /m);
  lkOk(env, ["set", b, "state=landed", "landed_at=2026-01-02T03:04:05.000Z"]);
  assert.match(read(env, b), /^landed_at: 2026-01-02T03:04:05.000Z$/m);
  assert.equal(lk(env, ["set", b, "landed_at=yesterday"]).status, 1);
});

test("answered_at is stamped when a question is answered", () => {
  const env = setup();
  const q = lkOk(env, ["ask", "--title", "which?", "--who", "user"]);
  lkOk(env, ["answer", q, "this one"]);
  assert.match(read(env, q), /^answered_at: \d{4}-\d{2}-\d{2}T/m);
});
