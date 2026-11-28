import assert from "node:assert/strict";
import test from "node:test";
import { agentAdapter, DEFAULT_AGENT } from "../src/agents/index.mjs";
import { claudeCode } from "../src/agents/claude-code.mjs";
import { UsageError } from "../src/errors.mjs";

const base = { bin: "/opt/claude", session: "s-1", prompt: "do it", model: "m1", maxTurns: 7 };

test("the registry returns the Claude Code adapter by default and refuses unknown names", () => {
  assert.equal(DEFAULT_AGENT, "claude-code");
  assert.equal(agentAdapter("claude-code"), claudeCode);
  assert.throws(
    () => agentAdapter("nope"),
    (e) => e instanceof UsageError && /unknown agent "nope"; known agents: claude-code$/.test(e.message),
  );
});

test("newSession returns a fresh UUID each time", () => {
  const a = claudeCode.newSession();
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, claudeCode.newSession());
});

test("command starts a session with --session-id and resumes with --resume", () => {
  const flags = ["--model", "m1", "--max-turns", "7", "--output-format", "json", "--permission-mode", "auto"];
  assert.deepEqual(claudeCode.command({ ...base, resume: false }), { argv: ["/opt/claude", "-p", "do it", ...flags, "--session-id", "s-1"] });
  assert.deepEqual(claudeCode.command({ ...base, resume: true }), { argv: ["/opt/claude", "-p", "do it", ...flags, "--resume", "s-1"] });
});

const result = (o) => JSON.stringify({ type: "result", is_error: false, result: "done", num_turns: 3, total_cost_usd: 0.25, ...o });
const classify = (o) => claudeCode.classify({ code: 0, stdout: "", stderr: "", ...o });

test("classify: success reads summary, turns and cost", () => {
  const c = classify({ stdout: result() });
  assert.deepEqual(c, { ok: true, limit: false, turnLimit: false, lostSession: false, retryAt: null, errorText: "", summary: "done", turns: 3, cost: 0.25, costReported: true });
});

test("classify: a list of messages is read by its last entry; the older cost key counts", () => {
  const c = classify({ stdout: JSON.stringify([{ type: "system" }, { type: "result", result: "ok", num_turns: 2, cost_usd: 0.5 }]) });
  assert.equal(c.ok, true);
  assert.equal(c.turns, 2);
  assert.equal(c.cost, 0.5);
});

test("classify: a generic failure is neither a limit nor a lost session", () => {
  const c = classify({ code: 1, stdout: result({ is_error: true, result: "crashed" }), stderr: "boom" });
  assert.equal(c.ok, false);
  assert.equal(c.limit, false);
  assert.equal(c.lostSession, false);
  assert.equal(c.retryAt, null);
  assert.equal(c.errorText, "crashed\nboom");
});

test("classify: an is_error result with exit 0 is a failure; unparsable output is kept as the error text", () => {
  assert.equal(classify({ stdout: result({ is_error: true, result: "bad" }) }).ok, false);
  const c = classify({ code: 2, stdout: "not json", stderr: "oops" });
  assert.equal(c.ok, false);
  assert.equal(c.errorText, "not json\noops");
  assert.equal(c.turns, 0);
  assert.equal(c.cost, 0);
});

test("classify: every limit phrasing is a limit", () => {
  for (const text of ["Claude usage limit reached", "API rate limit hit", "The limit will reset soon", "limit reset at noon", "server overloaded", "HTTP 529", "HTTP 429"]) {
    const c = classify({ code: 1, stdout: result({ is_error: true, result: text }) });
    assert.equal(c.limit, true, text);
    assert.equal(c.retryAt, null, text);
  }
});

test("classify: a limit failure with output that is a success never counts as a limit", () => {
  assert.equal(classify({ stdout: result({ result: "we discussed the usage limit" }) }).limit, false);
});

test("classify: a stated reset time is returned, epoch seconds or ISO, and a past one is ignored", () => {
  const epoch = classify({ code: 1, stdout: result({ is_error: true, result: "usage limit reached|1999999999" }) });
  assert.equal(epoch.retryAt, new Date(1999999999 * 1000).toISOString());
  const iso = classify({ code: 1, stdout: result({ is_error: true, result: "rate limit, resets 2099-01-02T03:04:05Z" }) });
  assert.equal(iso.retryAt, "2099-01-02T03:04:05.000Z");
  const past = classify({ code: 1, stdout: result({ is_error: true, result: "usage limit reached|1700000000" }) });
  assert.equal(past.limit, true);
  assert.equal(past.retryAt, null);
});

test("classify: a lost session is told apart from a limit", () => {
  for (const text of ["No conversation found with session ID abc", "session abc not found"]) {
    const c = classify({ code: 1, stdout: result({ is_error: true, result: text }) });
    assert.equal(c.lostSession, true, text);
    assert.equal(c.limit, false, text);
  }
});
