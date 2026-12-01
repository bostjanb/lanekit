import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { currentLane } from "../src/config.mjs";
import {
  commitIn,
  git,
  lk,
  lkIn,
  lkOk,
  lkOkIn,
  makeLane,
  projectRepo,
  setup,
  storeDir,
  writeMachine,
} from "./helpers.mjs";

const machineJson = (env) => JSON.parse(fs.readFileSync(env.machine, "utf8"));
const item = (env, id) => fs.readFileSync(path.join(storeDir(env), "items", `${id}.md`), "utf8");
const newTask = (env, title = "work", extra = []) => lkOk(env, ["new", "task", "--title", title, ...extra]);

function twoLanes(env) {
  return [makeLane(env, "a"), makeLane(env, "b")];
}

test("current lane: inside, at the root, outside, and a sibling sharing the name prefix", () => {
  const env = setup({ init: false });
  const lane = path.join(env.root, "lane-a");
  fs.mkdirSync(path.join(lane, "src"), { recursive: true });
  fs.mkdirSync(path.join(env.root, "lane-ab"));
  const project = { project: "demo" };
  const machine = { lanes: [{ project: "demo", name: "a", path: lane, kind: "dev" }, { project: "other", name: "z", path: env.proj }] };
  assert.equal(currentLane(project, machine, path.join(lane, "src"))?.name, "a");
  assert.equal(currentLane(project, machine, lane)?.name, "a");
  assert.equal(currentLane(project, machine, env.root), null);
  assert.equal(currentLane(project, machine, path.join(env.root, "lane-ab")), null);
  assert.equal(currentLane(project, machine, env.proj), null);
});

test("lane create clones, copies, runs setup in the clone and registers the lane", () => {
  const env = setup();
  projectRepo(env, { lane: { setup: ["pwd > setup-dir", "echo {lane} > setup-name"], copy: [".env", "missing.txt"] } });
  fs.writeFileSync(path.join(env.proj, ".env"), "SECRET=1\n");
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "m", actor: "tester", extra: { keep: true } }));
  const dir = makeLane(env, "a", ["--kind", "server"]);
  assert.ok(fs.existsSync(path.join(dir, ".git")));
  assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), "SECRET=1\n");
  assert.equal(fs.existsSync(path.join(dir, "missing.txt")), false);
  assert.equal(fs.realpathSync(fs.readFileSync(path.join(dir, "setup-dir"), "utf8").trim()), fs.realpathSync(dir));
  assert.equal(fs.readFileSync(path.join(dir, "setup-name"), "utf8").trim(), "a");
  assert.deepEqual(machineJson(env), {
    machine: "m",
    actor: "tester",
    extra: { keep: true },
    lanes: [{ project: "demo", name: "a", path: dir, kind: "server" }],
  });
  assert.match(lkOkIn(env, dir, ["lane", "list"]), /^a {2}server /);
});

test("a failing lane setup leaves the clone unregistered and says so", () => {
  const env = setup();
  projectRepo(env, { lane: { setup: ["false"] } });
  const r = lk(env, ["lane", "create", "a"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not registered/);
  assert.equal(machineJson(env).lanes, undefined);
  assert.equal(JSON.parse(lkOk(env, ["lane", "list", "--json"])).length, 0);
});

test("lane add refuses a duplicate name or path", () => {
  const env = setup();
  projectRepo(env);
  lkOk(env, ["lane", "add", "a"]);
  assert.match(lk(env, ["lane", "add", "a", "--path", env.root]).stderr, /lane a already exists/);
  assert.match(lk(env, ["lane", "add", "b"]).stderr, /already lane a/);
});

test("lane remove is refused while the lane has a claimed task and never deletes the directory", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const id = newTask(env);
  lkOkIn(env, dir, ["start"]);
  const r = lkIn(env, dir, ["lane", "remove", "a"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`${id} claimed`));
  assert.equal(machineJson(env).lanes.length, 1);
  lkOkIn(env, dir, ["release", id]);
  lkOkIn(env, dir, ["lane", "remove", "a"]);
  assert.deepEqual(machineJson(env).lanes, []);
  assert.ok(fs.existsSync(dir));
});

test("start claims as machine:lane and resets the lane branch to the integration branch", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const first = newTask(env, "first");
  newTask(env, "second", ["--priority", "60"]);
  const out = lkOkIn(env, dir, ["start"]);
  assert.match(out, new RegExp(`id: ${first}`));
  assert.match(item(env, first), /^claimed_by: m:a$/m);
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim(), "lane/a");
  commitIn(env.proj, "later.txt");
  git(env.proj, "push", "-q", "origin", "main");
  lkOkIn(env, dir, ["release", first]);
  git(dir, "checkout", "-q", "main");
  lkOkIn(env, dir, ["start", first]);
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), git(env.proj, "rev-parse", "HEAD").trim());
  assert.ok(fs.existsSync(path.join(dir, "later.txt")));
});

test("start outside a lane is a usage error", () => {
  const env = setup();
  projectRepo(env);
  const r = lk(env, ["start"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no dev lane is registered/);
});

test("start refuses when the lane already has a claimed task", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const id = newTask(env);
  newTask(env, "other");
  lkOkIn(env, dir, ["start"]);
  const r = lkIn(env, dir, ["start"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`already has ${id} claimed`));
});

test("start refuses a dirty working tree and claims nothing", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const id = newTask(env);
  fs.writeFileSync(path.join(dir, "scratch.txt"), "x");
  const r = lkIn(env, dir, ["start"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /dirty/);
  assert.match(item(env, id), /^state: open$/m);
});

