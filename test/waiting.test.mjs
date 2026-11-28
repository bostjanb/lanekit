import assert from "node:assert/strict";
import test from "node:test";
import { lkOk, setup } from "./helpers.mjs";

test("the dashboard lists who else is waited on, with items and what they block, after Needs you", () => {
  const env = setup();
  for (const t of ["one", "two", "three"]) lkOk(env, ["new", "task", "--title", t]);
  lkOk(env, ["ask", "--title", "q1", "--who", "sam", "--blocks", "DEMO-0001,DEMO-0002"]);
  lkOk(env, ["ask", "--title", "q2", "--who", "sam", "--blocks", "DEMO-0003"]);
  lkOk(env, ["ask", "--title", "q3", "--who", "bob", "--blocks", "DEMO-0003"]);
  lkOk(env, ["ask", "--title", "q4", "--who", "user", "--blocks", "DEMO-0001"]);
  const lines = lkOk(env, []).split("\n");
  const at = lines.indexOf("waiting on others: sam 2 (blocks 3), bob 1 (blocks 1)");
  assert.equal(lines[at + 1], "");
  assert.ok(lines.indexOf("Needs you (1)") < at && at < lines.indexOf("Next up"));
  const json = JSON.parse(lkOk(env, ["--json"]));
  assert.deepEqual(json.waitingOnOthers, [{ who: "sam", count: 2, blocks: 3 }, { who: "bob", count: 1, blocks: 1 }]);
});

test("the waiting-on-others block shows the top five and is absent when only the user is waited on", () => {
  const env = setup();
  lkOk(env, ["ask", "--title", "mine", "--who", "user"]);
  assert.ok(!lkOk(env, []).includes("waiting on others"));
  lkOk(env, ["new", "task", "--title", "stuck"]);
  lkOk(env, ["set", "DEMO-0002", "state=needs-input"]);
  assert.match(lkOk(env, []), /\nwaiting on others: unassigned 1 \(blocks 0\)\n/);
  for (const who of ["a", "b", "c", "d", "e", "f", "g"]) lkOk(env, ["ask", "--title", `q ${who}`, "--who", who]);
  assert.match(lkOk(env, []), /\nwaiting on others: a 1 \(blocks 0\), b 1 \(blocks 0\), c 1 \(blocks 0\), d 1 \(blocks 0\), e 1 \(blocks 0\)\n/);
});

test("lk plans leaves resolved loose items out of the no-plan group", () => {
  const env = setup();
  lkOk(env, ["new", "plan", "--id", "alpha", "--title", "Alpha"]);
  lkOk(env, ["ask", "--title", "answered", "--who", "sam"]);
  lkOk(env, ["answer", "DEMO-0001", "yes"]);
  lkOk(env, ["new", "task", "--title", "landed"]);
  lkOk(env, ["claim", "DEMO-0002"]);
  lkOk(env, ["done", "DEMO-0002", "--landed"]);
  const none = lkOk(env, ["plans"]);
  assert.ok(!none.includes("(no plan)"), none);
  lkOk(env, ["ask", "--title", "still open", "--who", "sam"]);
  const out = lkOk(env, ["plans"]);
  assert.equal(out.split("\n").filter((l) => l.startsWith("(no plan)")).length, 1);
  assert.doesNotMatch(out, /answered|landed 1|answered 1/);
  assert.match(out, /\(no phase\): open 1/);
  assert.match(out, /DEMO-0003 open still open {2}waits_on=sam/);
  const json = JSON.parse(lkOk(env, ["plans", "--json"]));
  assert.deepEqual(json.at(-1).phases[0].counts, { open: 1 });
});
