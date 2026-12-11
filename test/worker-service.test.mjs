import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { commitIn, git, homeEnv, lk, lkIn, lkOk, lkOkIn, lkSpawn, makeLane, projectRepo, setup, storeDir, waitFor, writeMachine } from "./helpers.mjs";
import { unitText } from "../src/service/systemd.mjs";
import { plistText } from "../src/service/launchd.mjs";
import { startOf } from "../src/lock.mjs";
import { memoryCap, workerMemoryCap } from "../src/service/index.mjs";
import { parseProfile } from "../src/profile.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-service.mjs");
const LK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "lk.mjs");
const user = os.userInfo().username;
const uid = process.getuid();

// A project and a temporary HOME; every program the service commands run is the fake one.
function world(platform = "linux") {
  const env = setup();
  projectRepo(env, { run: { models: { default: "m1" } } });
  writeMachine(env, { runner: { minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const home = path.join(env.root, "user-home");
  fs.mkdirSync(home);
  const log = path.join(env.root, "service.log");
  const w = { env, home, log, platform };
  w.lk = (args, rules = []) => lkIn(env, env.proj, ["worker", ...args], "a", { HOME: home, LANEKIT_SERVICE_RUNNER: FAKE, LANEKIT_SERVICE_PLATFORM: platform, FAKE_SERVICE_LOG: log, FAKE_SERVICE_RULES: JSON.stringify(rules) });
  w.ok = (args, rules) => {
    const r = w.lk(args, rules);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  w.calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  return w;
}

const unit = (w) => path.join(w.home, ".config", "systemd", "user", "lanekit-worker.service");
const plist = (w) => path.join(w.home, "Library", "LaunchAgents", "dev.lanekit.worker.plist");
const active = [{ match: "systemctl --user show", stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=4242\n" }];

test("install on Linux writes the user unit, enables it and turns lingering on", () => {
  const w = world();
  const out = w.ok(["install"], [{ match: "loginctl show-user", stdout: "no\n" }]);
  assert.match(out, /^installed .*lanekit-worker\.service and started the worker$/);
  const text = fs.readFileSync(unit(w), "utf8");
  assert.match(text, /^WorkingDirectory=/m);
  assert.ok(text.includes(`WorkingDirectory=${w.env.proj}\n`));
  assert.ok(text.includes(`ExecStart="${process.execPath}" "${fs.realpathSync(LK)}" run\n`));
  assert.match(text, /^Restart=on-failure$/m);
  assert.match(text, /^WantedBy=default\.target$/m);
  assert.match(text, /^Environment="PATH=/m);
  assert.deepEqual(w.calls(), [
    "systemctl --user daemon-reload",
    "systemctl --user enable --now lanekit-worker.service",
    `loginctl show-user ${user} --property=Linger --value`,
    `loginctl enable-linger ${user}`,
  ]);
  assert.equal(fs.existsSync(path.join(w.home, "Library")), false);
});

test("install leaves lingering alone when it is on, and prints the command when it cannot turn it on", () => {
  const w = world();
  w.ok(["install"], [{ match: "loginctl show-user", stdout: "yes\n" }]);
  assert.equal(w.calls().some((c) => c.includes("enable-linger")), false);
  const denied = world();
  const out = denied.ok(["install"], [{ match: "loginctl enable-linger", code: 1, stderr: "Access denied" }]);
  assert.match(out, new RegExp(`run once: sudo loginctl enable-linger ${user}$`));
});

test("install reports a systemctl that fails and still names what it wrote", () => {
  const w = world();
  const out = w.ok(["install"], [{ match: "systemctl --user enable", code: 1, stderr: "Failed to connect to bus" }]);
  assert.match(out, /systemctl enable failed: Failed to connect to bus/);
  assert.ok(fs.existsSync(unit(w)));
});

test("install --dry-run prints the unit and the commands and touches nothing", () => {
  const w = world();
  const out = w.ok(["install", "--dry-run"]);
  assert.match(out, /^would run, in order:\n  write .*lanekit-worker\.service\n  systemctl --user daemon-reload\n  systemctl --user enable --now lanekit-worker\.service\n  loginctl show-user /);
  assert.match(out, /\[Service\]/);
  assert.equal(fs.existsSync(unit(w)), false);
  assert.deepEqual(w.calls(), []);
});

test("install on macOS writes the launch agent and loads it in the gui domain", () => {
  const w = world("darwin");
  w.ok(["install"]);
  const text = fs.readFileSync(plist(w), "utf8");
  assert.match(text, /<key>Label<\/key>\s*<string>dev\.lanekit\.worker<\/string>/);
  assert.ok(text.includes(`<string>${process.execPath}</string>\n    <string>${fs.realpathSync(LK)}</string>\n    <string>run</string>`));
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.ok(text.includes(path.join(storeHome(w), "logs", "worker.log")));
  assert.deepEqual(w.calls(), [`launchctl bootout gui/${uid}/dev.lanekit.worker`, `launchctl bootstrap gui/${uid} ${plist(w)}`]);
  assert.equal(fs.existsSync(path.join(w.home, ".config")), false);
});

const storeHome = (w) => path.join(w.env.root, "home-a");

test("a unit and a plist escape what a path may hold", () => {
  const cfg = { workdir: "/work/100% dir", node: "/usr/bin/node", lk: '/opt/lk "x"/lk.mjs', env: { PATH: "/a b:/c&d" }, logFile: "/l<g>", home: "/h" };
  const text = unitText(cfg);
  assert.ok(text.includes("WorkingDirectory=/work/100%% dir\n"));
  assert.ok(text.includes('ExecStart="/usr/bin/node" "/opt/lk \\"x\\"/lk.mjs" run'));
  assert.ok(text.includes('Environment="PATH=/a b:/c&d"'));
  const xml = plistText(cfg);
  assert.ok(xml.includes("<string>/a b:/c&amp;d</string>"));
  assert.ok(xml.includes("<string>/l&lt;g&gt;</string>"));
});

test("uninstall stops and removes the unit or the agent", () => {
  const w = world();
  w.ok(["install"]);
  fs.writeFileSync(log(w), "");
  w.ok(["uninstall"]);
  assert.equal(fs.existsSync(unit(w)), false);
  assert.deepEqual(w.calls(), ["systemctl --user disable --now lanekit-worker.service", "systemctl --user daemon-reload"]);
  const m = world("darwin");
  m.ok(["install"]);
  fs.writeFileSync(log(m), "");
  m.ok(["uninstall"]);
  assert.equal(fs.existsSync(plist(m)), false);
  assert.deepEqual(m.calls(), [`launchctl bootout gui/${uid}/dev.lanekit.worker`]);
});

const log = (w) => w.log;

test("start asks the service manager, and says how to install when it cannot", () => {
  const w = world();
  w.ok(["start"]);
  assert.deepEqual(w.calls(), ["systemctl --user start lanekit-worker.service"]);
  const missing = w.lk(["start"], [{ match: "systemctl --user start", code: 5, stderr: "Unit lanekit-worker.service not found." }]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /could not start the worker: Unit lanekit-worker\.service not found\..*lk worker install/);
  const m = world("darwin");
  m.ok(["start"]);
  assert.deepEqual(m.calls(), [`launchctl kickstart gui/${uid}/dev.lanekit.worker`]);
});

test("stop lets the running tasks finish with one SIGINT, stop --now sends a second one to park them", () => {
  const w = world();
  assert.match(w.ok(["stop"], active), /^stopping: the running tasks finish first/);
  assert.deepEqual(w.calls(), ["systemctl --user show lanekit-worker.service --property=LoadState,ActiveState,SubState,MainPID", "systemctl --user kill --signal=SIGINT --kill-whom=main lanekit-worker.service"]);
  const n = world();
  assert.match(n.ok(["stop", "--now"], active), /^stopping now: the running tasks are parked/);
  assert.equal(n.calls().filter((c) => c.includes("kill --signal=SIGINT")).length, 2);
  fs.writeFileSync(w.log, "");
  assert.equal(w.ok(["stop"], [{ match: "systemctl --user show", stdout: "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\n" }]), "the worker is stopped");
  assert.equal(w.calls().some((c) => c.includes("kill")), false);
  const m = world("darwin");
  m.ok(["stop", "--now"], [{ match: "launchctl print", stdout: "state = running\n\tpid = 99\n" }]);
  assert.equal(m.calls().filter((c) => c === `launchctl kill SIGINT gui/${uid}/dev.lanekit.worker`).length, 2);
});

// The service runs as this test process, whose pid lives, and holds the run lock of the lanes
// `work` names: { "<project>-<lane>": the files of the lane under runs/ }.
const PID = process.pid;
const asService = [{ match: "systemctl --user show", stdout: `LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${PID}\n` }];
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const kills = (w) => w.calls().filter((c) => c.includes("kill --signal=SIGINT")).length;

function working(w) {
  const home = storeHome(w);
  const runs = (...p) => path.join(home, "runs", ...p);
  const now = new Date().toISOString();
  for (const key of ["demo-a", "demo-b", "other-a"]) write(path.join(home, "locks", `run-${key}.lock`), String(PID));
  write(path.join(home, "locks", "run-demo-c.lock"), String(process.ppid));
  write(runs("demo", "a.json"), JSON.stringify({ id: "DEMO-0001", phase: "review" }));
  write(path.join(storeDir(w.env), "activity", "m", "a.json"), JSON.stringify({ activity: "review of DEMO-0001", since: now, heartbeat: now, heartbeatSec: 600 }));
  const phase = "bundle gate 1/4:";
  write(runs("demo", "b.bundle.json"), JSON.stringify({ pid: PID, start: startOf(PID) ?? undefined, phase, ids: ["DEMO-0002"], activity: `${phase} DEMO-0002`, since: now }));
  write(runs("other", "a.json"), JSON.stringify({ id: "OTH-0007", phase: "implement" }));
  writeMachine(w.env, { runner: { minFreeMemMb: 0, minFreeDiskGb: 0 }, projects: [{ name: "demo", path: w.env.proj }, { name: "other", path: w.env.proj }] });
}

const WORK = ["  demo:a review of DEMO-0001", "  demo:b bundle gate 1/4: DEMO-0002", "  other:a OTH-0007 (implement)"];

test("a second stop without --now sends no signal and names the tasks the worker waits for", () => {
  const w = world();
  working(w);
  const first = w.ok(["stop"], asService).split("\n");
  assert.match(first[0], /^stopping: the running tasks finish first/);
  assert.deepEqual(first.slice(1), WORK);
  assert.equal(kills(w), 1);

  const second = w.ok(["stop"], asService).split("\n");
  assert.match(second[0], /^a stop is pending since \S+Z, no signal sent; the worker waits for:$/);
  assert.deepEqual(second.slice(1), [...WORK, "lk worker stop --now parks them"]);
  const json = JSON.parse(w.ok(["stop", "--json"], asService));
  assert.deepEqual([json.signalled, json.pending, json.waitsFor[1]], [false, true, { project: "demo", lane: "b", doing: "bundle gate 1/4: DEMO-0002" }]);
  assert.match(w.ok(["status"], asService), /^stopping when its running tasks have ended, since \S+Z$/m);
  assert.equal(kills(w), 1, "no stop but the first sent a signal");

  // --now is the second interrupt of a worker that is stopping: one more, not two.
  assert.match(w.ok(["stop", "--now"], asService), /^stopping now: /);
  assert.equal(kills(w), 2);
  assert.match(w.ok(["stop"], asService), /^the worker is stopping now, since \S+Z, no signal sent; the worker waits for:/);
  assert.equal(kills(w), 2);
});

test("a pending stop is that of the worker that runs now: another pid, or the pid started again, is signalled", () => {
  const w = world();
  const file = path.join(storeHome(w), "host", "worker-stop.json");
  w.ok(["stop"], asService);
  assert.match(w.ok(["stop"], asService), /no signal sent; no task runs, so the worker ends in a moment$/);
  write(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), pid: PID + 1 }));
  assert.match(w.ok(["stop"], asService), /^stopping: /);
  if (startOf(PID)) {
    write(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), start: startOf(PID) - 100 }));
    assert.match(w.ok(["stop"], asService), /^stopping: /);
  }
});

test("a stop whose signal fails says so and is not pending", () => {
  const w = world();
  const r = w.lk(["stop"], [...asService, { match: "systemctl --user kill", code: 1, stderr: "Failed to connect to bus" }]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not signal the worker: Failed to connect to bus/);
  assert.match(w.ok(["stop"], asService), /^stopping: /);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const kill = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

// A project with a dev lane `a` and two tasks in review, whose gate, a heavy command, starts
// a child, a grandchild of its own in the background and runs until the file `go` is there.
// `escape` adds a process in a group of its own whose parent is gone.
function gated({ escape = false, bundleBlock = { min: 2 } } = {}) {
  const env = setup();
  const at = (name) => path.join(env.root, name);
  const start = `const c = require("child_process").spawn("sleep", ["600"], { detached: true, stdio: "inherit" }); require("fs").writeFileSync("${at("escaped")}", String(c.pid)); c.unref();`;
  fs.writeFileSync(at("gate.sh"), [`echo $$ > ${at("gate")}`, `(sleep 600 & echo $! > ${at("behind")})`, `sh -c 'trap "" TERM; echo $$ > ${at("stubborn")}; while :; do sleep 1; done' &`, ...(escape ? [`"${process.execPath}" -e '${start}'`, "sleep 1"] : []), `echo x > tracked.txt; touch ${at("up")}`, `while [ ! -e ${at("go")} ]; do sleep 0.1; done`].join("\n"));
  const origin = projectRepo(env, { gate: [`sh ${at("gate.sh")}`], run: { models: { default: "m1" } }, bundle: bundleBlock });
  writeMachine(env, { runner: { heavy: ["sh "], minFreeMemMb: 0, minFreeDiskGb: 0 } });
  const lane = makeLane(env, "a");
  const clone = at("work");
  git(env.root, "clone", "-q", origin, clone);
  const ids = ["tracked.txt", "two.txt"].map((file) => {
    const id = lkOk(env, ["new", "task", "--title", `add ${file}`]);
    git(clone, "checkout", "-q", "-B", "t", "origin/main");
    commitIn(clone, file);
    git(clone, "push", "-q", "origin", `HEAD:refs/heads/review/${id}`);
    lkOk(env, ["set", id, "state=review"]);
    return id;
  });
  const pids = (...names) => names.filter((n) => fs.existsSync(at(n))).map((n) => Number(fs.readFileSync(at(n), "utf8")));
  const home = at("home-a");
  return {
    env, lane, ids, origin, home, at, pids,
    locks: () => fs.readdirSync(path.join(home, "locks")),
    log: () => fs.readFileSync(path.join(home, "runs", "demo", "a.log"), "utf8"),
    end: () => pids("gate", "behind", "stubborn", "escaped").forEach(kill),
  };
}

const PROCESSES = ["gate", "behind", "stubborn"];

function putRight(w, main) {
  assert.deepEqual(w.pids(...PROCESSES).map(alive), [false, false, false], "no process of the gate is left");
  assert.deepEqual(w.locks().filter((n) => /^(heavy|land-)/.test(n)), []);
  assert.equal(git(w.lane, "rev-parse", "--abbrev-ref", "HEAD").trim(), "lane/a");
  assert.equal(git(w.lane, "status", "--porcelain").trim(), "");
  assert.equal(git(w.origin, "rev-parse", "main").trim(), main);
  assert.equal(fs.existsSync(path.join(w.home, "runs", "demo", "a.bundle.json")), false);
  for (const id of w.ids) assert.match(lkOk(w.env, ["show", id]), /^state: review$/m);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`lk bundle that gets ${signal} during its gate ends the gate's processes, frees its locks and puts the lane back`, { timeout: 120000 }, async () => {
    const w = gated();
    const main = git(w.origin, "rev-parse", "main").trim();
    const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
    try {
      await waitFor(() => fs.existsSync(w.at("up")), "the gate to run", 60000);
      assert.deepEqual(w.locks().filter((n) => /^(heavy|land-)/.test(n)).sort(), ["heavy", "land-demo.lock"]);
      assert.equal(git(w.lane, "rev-parse", "--abbrev-ref", "HEAD").trim(), "HEAD");
      bundle.child.kill(signal);
      const r = await bundle.done;
      assert.equal(r.status, signal === "SIGINT" ? 130 : 143, r.stderr);
      const said = new RegExp(`stopped by ${signal} during bundle gate 1/4: ${w.ids.join(", ")}: its processes are ended; freed heavy, land-demo\\.lock; lane a is on lane/a again; run lk bundle again$`, "m");
      assert.match(r.stderr, said);
      assert.match(w.log(), said);
      putRight(w, main);
    } finally {
      kill(bundle.child.pid);
      w.end();
    }
  });
}

test("lk bundle --stop ends the bundle that runs in the lane, and one whose watcher is gone", { timeout: 180000 }, async () => {
  const w = gated();
  const main = git(w.origin, "rev-parse", "main").trim();
  assert.match(lkIn(w.env, w.lane, ["bundle", "--stop"]).stderr, /no bundle runs in lane a/);
  assert.match(lkIn(w.env, w.lane, ["bundle", "--stop", "--dry-run"]).stderr, /--stop ends a running bundle; it takes no other option/);
  for (const orphan of [false, true]) {
    fs.rmSync(w.at("up"), { force: true });
    const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
    try {
      await waitFor(() => fs.existsSync(w.at("up")), "the gate to run", 60000);
      if (orphan) {
        bundle.child.kill("SIGKILL");
        await bundle.done;
      }
      const said = lkOkIn(w.env, w.lane, ["bundle", "--stop"]);
      if (orphan) assert.match(said, /^stopped the bundle: its processes are ended; freed heavy, land-demo\.lock; lane a is on lane\/a again/);
      else {
        assert.equal(said, `stopped the bundle in lane a (bundle gate 1/4: ${w.ids.join(", ")}); no task of it was sent back for that`);
        assert.equal((await bundle.done).status, 130);
      }
      putRight(w, main);
    } finally {
      kill(bundle.child.pid);
      w.end();
    }
  }
});

test("a bundle refused for a dirty lane says so once, in the words of lk", { timeout: 120000 }, () => {
  const w = gated();
  fs.appendFileSync(path.join(w.lane, "lanekit.json"), "\n\n");
  const r = lkIn(w.env, w.lane, ["bundle"]);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr.split("\n").filter((l) => l.startsWith("lk: ")).length, 1, r.stderr);
  assert.match(fs.readFileSync(path.join(w.lane, "lanekit.json"), "utf8"), /\n\n$/);
});

test("a signal before the bundle took the landing lock leaves the changes in the lane alone", { timeout: 120000 }, async () => {
  const w = gated();
  fs.appendFileSync(path.join(w.lane, "lanekit.json"), "\n\n");
  // The git of the process that bundles, and of no other, stands still.
  fs.mkdirSync(w.at("bin"));
  fs.writeFileSync(path.join(w.at("bin"), "git"), `#!/bin/sh\nif [ -n "$LANEKIT_BUNDLE_WATCH" ]; then touch ${w.at("still")}; sleep 60; fi\nPATH="${process.env.PATH}"\nexec "$(command -v git)" "$@"\n`, { mode: 0o755 });
  const child = spawn(process.execPath, [LK, "bundle"], { cwd: w.lane, env: { ...homeEnv(w.env, "a"), PATH: `${w.at("bin")}${path.delimiter}${process.env.PATH}` }, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const closed = new Promise((resolve) => child.on("close", resolve));
  try {
    await waitFor(() => fs.existsSync(w.at("still")), "the bundle to start", 60000);
    child.kill("SIGINT");
    assert.equal(await closed, 130, err);
    assert.match(err, /^lk: lk bundle was stopped by SIGINT: its processes are ended; run lk bundle again$/m);
    assert.match(fs.readFileSync(path.join(w.lane, "lanekit.json"), "utf8"), /\n\n$/);
  } finally {
    kill(child.pid);
  }
});

test("a bundle whose own process is killed leaves no process and no lock, and the lane as it was", { timeout: 120000 }, async () => {
  const w = gated();
  const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
  try {
    await waitFor(() => fs.existsSync(w.at("up")), "the gate to run", 60000);
    process.kill(JSON.parse(fs.readFileSync(path.join(w.home, "runs", "demo", "a.bundle.json"), "utf8")).pid, "SIGKILL");
    const r = await bundle.done;
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^lk: the bundle was ended by SIGKILL: its processes are ended; freed heavy, land-demo\.lock; lane a is left as it was$/m);
    assert.deepEqual(w.pids(...PROCESSES).map(alive), [false, false, false]);
    assert.deepEqual(w.locks().filter((n) => /^(heavy|land-)/.test(n)), []);
    assert.equal(git(w.lane, "rev-parse", "--abbrev-ref", "HEAD").trim(), "HEAD");
  } finally {
    kill(bundle.child.pid);
    w.end();
  }
});

test("a signal to the bundle's group just before one to lk bundle is a stop: the lane is put back", { timeout: 120000 }, async () => {
  const w = gated();
  const main = git(w.origin, "rev-parse", "main").trim();
  const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
  try {
    await waitFor(() => fs.existsSync(w.at("up")), "the gate to run", 60000);
    const pid = JSON.parse(fs.readFileSync(path.join(w.home, "runs", "demo", "a.bundle.json"), "utf8")).pid;
    // As a stop of a service signals all its processes, the bundle's first.
    process.kill(-pid, "SIGTERM");
    await waitFor(() => !alive(pid), "the bundle's process to end", 10000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    bundle.child.kill("SIGTERM");
    const r = await bundle.done;
    assert.equal(r.status, 143, r.stderr);
    const said = new RegExp(`stopped by SIGTERM during bundle gate 1/4: ${w.ids.join(", ")}: its processes are ended; freed heavy, land-demo\\.lock; lane a is on lane/a again; run lk bundle again$`, "m");
    assert.match(r.stderr, said);
    assert.match(w.log(), said);
    putRight(w, main);
  } finally {
    kill(bundle.child.pid);
    w.end();
  }
});

test("a bundle that is landing ends that before it obeys a signal", { timeout: 120000 }, async () => {
  const w = gated();
  fs.writeFileSync(w.at("go"), "");
  fs.mkdirSync(path.join(w.origin, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(w.origin, "hooks", "pre-receive"), `#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] || continue; touch ${w.at("pushing")}; while [ ! -e ${w.at("push")} ]; do sleep 0.1; done; done\n`, { mode: 0o755 });
  const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
  try {
    await waitFor(() => fs.existsSync(w.at("pushing")), "the push", 60000);
    bundle.child.kill("SIGINT");
    await waitFor(() => /lk bundle: SIGINT: the bundle is landing or writes the store, which ends first/.test(bundle.stderr()), "the line");
    fs.writeFileSync(w.at("push"), "");
    const r = await bundle.done;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /2 task\(s\) landed/);
    for (const id of w.ids) assert.match(lkOk(w.env, ["show", id]), /^state: landed$/m);
  } finally {
    fs.writeFileSync(w.at("push"), "");
    kill(bundle.child.pid);
    w.end();
  }
});

test("a bundle stopped while its gate waits for a heavy slot frees its landing lock", { timeout: 120000 }, async () => {
  const w = gated();
  const main = git(w.origin, "rev-parse", "main").trim();
  // The slot is held by a process that runs, this one.
  fs.mkdirSync(path.join(w.home, "locks"), { recursive: true });
  fs.writeFileSync(path.join(w.home, "locks", "heavy"), `${process.pid}\n${JSON.stringify({ actor: "laptop:b", project: "demo", command: "sh other", since: new Date().toISOString() })}\n`);
  const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
  try {
    await waitFor(() => /waiting for laptop:b of demo \(sh other\)/.test(bundle.stderr()), "the wait for the slot", 60000);
    bundle.child.kill("SIGINT");
    const r = await bundle.done;
    assert.equal(r.status, 130, r.stderr);
    assert.match(r.stderr, new RegExp(`stopped by SIGINT during bundle gate 1/4: ${w.ids.join(", ")}: its processes are ended; freed land-demo\\.lock; lane a is on lane/a again; run lk bundle again$`, "m"));
    assert.deepEqual(w.locks().filter((n) => /^(heavy|land-)/.test(n)), ["heavy"]);
    assert.equal(fs.existsSync(w.at("gate")), false, "the gate never started");
    assert.equal(git(w.lane, "rev-parse", "--abbrev-ref", "HEAD").trim(), "lane/a");
    assert.equal(git(w.origin, "rev-parse", "main").trim(), main);
    assert.equal(fs.existsSync(path.join(w.home, "runs", "demo", "a.bundle.json")), false);
    for (const id of w.ids) assert.match(lkOk(w.env, ["show", id]), /^state: review$/m);
  } finally {
    kill(bundle.child.pid);
    w.end();
  }
});

test("a bundle stopped while bundle.after runs says that it landed, and exits 0", { timeout: 120000 }, async () => {
  const w = gated();
  fs.writeFileSync(w.at("go"), "");
  const store = storeDir(w.env);
  fs.mkdirSync(path.join(store, "config", "machines"), { recursive: true });
  fs.writeFileSync(path.join(store, "config", "machines", "m.json"), JSON.stringify({ bundle: { after: [`touch ${w.at("after")}; sleep 60`] } }));
  git(store, "add", "-A");
  git(store, "commit", "-q", "-m", "profile");
  git(store, "push", "-q", "origin", "HEAD");
  const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
  try {
    await waitFor(() => fs.existsSync(w.at("after")), "bundle.after", 60000);
    bundle.child.kill("SIGINT");
    const r = await bundle.done;
    assert.equal(r.status, 0, r.stderr);
    const commit = git(w.origin, "rev-parse", "--short=7", "main").trim();
    assert.equal(r.stdout, `bundle ${commit} on main: 2 task(s) landed (${w.ids.join(", ")})\nwarning: bundle.after: ended by SIGINT\n`);
    const said = new RegExp(`stopped by SIGINT during bundle after: ${w.ids.join(", ")}: its processes are ended; freed land-demo\\.lock; lane a is on lane/a again; the bundle had landed, ${commit} on main with 2 task\\(s\\), and the commands of bundle.after were ended$`, "m");
    assert.match(r.stderr, said);
    assert.match(w.log(), said);
    assert.doesNotMatch(r.stderr, /run lk bundle again/);
    for (const id of w.ids) assert.match(lkOk(w.env, ["show", id]), /^state: landed$/m);
    assert.deepEqual(w.locks().filter((n) => /^(heavy|land-)/.test(n)), []);
    assert.equal(git(w.lane, "rev-parse", "--abbrev-ref", "HEAD").trim(), "lane/a");
  } finally {
    kill(bundle.child.pid);
    w.end();
  }
});

test("a bundle that pushed and puts the lane back ends that before it obeys a signal", { timeout: 120000 }, async () => {
  const w = gated();
  fs.writeFileSync(w.at("go"), "");
  // The checkout back onto the lane's branch, the last step, takes longer than lk waits for a bundle without a record.
  fs.writeFileSync(path.join(w.lane, ".git", "hooks", "post-checkout"), `#!/bin/sh\n[ "$(git symbolic-ref -q HEAD)" = refs/heads/lane/a ] && [ ! -e ${w.at("ending")} ] || exit 0\ntouch ${w.at("ending")}; sleep 6\n`, { mode: 0o755 });
  const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
  try {
    await waitFor(() => fs.existsSync(w.at("ending")), "the last checkout", 60000);
    assert.equal(fs.existsSync(path.join(w.home, "runs", "demo", "a.bundle.json")), false);
    bundle.child.kill("SIGINT");
    const r = await bundle.done;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /lk bundle: SIGINT: the bundle is landing or writes the store, which ends first/);
    assert.match(r.stdout, new RegExp(`^bundle [0-9a-f]{7} on main: 2 task\\(s\\) landed \\(${w.ids.join(", ")}\\) after 1 gate run\\(s\\)$`, "m"));
    assert.deepEqual(w.locks().filter((n) => /^(heavy|land-)/.test(n)), []);
  } finally {
    kill(bundle.child.pid);
    w.end();
  }
});

test("lk bundle exits as soon as it said what the bundle did", { timeout: 120000 }, async () => {
  const w = gated();
  fs.writeFileSync(w.at("go"), "");
  const bundle = lkSpawn(w.env, w.lane, ["bundle"]);
  let said = null;
  bundle.child.stdout.on("data", () => (said ??= Date.now()));
  const exited = new Promise((resolve) => bundle.child.on("exit", () => resolve(Date.now())));
  try {
    const at = await exited;
    assert.match((await bundle.done).stdout, /2 task\(s\) landed/);
    assert.ok(at - said < 500, `${at - said} ms from its result to its exit`);
  } finally {
    kill(bundle.child.pid);
    w.end();
  }
});

test("the worker: one SIGINT leaves its bundle running, a second ends it and the worker exits although a process outside the tree holds its output", { timeout: 120000 }, async () => {
  const w = gated({ escape: true });
  const main = git(w.origin, "rev-parse", "main").trim();
  const worker = lkSpawn(w.env, w.env.proj, ["run"]);
  try {
    await waitFor(() => fs.existsSync(w.at("up")), "the gate to run", 60000);
    worker.child.kill("SIGINT");
    await waitFor(() => /Ctrl-C again parks/.test(worker.stderr()), "the first SIGINT taken");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(worker.child.exitCode, null);
    assert.deepEqual(w.pids(...PROCESSES).map(alive), [true, true, true]);
    worker.child.kill("SIGINT");
    await waitFor(() => worker.child.exitCode !== null, "the worker to exit", 30000);
    assert.equal(alive(w.pids("escaped")[0]), true, "the process that holds the output still runs");
    assert.equal(worker.child.exitCode, 0);
    putRight(w, main);
  } finally {
    kill(worker.child.pid);
    w.end();
  }
});

test("status tells not installed, stopped, idle, working and paused, with the task and the heartbeat", () => {
  const w = world();
  makeLane(w.env, "s", ["--kind", "server"]);
  assert.match(w.ok(["status"], [{ match: "systemctl --user show", code: 1 }]), /^worker: not installed, systemd user service$/);
  assert.match(w.ok(["status"], [{ match: "systemctl --user show", stdout: "LoadState=loaded\nActiveState=inactive\nSubState=dead\n" }]), /^worker: stopped,/);
  assert.match(w.ok(["status"], active), /^worker: idle \(pid 4242\), systemd user service$/);

  const record = { activity: "building DEMO-0001", since: new Date().toISOString(), heartbeat: new Date(Date.now() - 120000).toISOString(), heartbeatSec: 600 };
  const dir = path.join(storeDir(w.env), "activity", "m");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s.json"), JSON.stringify(record));
  git(storeDir(w.env), "add", "-A");
  git(storeDir(w.env), "commit", "-q", "-m", "activity");
  git(storeDir(w.env), "push", "-q", "origin", "HEAD:main");
  assert.equal(w.ok(["status"], active), "worker: working (pid 4242), systemd user service\ns: building DEMO-0001, heartbeat 2m ago");

  lkOk(w.env, ["pause", "--reason", "deploy window"]);
  const paused = w.ok(["status"], active);
  assert.match(paused, /^worker: paused \(pid 4242\)/);
  assert.match(paused, /\npaused until resumed: deploy window\n/);
  const json = JSON.parse(w.ok(["status", "--json"], active));
  assert.equal(json.worker, "paused");
  assert.equal(json.lanes[0].activity, "building DEMO-0001");

  const m = world("darwin");
  assert.match(m.ok(["status"], [{ match: "launchctl print", code: 113 }]), /^worker: not installed, launchd agent$/);
  m.ok(["install"]);
  assert.match(m.ok(["status"], [{ match: "launchctl print", code: 113 }]), /^worker: stopped,/);
  assert.match(m.ok(["status"], [{ match: "launchctl print", stdout: "state = running\n\tpid = 99\n" }]), /^worker: idle \(pid 99\), launchd agent$/);
});

test("logs follows the journal on Linux and the log file on macOS", () => {
  const w = world();
  w.ok(["logs"]);
  w.ok(["logs", "--lines", "5", "--no-follow"]);
  assert.deepEqual(w.calls(), ["journalctl --user -u lanekit-worker.service -n 50 -f", "journalctl --user -u lanekit-worker.service -n 5"]);
  const m = world("darwin");
  m.ok(["logs"]);
  const file = path.join(storeHome(m), "logs", "worker.log");
  assert.deepEqual(m.calls(), [`tail -n 50 -f ${file}`]);
  assert.ok(fs.existsSync(file));
});

test("lk worker refuses an unknown action, an option of another action and a platform without a service manager", () => {
  const w = world();
  assert.equal(w.lk([]).status, 1);
  assert.match(w.lk(["restart"]).stderr, /usage: lk worker install\|uninstall/);
  assert.match(w.lk(["install", "--now"]).stderr, /--now is for lk worker stop/);
  assert.match(w.lk(["status", "--dry-run"]).stderr, /--dry-run is for lk worker install, uninstall, start, stop/);
  assert.match(w.lk(["logs", "--lines", "0"]).stderr, /--lines 0/);
  assert.match(world("win32").lk(["status"]).stderr, /not on win32/);
  assert.deepEqual(w.calls(), []);
});

test("lk pause and lk resume of another machine work through the store, whether or not that host is reachable", () => {
  const w = world();
  lkOk(w.env, ["pause", "--machine", "server", "--reason", "deploy window"]);
  const control = path.join(storeDir(w.env), "control", "server.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(control, "utf8")), { pausedUntil: null, reason: "deploy window" });
  assert.equal(lk(w.env, ["resume", "--machine", "server"]).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(control, "utf8")).reason, "");
});

test("the unit caps the worker's memory from the machine profile and keeps the worker on an OOM kill", () => {
  const w = world();
  lkOk(w.env, ["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  lkOk(w.env, ["config", "set", "--machine", "m", "memoryHighMb", "3584"]);
  w.ok(["install"], [{ match: "loginctl show-user", stdout: "yes\n" }]);
  const text = fs.readFileSync(unit(w), "utf8");
  assert.match(text, /^RestartSec=10\nMemoryHigh=3584M\nMemoryMax=4096M\nOOMPolicy=continue\n\n\[Install\]/m);
  assert.match(w.ok(["install", "--dry-run"]), /^MemoryMax=4096M$/m);

  const m = world("darwin");
  lkOk(m.env, ["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  assert.match(m.ok(["install"]), /launchd has no memory limit: memoryMaxMb and memoryHighMb of the profile apply to systemd only$/);
  assert.equal(fs.readFileSync(plist(m), "utf8").includes("4096"), false);
  assert.doesNotMatch(world("darwin").ok(["install"]), /memory/);
});

test("without a profile the cap is the RAM of the host less 2 GB, and memoryMaxMb 0 turns it off", () => {
  const totalMb = Math.floor(os.totalmem() / 1024 / 1024);
  const { high, max } = memoryCap(null, totalMb);
  const w = world();
  w.ok(["install"], [{ match: "loginctl show-user", stdout: "yes\n" }]);
  const text = fs.readFileSync(unit(w), "utf8");
  assert.ok(text.includes(`MemoryHigh=${high}M\nMemoryMax=${max}M\nOOMPolicy=continue\n`), text);

  assert.deepEqual(memoryCap(null, 8192), { high: 5120, max: 6144 });
  assert.deepEqual(memoryCap(null, 2048), { high: 768, max: 1024 });
  assert.deepEqual(memoryCap({ memoryMaxMb: 4096 }, 8192), { high: 3072, max: 4096 });
  assert.deepEqual(memoryCap({ memoryHighMb: 7000 }, 8192), { high: 6144, max: 6144 });
  assert.equal(memoryCap({ memoryMaxMb: 0 }, 8192), null);

  const off = world();
  lkOk(off.env, ["config", "set", "--machine", "m", "memoryMaxMb", "0"]);
  off.ok(["install"], [{ match: "loginctl show-user", stdout: "yes\n" }]);
  const plain = fs.readFileSync(unit(off), "utf8");
  assert.doesNotMatch(plain, /^Memory/m);
  assert.match(plain, /^OOMPolicy=continue$/m);
});

test("a profile refuses a memory cap that is not a whole number of MB or a soft limit above the hard one", () => {
  const project = { agent: { tiers: ["fast", "standard", "deep"] } };
  const parse = (json) => parseProfile("config/machines/m.json", json, project);
  assert.deepEqual([parse({ memoryMaxMb: 4096, memoryHighMb: 3584 }).memoryMaxMb, parse({ memoryHighMb: 3584 }).memoryHighMb], [4096, 3584]);
  assert.equal("memoryMaxMb" in parse({}), false);
  assert.throws(() => parse({ memoryMaxMb: "4G" }), /"memoryMaxMb" must be an integer >= 0/);
  assert.throws(() => parse({ memoryHighMb: 0 }), /"memoryHighMb" must be an integer >= 1/);
  assert.throws(() => parse({ memoryMaxMb: 4096, memoryHighMb: 5000 }), /"memoryHighMb" \(5000\) must not be above "memoryMaxMb" \(4096\)/);
  assert.throws(() => parse({ memoryMaxMb: 0, memoryHighMb: 1000 }), /"memoryMaxMb" is 0 \(no limit\)/);
});

// A second project on the same machine, with its own store; the worker serves both. With
// registered false the machine file lists only the other project, so a worker started from
// this one serves this one alone.
function withOther(w, { registered = true, machine = {} } = {}) {
  const other = setup({ init: false });
  const dir = other.proj;
  fs.writeFileSync(path.join(dir, "lanekit.json"), JSON.stringify({ ...other.config, project: "other", idPrefix: "OTH" }));
  lkIn(w.env, dir, ["store", "init"]);
  writeMachine(w.env, { runner: { minFreeMemMb: 0, minFreeDiskGb: 0 }, projects: [...(registered ? [{ name: "demo", path: w.env.proj }] : []), { name: "other", path: dir }], ...machine });
  w.other = (args) => {
    const r = lkIn(w.env, dir, args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
  };
  return w;
}

test("the worker serves every project of the host, so install takes the lowest memory cap of all their profiles", () => {
  const linger = [{ match: "loginctl show-user", stdout: "yes\n" }];
  const one = withOther(world());
  one.other(["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  one.ok(["install"], linger);
  assert.match(fs.readFileSync(unit(one), "utf8"), /^MemoryHigh=3072M\nMemoryMax=4096M\n/m, "installed from the project whose profile sets nothing");

  const both = withOther(world());
  both.other(["config", "set", "--machine", "m", "memoryMaxMb", "6144"]);
  lkOk(both.env, ["config", "set", "--machine", "m", "memoryMaxMb", "5000"]);
  lkOk(both.env, ["config", "set", "--machine", "m", "memoryHighMb", "4800"]);
  both.ok(["install"], linger);
  assert.match(fs.readFileSync(unit(both), "utf8"), /^MemoryHigh=4800M\nMemoryMax=5000M\n/m);

  const off = withOther(world());
  off.other(["config", "set", "--machine", "m", "memoryMaxMb", "0"]);
  lkOk(off.env, ["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  off.ok(["install"], linger);
  assert.match(fs.readFileSync(unit(off), "utf8"), /^MemoryMax=4096M$/m, "0 in one profile does not lift the cap of another");

  const alone = withOther(world(), { registered: false });
  alone.other(["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  lkOk(alone.env, ["config", "set", "--machine", "m", "memoryMaxMb", "5000"]);
  alone.ok(["install"], linger);
  assert.match(fs.readFileSync(unit(alone), "utf8"), /^MemoryMax=5000M$/m, "a project the machine file does not list is served alone, so the other profile does not count");

  assert.deepEqual(workerMemoryCap([null, { memoryMaxMb: 4096 }], 8192), { high: 3072, max: 4096 });
  assert.deepEqual(workerMemoryCap([{ memoryMaxMb: 6144, memoryHighMb: 3584 }, { memoryMaxMb: 4096 }], 8192), { high: 3072, max: 4096 });
  assert.deepEqual(workerMemoryCap([{ memoryMaxMb: 0 }, { memoryHighMb: 3000 }], 8192), { high: 3000, max: 6144 });
  assert.equal(workerMemoryCap([{ memoryMaxMb: 0 }, { memoryMaxMb: 0 }, null], 8192), null);
  assert.deepEqual(workerMemoryCap([null, {}], 8192), { high: 5120, max: 6144 });
});

// A portfolio that assigns the host m only the given projects of demo and other.
function portfolioFor(w, assigned) {
  const remote = path.join(w.env.root, "portfolio.git");
  git(w.env.root, "init", "--bare", "-q", "-b", "main", remote);
  const seed = path.join(w.env.root, "portfolio-seed");
  git(w.env.root, "clone", "-q", remote, seed);
  const project = (name) => ({ name, repository: path.join(w.env.root, `${name}.git`), store: { remote: path.join(w.env.root, `${name}-store.git`), branch: "main" } });
  const json = { projects: [project("demo"), project("other")], hosts: { m: { projects: Object.fromEntries(assigned.map((name) => [name, { lanes: 1 }])) } } };
  fs.writeFileSync(path.join(seed, "portfolio.json"), JSON.stringify(json));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "portfolio");
  git(seed, "push", "-q", "origin", "HEAD:main");
  return { remote, branch: "main", root: path.join(w.env.root, "ws") };
}

test("with a portfolio, only the projects it assigns to the host count for the memory cap", () => {
  const linger = [{ match: "loginctl show-user", stdout: "yes\n" }];
  const left = world();
  withOther(left, { machine: { portfolio: portfolioFor(left, ["demo"]) } });
  left.other(["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  lkOk(left.env, ["config", "set", "--machine", "m", "memoryMaxMb", "5000"]);
  left.ok(["install"], linger);
  assert.match(fs.readFileSync(unit(left), "utf8"), /^MemoryMax=5000M$/m, "other is not assigned to m, so its lower cap does not count");

  const own = world();
  withOther(own, { machine: { portfolio: portfolioFor(own, ["other"]) } });
  own.other(["config", "set", "--machine", "m", "memoryMaxMb", "5000"]);
  lkOk(own.env, ["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  own.ok(["install"], linger);
  assert.match(fs.readFileSync(unit(own), "utf8"), /^MemoryMax=5000M$/m, "this project is not assigned to m, so its own lower cap does not count");
});

test("install notes a project whose profile it cannot read and writes the unit from the others", () => {
  const w = world();
  const ghost = path.join(w.env.root, "ghost");
  fs.mkdirSync(ghost);
  writeMachine(w.env, { runner: { minFreeMemMb: 0, minFreeDiskGb: 0 }, projects: [{ name: "demo", path: w.env.proj }, { name: "ghost", path: ghost }] });
  lkOk(w.env, ["config", "set", "--machine", "m", "memoryMaxMb", "4096"]);
  const out = w.ok(["install"], [{ match: "loginctl show-user", stdout: "yes\n" }]);
  assert.match(out, /^installed .*lanekit-worker\.service and started the worker$/m);
  assert.match(out, /^ghost: could not read its profile for the memory cap: \S/m);
  assert.match(fs.readFileSync(unit(w), "utf8"), /^MemoryHigh=3072M\nMemoryMax=4096M$/m);
});