test("start refuses when the lane branch holds commits that are not integrated", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const id = newTask(env);
  newTask(env, "other");
  lkOkIn(env, dir, ["start"]);
  commitIn(dir, "wip.txt");
  lkOkIn(env, dir, ["release", id]);
  const r = lkIn(env, dir, ["start"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lane\/a has 1 commit\(s\) not in origin\/main/);
  assert.ok(fs.existsSync(path.join(dir, "wip.txt")));
});

test("start with no eligible task exits 2 and changes nothing", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  commitIn(env.proj, "later.txt");
  git(env.proj, "push", "-q", "origin", "main");
  const before = git(dir, "rev-parse", "HEAD").trim();
  const r = lkIn(env, dir, ["start"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no eligible tasks/);
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), before);
});

test("start refuses a task of the other lane kind", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  const id = newTask(env, "server work", ["--lane", "server"]);
  const r = lkIn(env, dir, ["start", id]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lane server does not match dev/);
});

test("maxActiveLanes: the second lane is refused at limit 1 and allowed at 2", () => {
  const env = setup();
  projectRepo(env);
  const [a, b] = twoLanes(env);
  newTask(env, "one");
  newTask(env, "two");
  writeMachine(env, { lanes: machineJson(env).lanes, maxActiveLanes: 1 });
  lkOkIn(env, a, ["start"]);
  const refused = lkIn(env, b, ["start"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /maxActiveLanes/);
  writeMachine(env, { lanes: machineJson(env).lanes, maxActiveLanes: 2 });
  lkOkIn(env, b, ["start"]);
});

test("up, down and start keep the active project and run services in the lane", () => {
  const env = setup();
  const log = path.join(env.root, "log.txt");
  projectRepo(env, { services: { up: [`echo up {lane} >> ${log}`], down: [`echo down >> ${log}`] } });
  const dir = makeLane(env, "a");
  newTask(env);
  lkOkIn(env, dir, ["start"]);
  const state = () => JSON.parse(fs.readFileSync(path.join(env.root, "home-a", "state.json"), "utf8"));
  assert.deepEqual(state(), { activeProject: "demo" });
  lkOkIn(env, dir, ["down"]);
  assert.deepEqual(state(), { activeProject: null });
  assert.equal(fs.readFileSync(log, "utf8"), "up a\ndown\n");
});

function otherProject(env, log, claim) {
  const dir = path.join(env.root, "other");
  const remote = path.join(env.root, "other-store.git");
  fs.mkdirSync(dir);
  git(env.root, "init", "--bare", "-q", "-b", "main", remote);
  fs.writeFileSync(
    path.join(dir, "lanekit.json"),
    JSON.stringify({
      project: "other",
      idPrefix: "OTH",
      store: { remote, branch: "main" },
      services: { up: [`echo up-other >> ${log}`], down: [`echo down-other >> ${log}`] },
    }),
  );
  lkOkIn(env, dir, ["store", "init"]);
  lkOkIn(env, dir, ["up"]);
  if (claim) {
    const id = lkOkIn(env, dir, ["new", "task", "--title", "busy"]);
    lkOkIn(env, dir, ["claim", id, "--as", "m:z"]);
    return { dir, id };
  }
  return { dir };
}

test("up while another project is active runs that project's down first", () => {
  const env = setup();
  const log = path.join(env.root, "log.txt");
  projectRepo(env, { services: { up: [`echo up-demo >> ${log}`], down: [`echo down-demo >> ${log}`] } });
  const { dir } = otherProject(env, log, false);
  writeMachine(env, { projects: [{ name: "other", path: dir }] });
  lkOk(env, ["up"]);
  assert.equal(fs.readFileSync(log, "utf8"), "up-other\ndown-other\nup-demo\n");
  const state = JSON.parse(fs.readFileSync(path.join(env.root, "home-a", "state.json"), "utf8"));
  assert.equal(state.activeProject, "demo");
  assert.deepEqual(state.workspaces, [{ name: "other", path: dir }], "the machine file's projects are copied into the state");
});

test("up is refused while the active project has a task claimed from this machine", () => {
  const env = setup();
  const log = path.join(env.root, "log.txt");
  projectRepo(env, { services: { up: [`echo up-demo >> ${log}`], down: [`echo down-demo >> ${log}`] } });
  const { dir, id } = otherProject(env, log, true);
  writeMachine(env, { projects: [{ name: "other", path: dir }] });
  const r = lk(env, ["up"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`${id} claimed`));
  assert.equal(fs.readFileSync(log, "utf8"), "up-other\n");
});

test("bare lk shows the lane, the plans and the inbox of the machine user", () => {
  const env = setup();
  projectRepo(env);
  const dir = makeLane(env, "a");
  lkOk(env, ["new", "plan", "--id", "demo-plan", "--title", "Demo plan"]);
  const id = newTask(env, "work", ["--plan", "demo-plan"]);
  lkOk(env, ["ask", "--title", "which way?", "--who", "user", "--blocks", id]);
  lkOk(env, ["ask", "--title", "not mine", "--who", "client"]);
  writeMachine(env, { lanes: machineJson(env).lanes });
  const out = lkOkIn(env, dir, []);
  assert.match(out, /^you are in lane a \(dev\)$/m);
  assert.match(out, /^demo-plan .* 0% {2}0\/1 {2}waiting on user \(1\) {2}Demo plan$/m);
  assert.match(out, /^Needs you \(1\)$/m);
  assert.match(out, /which way\?/);
  assert.doesNotMatch(out, /not mine/);
});
