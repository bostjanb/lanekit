import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, lk, lkIn, lkOk, makeLane, projectRepo, setup, storeDir, writeMachine } from "./helpers.mjs";
import { unitText } from "../src/service/systemd.mjs";
import { plistText } from "../src/service/launchd.mjs";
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
  fs.writeFileSync(w.log, "");
  assert.match(w.ok(["stop", "--now"], active), /^stopping now: the running tasks are parked/);
  assert.equal(w.calls().filter((c) => c.includes("kill --signal=SIGINT")).length, 2);
  fs.writeFileSync(w.log, "");
  assert.equal(w.ok(["stop"], [{ match: "systemctl --user show", stdout: "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\n" }]), "the worker is stopped");
  assert.equal(w.calls().some((c) => c.includes("kill")), false);
  const m = world("darwin");
  m.ok(["stop", "--now"], [{ match: "launchctl print", stdout: "state = running\n\tpid = 99\n" }]);
  assert.equal(m.calls().filter((c) => c === `launchctl kill SIGINT gui/${uid}/dev.lanekit.worker`).length, 2);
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
