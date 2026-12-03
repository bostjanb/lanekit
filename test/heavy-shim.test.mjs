import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HELD_ENV, SHIM_ENV, agentEnv, shimNames } from "../src/heavy.mjs";
import { tryLock } from "../src/lock.mjs";
import { lkIn, lkOk, lkOkIn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");

// A directory with a real `tool` that records its arguments and the held locks, then exits 3.
function world() {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR, "shim-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const seen = path.join(root, "seen");
  fs.writeFileSync(path.join(bin, "tool"), `#!/bin/sh\necho "$* held=$${HELD_ENV}" >> '${seen}'\nexit 3\n`, { mode: 0o755 });
  const home = path.join(root, "home");
  const heavy = { home, actor: "laptop:a", prefixes: ["tool test", "npx vitest"], slots: 1 };
  const dir = path.join(root, "shim");
  const env = agentEnv(heavy, dir, { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  return { root, bin, seen, home, heavy, dir, env };
}

function run(cmd, args, env) {
  const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise((resolve) => child.on("close", (status) => resolve({ status, stderr })));
  return { child, done, stderr: () => stderr };
}

const seen = (w) => (fs.existsSync(w.seen) ? fs.readFileSync(w.seen, "utf8") : "");
const holdSlot = (w) => tryLock(w.home, "heavy", { actor: "laptop:b", command: "pnpm test", since: "2026-01-01T00:00:00.000Z" }).release;

test("the shim has one script per first word of the heavy prefixes, first on PATH, and the agent does not inherit a held slot", () => {
  assert.deepEqual(shimNames(["pnpm test", "  npx vitest", "pnpm -r build", "turbo run test", "./x.sh", ""]), ["pnpm", "npx", "turbo"]);
  const w = world();
  assert.deepEqual(fs.readdirSync(w.dir).sort(), ["npx", "tool"]);
  assert.equal(w.env.PATH.split(path.delimiter)[0], w.dir);
  assert.deepEqual(JSON.parse(w.env[SHIM_ENV]), w.heavy);
  const inherited = agentEnv(w.heavy, w.dir, { PATH: "/bin", [HELD_ENV]: "heavy,other" });
  assert.equal(inherited[HELD_ENV], "other");
  const none = agentEnv({ ...w.heavy, prefixes: [] }, path.join(w.root, "none"), { PATH: "/bin", [HELD_ENV]: "heavy" });
  assert.deepEqual(none, { PATH: "/bin" });
  assert.equal(fs.existsSync(path.join(w.root, "none")), false);
});

test("an env file for the agent sources its own one first and puts the shim first on PATH again", () => {
  const w = world();
  const own = path.join(w.root, "own.sh");
  fs.writeFileSync(own, "export FROM_OWN=1\n");
  const env = agentEnv(w.heavy, w.dir, { PATH: "/usr/bin:/bin", CLAUDE_ENV_FILE: own }, { envFile: "CLAUDE_ENV_FILE" });
  assert.equal(env.CLAUDE_ENV_FILE, `${w.dir}.sh`);
  const r = spawnSyncSh(`PATH=/usr/bin:/bin; . "$CLAUDE_ENV_FILE"; echo "$FROM_OWN $PATH"`, env);
  assert.equal(r, `1 ${w.dir}:/usr/bin:/bin`);
});

function spawnSyncSh(script, env) {
  return spawnSync("sh", ["-c", script], { env, encoding: "utf8" }).stdout.trim();
}

test("a heavy command through the shim waits for the slot with the waiting line on stderr, then runs with the slot held", async () => {
  const w = world();
  const release = holdSlot(w);
  const p = run(path.join(w.dir, "tool"), ["test", "--all"], w.env);
  try {
    await waitFor(() => /waiting for laptop:b \(pnpm test\) since 2026-01-01T00:00:00.000Z/.test(p.stderr()), "the waiting line");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(seen(w), "");
  } finally {
    release();
  }
  const r = await p.done;
  assert.equal(r.status, 3);
  assert.equal(seen(w), "test --all held=heavy\n");
  assert.equal(fs.existsSync(path.join(w.home, "locks", "heavy")), false);
});

test("a command of a shimmed name that matches no prefix runs at once, without the slot", async () => {
  const w = world();
  const release = holdSlot(w);
  try {
    const r = await run(path.join(w.dir, "tool"), ["lint"], w.env).done;
    assert.equal(r.status, 3);
    assert.equal(r.stderr, "");
    assert.equal(seen(w), "lint held=\n");
  } finally {
    release();
  }
});

test("under a process that holds the slot (lk precheck, the gate, lk exclusive) the shim does not take it twice", async () => {
  const w = world();
  const release = holdSlot(w);
  try {
    const r = await run(path.join(w.dir, "tool"), ["test"], { ...w.env, [HELD_ENV]: "heavy" }).done;
    assert.equal(r.status, 3);
    assert.equal(r.stderr, "");
  } finally {
    release();
  }
});

test("lk precheck in a shimmed shell takes the slot once and its heavy command runs through the shim", () => {
  const env = setup();
  projectRepo(env, { precheck: ["tool test"] });
  const w = world();
  writeMachine(env, { runner: { heavy: ["tool test"] } });
  const dir = makeLane(env, "a");
  lkOkIn(env, env.proj, ["new", "task", "--title", "work"]);
  lkOkIn(env, dir, ["start"]);
  fs.writeFileSync(path.join(w.bin, "tool"), `#!/bin/sh\necho "held=$${HELD_ENV}" >> '${w.seen}'\n`, { mode: 0o755 });
  const shimmed = agentEnv({ ...w.heavy, home: path.join(env.root, "home-a") }, w.dir, { PATH: w.env.PATH.split(path.delimiter).slice(1).join(path.delimiter) });
  const r = lkIn(env, dir, ["precheck"], "a", { PATH: shimmed.PATH, [SHIM_ENV]: shimmed[SHIM_ENV] });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(seen(w), "held=heavy\n");
});

test("the runner starts the agent with the shim, so its heavy command takes the slot", () => {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  const w = world();
  writeMachine(env, { runner: { bin: FAKE, minFreeMemMb: 0, minFreeDiskGb: 0, heavy: ["tool test"] } });
  const lane = makeLane(env, "s", ["--kind", "server"]);
  lkOk(env, ["new", "task", "--title", "work", "--lane", "server"]);
  const scenario = path.join(env.root, "scenario.json");
  const envFile = path.join(env.root, "env-file");
  const step = { shell: `tool test; echo "$CLAUDE_ENV_FILE" > '${envFile}'; true`, commit: [{ file: "a.txt" }], outcome: { status: "done", summary: "ok" } };
  fs.writeFileSync(scenario, JSON.stringify({ steps: [step] }));
  const r = lkIn(env, lane, ["run", "--once"], "a", { FAKE_SCENARIO: scenario, PATH: `${w.bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(seen(w), "test held=heavy\n");
  const shim = path.join(env.root, "home-a", "runs", "demo", "s.shim");
  assert.equal(fs.readFileSync(envFile, "utf8").trim(), `${shim}.sh`);
  assert.ok(fs.existsSync(path.join(shim, "tool")));
  assert.match(fs.readFileSync(path.join(storeDir(env), "items", "DEMO-0001.md"), "utf8"), /^state: review$/m);
});
