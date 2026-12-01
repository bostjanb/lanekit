import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../src/config.mjs";
import { run as newGap } from "../src/commands/gap-new.mjs";
import { today } from "../src/items.mjs";
import { createStore } from "../src/store.mjs";
import { atFixedTime, git, lk, lkIn, lkOk, lkOkIn, projectRepo, setup, storeDir } from "./helpers.mjs";

const DEFAULT_SECTIONS = "\n## Gap\n\nThe parser skips rows. It is slow.\n\n## Safe to do anyway\n\nBuild past it.\n\n## Closed by\n\nA fixed parser.\n";

function build(fm = {}, sections = DEFAULT_SECTIONS) {
  const merged = { id: "GAP-0001", sev: "deferred", surface: "[src/a.js]", verified: today(), ...fm };
  const head = Object.entries(merged).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join("\n");
  return `---\n${head}\n---\n${sections}`;
}

function put(env, rel, text) {
  const file = path.join(env.proj, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function gapsEnv(config = {}, init = false) {
  const env = setup({ gaps: true, init });
  const file = path.join(env.proj, "lanekit.json");
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.gaps = { ...json.gaps, ...config };
  fs.writeFileSync(file, JSON.stringify(json));
  put(env, "src/a.js", "x\n");
  return env;
}

const check = (env) => lk(env, ["gap", "check"]);
const gapJson = (env, args) => JSON.parse(lkOk(env, [...args, "--json"]));

test("gap check accepts every shape of a real register and counts the files", () => {
  const env = gapsEnv();
  put(env, "docs/gaps/GAP-0001.md", build({ surface: "[src/a.js, decision:client, \"*.test.js\"]" }, `${DEFAULT_SECTIONS}\n## Detail\n\n## Not a section here\n\nFree text.\n`));
  put(env, "docs/gaps/GAP-7.md", build({ id: "GAP-7" }));
  put(env, "docs/gaps/GAP-062.md", build({ id: "GAP-062", sev: "blocking" }));
  put(env, "docs/gaps/README.md", "# the register\n");
  put(env, "docs/gaps/closed/GAP-0003.md", "---\nid: GAP-0003\nclosed: 2026-01-02\n---\n\n## Gap\n\nOld gap\n");
  put(env, "docs/gaps/closed/GAP-0005.md", build({ id: "GAP-0005", closed: "2026-01-04", surface: "[gone/removed.js]" }));
  put(env, "docs/gaps/closed/GAP-0004.md", build({ id: "GAP-0004", closed: "2026-01-03" }, `${DEFAULT_SECTIONS}\n## What proved it\n\nA test.\n`));
  const r = check(env);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.stdout.trim(), "ok: 3 open and 3 closed gaps, 0 warning(s)");
  const out = JSON.parse(lkOk(env, ["gap", "check", "--json"]));
  assert.deepEqual([out.ok, out.open, out.closed, out.errors, out.warnings], [true, 3, 3, [], []]);
});

const ERRORS = [
  ["a missing sev", { text: build({ sev: undefined }) }, /GAP-0001\.md:1: missing key sev/],
  ["a missing surface", { text: build({ surface: undefined }) }, /missing key surface/],
  ["a missing verified", { text: build({ verified: undefined }) }, /missing key verified/],
  ["a missing id", { text: build({ id: undefined }) }, /missing key id/],
  ["an unknown severity", { text: build({ sev: "urgent" }) }, /GAP-0001\.md:3: severity urgent is not one of blocking, deferred, watch/],
  ["a surface that is not a list", { text: build({ surface: "src/a.js" }) }, /surface must be a list/],
  ["an empty surface", { text: build({ surface: "[]" }) }, /surface needs at least one path/],
  ["a surface token with a space", { text: build({ surface: '["src/a b.js"]' }) }, /surface token "src\/a b\.js" contains a space/],
  ["a verified that is not a date", { text: build({ verified: "2026-02-31" }) }, /verified 2026-02-31 is not a YYYY-MM-DD date/],
  ["a verified in the future", { text: build({ verified: "2999-01-01" }) }, /verified 2999-01-01 is in the future/],
  ["an unknown key", { text: build({ owner: "sam" }) }, /GAP-0001\.md:6: unknown key owner/],
  ["a list where a single value belongs", { text: build({ sev: "[deferred]" }) }, /sev must be a single value/],
  ["an id that differs from the file name", { text: build({ id: "GAP-0002" }) }, /id GAP-0002 does not match the file name GAP-0001\.md/],
  ["a missing Gap section", { text: build({}, "\n## Safe to do anyway\n\nx\n\n## Closed by\n\ny\n") }, /missing section ## Gap/],
  ["a missing Closed by section", { text: build({}, "\n## Gap\n\nx\n\n## Safe to do anyway\n\ny\n") }, /missing section ## Closed by/],
  ["an empty section", { text: build({}, "\n## Gap\n\nx\n\n## Safe to do anyway\n\n## Closed by\n\ny\n") }, /GAP-0001\.md:12: empty section ## Safe to do anyway/],
  ["an unknown section", { text: build({}, `${DEFAULT_SECTIONS}\n## Notes\n\nz\n`) }, /unknown section "## Notes"/],
  ["a section that appears twice", { text: build({}, `${DEFAULT_SECTIONS}\n## Gap\n\nagain\n`) }, /section "Gap" appears twice/],
  ["text before the first section", { text: build({}, `stray\n${DEFAULT_SECTIONS}`) }, /text before the first ## section/],
  ["an empty Detail section", { text: build({}, `${DEFAULT_SECTIONS}\n## Detail\n`) }, /empty section ## Detail/],
  ["an open gap with a closed key", { text: build({ closed: "2026-01-01" }) }, /an open gap has closed:; move the file to closed\//],
  ["an open gap with a What proved it section", { text: build({}, `${DEFAULT_SECTIONS}\n## What proved it\n\nz\n`) }, /an open gap has a "What proved it" section/],
  ["a closed gap without closed", { dir: "docs/gaps/closed", text: build({}) }, /closed\/GAP-0001\.md:1: missing key closed/],
  ["a closed gap with a bad closed date", { dir: "docs/gaps/closed", text: build({ closed: "soon" }) }, /closed soon is not a YYYY-MM-DD date/],
  ["a closed gap without a Gap section", { dir: "docs/gaps/closed", text: build({ closed: "2026-01-01" }, "\n## What proved it\n\nz\n") }, /missing section ## Gap/],
  ["front matter that is not front matter", { text: "no front matter\n" }, /GAP-0001\.md:1: expected opening ---/],
  ["a section over its configured limit", { config: { limits: { gap: 20 } }, text: build() }, /GAP-0001\.md:\d+: section ## Gap is \d+ characters \(limit 20\)/],
  ["an unknown surface tag when tags are configured", { config: { tags: ["decision:client"] }, text: build({ surface: "[decision:meta]" }) }, /unknown surface tag decision:meta/],
  ["a severity outside a configured list", { config: { severities: ["high", "low"], blocking: ["high"] }, text: build() }, /severity deferred is not one of high, low/],
  ["a file that is not a gap file", { name: "notes.md", text: build() }, /notes\.md:1: not a GAP-<number>\.md gap file/],
];

test("gap check refuses each defect and names the file and line", () => {
  for (const [label, { dir = "docs/gaps", name = "GAP-0001.md", config, text }] of ERRORS) {
    const env = gapsEnv(config);
    put(env, `${dir}/${name}`, text);
    const r = check(env);
    assert.equal(r.status, 1, `${label}: ${r.stdout}`);
    assert.match(r.stdout, ERRORS.find((e) => e[0] === label)[2], label);
  }
});

test("gap check finds an id that is open and closed, or twice with different padding", () => {
  const both = gapsEnv();
  put(both, "docs/gaps/GAP-0001.md", build());
  put(both, "docs/gaps/closed/GAP-0001.md", build({ closed: "2026-01-01" }));
  assert.match(check(both).stdout, /closed\/GAP-0001\.md:1: GAP-0001 is both open and closed \(also docs\/gaps\/GAP-0001\.md\)/);
  const padded = gapsEnv();
  put(padded, "docs/gaps/GAP-7.md", build({ id: "GAP-7" }));
  put(padded, "docs/gaps/GAP-0007.md", build({ id: "GAP-0007" }));
  const r = check(padded);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /duplicate id GAP-7 \(also docs\/gaps\/GAP-0007\.md\)|duplicate id GAP-0007 \(also docs\/gaps\/GAP-7\.md\)/);
});

test("gap check warns, and still exits 0, for a missing surface path, a stale gap and a placeholder", () => {
  const env = gapsEnv({ staleDays: 30 });
  put(env, "docs/gaps/GAP-0001.md", build({ surface: "[src/missing.js, src/a.js, src/*.nothing]" }));
  put(env, "docs/gaps/GAP-0002.md", build({ id: "GAP-0002", verified: "2000-01-01" }));
  put(env, "docs/gaps/GAP-0003.md", build({ id: "GAP-0003" }, DEFAULT_SECTIONS.replace("Build past it.", "TODO: say what proceeds.")));
  put(env, "docs/gaps/GAP-0004.md", build({ id: "GAP-0004", verified: new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10) }));
  const r = check(env);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /warning: docs\/gaps\/GAP-0001\.md:\d+: surface path src\/missing\.js does not exist/);
  assert.doesNotMatch(r.stdout, /src\/a\.js does not exist|nothing does not exist/);
  assert.match(r.stdout, /warning: docs\/gaps\/GAP-0002\.md:\d+: not re-verified in \d+ days \(limit 30\)/);
  assert.match(r.stdout, /warning: docs\/gaps\/GAP-0003\.md:\d+: section ## Safe to do anyway still has the TODO: placeholder/);
  assert.match(r.stdout, /warning: docs\/gaps\/GAP-0004\.md:\d+: not re-verified in 45 days \(limit 30\)/);
  assert.match(r.stdout, /ok: 4 open and 0 closed gaps, 4 warning\(s\)/);
});

test("the default stale limit is 60 days", () => {
  const env = gapsEnv();
  const old = new Date(Date.now() - 61 * 86400000).toISOString().slice(0, 10);
  const recent = new Date(Date.now() - 59 * 86400000).toISOString().slice(0, 10);
  put(env, "docs/gaps/GAP-0001.md", build({ verified: old }));
  put(env, "docs/gaps/GAP-0002.md", build({ id: "GAP-0002", verified: recent }));
  const out = JSON.parse(lkOk(env, ["gap", "check", "--json"]));
  assert.deepEqual(out.warnings.map((w) => w.file), ["docs/gaps/GAP-0001.md"]);
});

test("gap commands say how to configure a register when the project has none", () => {
  const env = setup();
  for (const args of [["gap", "list"], ["gap", "check"], ["gap", "show", "GAP-1"], ["gap", "close", "GAP-1"], ["gap", "verify", "GAP-1"]]) {
    const r = lk(env, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /no gap register: set it with lk config set gaps '\{"dir":"docs\/gaps","prefix":"GAP"\}'/);
    assert.doesNotMatch(r.stderr, /lanekit\.json/);
  }
  const nw = lk(env, ["gap", "new", "--sev", "blocking", "--surface", "src/", "--title", "x"]);
  assert.equal(nw.status, 1);
  assert.match(nw.stderr, /no gap register/);
});

test("configuration of gaps is validated", () => {
  const cases = [
    [{ severities: [] }, /gaps.severities/],
    [{ severities: ["a", "a"] }, /gaps.severities/],
    [{ blocking: ["nope"] }, /gaps.blocking" names nope/],
    [{ limits: { closedBy: 0 } }, /gaps.limits.closedBy/],
    [{ limits: { other: 5 } }, /unknown key "gaps.limits.other"/],
    [{ staleDays: 0 }, /gaps.staleDays/],
    [{ colour: true }, /unknown key "gaps.colour"/],
  ];
  for (const [extra, pattern] of cases) {
    const env = gapsEnv(extra);
    const r = lk(env, ["gap", "check"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, pattern);
  }
});

function register(env) {
  put(env, "docs/gaps/GAP-0001.md", build({ sev: "blocking", surface: "[src/a/]" }, "\n## Gap\n\nBlocking thing. More.\n\n## Safe to do anyway\n\nEverything else.\n\n## Closed by\n\nA fix.\n"));
  put(env, "docs/gaps/GAP-0002.md", build({ id: "GAP-0002", surface: "[src/a/b.js]" }));
  put(env, "docs/gaps/GAP-0003.md", build({ id: "GAP-0003", sev: "watch", surface: "[decision:client]" }));
  put(env, "docs/gaps/GAP-0009.md", build({ id: "GAP-0009", surface: '["src/*.test.js"]' }));
  put(env, "docs/gaps/closed/GAP-0005.md", build({ id: "GAP-0005", closed: "2026-01-05" }));
}

test("gap list orders by severity, matches surfaces both ways and honours --sev and --all", () => {
  const env = gapsEnv();
  register(env);
  put(env, "src/a/b.js", "x\n");
  const ids = (args, cwd) => JSON.parse(lkOkIn(env, cwd ?? env.proj, [...args, "--json"])).map((g) => g.id);
  assert.deepEqual(ids(["gap", "list"]), ["GAP-0001", "GAP-0002", "GAP-0009", "GAP-0003"]);
  assert.deepEqual(ids(["gap", "list", "src/a/b.js"]), ["GAP-0001", "GAP-0002"]);
  assert.deepEqual(ids(["gap", "list", "src"]), ["GAP-0001", "GAP-0002", "GAP-0009"]);
  assert.deepEqual(ids(["gap", "list", "src/a/c.js"]), ["GAP-0001"]);
  assert.deepEqual(ids(["gap", "list", "src/x.test.js"]), ["GAP-0009"]);
  assert.deepEqual(ids(["gap", "list", "lib/x.test.js"]), []);
  assert.deepEqual(ids(["gap", "list", "decision:"]), ["GAP-0003"]);
  assert.deepEqual(ids(["gap", "list", "elsewhere/"]), []);
  assert.deepEqual(ids(["gap", "list", "a/b.js"], path.join(env.proj, "src")), ["GAP-0001", "GAP-0002"]);
  assert.deepEqual(ids(["gap", "list", "--sev", "watch"]), ["GAP-0003"]);
  assert.deepEqual(ids(["gap", "list", "--all"]), ["GAP-0001", "GAP-0002", "GAP-0009", "GAP-0003", "GAP-0005"]);
  assert.equal(lk(env, ["gap", "list", "--sev", "nope"]).status, 1);
  assert.equal(lk(env, ["gap", "list", "../elsewhere"]).status, 1);
  const text = lkOk(env, ["gap", "list", "src/a/b.js"]).split("\n");
  assert.deepEqual(text, ["GAP-0001  blocking  Blocking thing.", "  safe: Everything else.", "GAP-0002  deferred  The parser skips rows.", "  safe: Build past it."]);
});

test("gap show prints the file, and verify and close edit it in place without a commit", () => {
  const env = gapsEnv();
  put(env, "docs/gaps/GAP-0001.md", build({ verified: "2026-01-01" }, `${DEFAULT_SECTIONS}\n## Detail\n\nMore.\n`));
  const before = fs.readFileSync(path.join(env.proj, "docs/gaps/GAP-0001.md"), "utf8");
  assert.equal(lkOk(env, ["gap", "show", "GAP-0001"]), before.trimEnd());
  assert.equal(gapJson(env, ["gap", "show", "GAP-0001"]).status, "open");
  const unknown = lk(env, ["gap", "show", "GAP-0099"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown gap GAP-0099/);
  const traversal = lk(env, ["gap", "show", "../x"]);
  assert.equal(traversal.status, 1);
  assert.match(traversal.stderr, /\.\.\/x is not a gap id \(GAP-<number>\)/);
  const out = lkOk(env, ["gap", "verify", "GAP-0001"]);
  assert.match(out, new RegExp(`^verified GAP-0001: ${today()}\\nthe gap file is not committed`));
  const verified = fs.readFileSync(path.join(env.proj, "docs/gaps/GAP-0001.md"), "utf8");
  assert.equal(verified, before.replace("verified: 2026-01-01", `verified: ${today()}`));
  const closed = lkOk(env, ["gap", "close", "GAP-0001", "--note", "A test went red then green."]);
  assert.match(closed, /^closed GAP-0001: moved docs\/gaps\/GAP-0001\.md to docs\/gaps\/closed\/GAP-0001\.md\nthe move is not committed/);
  assert.equal(fs.existsSync(path.join(env.proj, "docs/gaps/GAP-0001.md")), false);
  const moved = fs.readFileSync(path.join(env.proj, "docs/gaps/closed/GAP-0001.md"), "utf8");
  assert.equal(moved, verified.replace(`verified: ${today()}\n`, `verified: ${today()}\nclosed: ${today()}\n`).replace("\n## Detail", "\n## What proved it\n\nA test went red then green.\n\n## Detail"));
  assert.equal(check(env).status, 0);
  assert.equal(lk(env, ["gap", "close", "GAP-0001"]).status, 2);
  const again = lk(env, ["gap", "verify", "GAP-0001"]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /GAP-0001 is closed/);
});

test("gap close without a Detail section appends What proved it, and without a note adds none", () => {
  const env = gapsEnv();
  put(env, "docs/gaps/GAP-0001.md", build());
  put(env, "docs/gaps/GAP-0002.md", build({ id: "GAP-0002" }));
  for (const note of ["", "  "]) {
    const r = lk(env, ["gap", "close", "GAP-0001", "--note", note]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--note is empty/);
  }
  assert.ok(fs.existsSync(path.join(env.proj, "docs/gaps/GAP-0001.md")));
  lkOk(env, ["gap", "close", "GAP-0001", "--note", "Proved."]);
  lkOk(env, ["gap", "close", "GAP-0002"]);
  const one = fs.readFileSync(path.join(env.proj, "docs/gaps/closed/GAP-0001.md"), "utf8");
  assert.ok(one.endsWith("## Closed by\n\nA fixed parser.\n\n## What proved it\n\nProved.\n"), one);
  const two = fs.readFileSync(path.join(env.proj, "docs/gaps/closed/GAP-0002.md"), "utf8");
  assert.ok(!two.includes("What proved it") && two.includes(`closed: ${today()}`));
  assert.equal(check(env).status, 0);
});

test("gap new reserves the id in the store, writes a valid file and does not commit it", () => {
  const env = gapsEnv({}, true);
  projectRepo(env);
  const commits = git(env.proj, "rev-list", "--count", "HEAD").trim();
  const out = lkOk(env, ["gap", "new", "--sev", "blocking", "--surface", "src/a.js,decision:client", "--title", "The parser skips rows.", "--safe", "Read files.", "--closed-by", "A fix."]);
  assert.match(out, /^docs\/gaps\/GAP-0001\.md\nGAP-0001 created; lk does not commit it/);
  assert.equal(fs.readFileSync(path.join(env.proj, "docs/gaps/GAP-0001.md"), "utf8"), build({ id: "GAP-0001", sev: "blocking", surface: "[src/a.js, decision:client]" }, "\n## Gap\n\nThe parser skips rows.\n\n## Safe to do anyway\n\nRead files.\n\n## Closed by\n\nA fix.\n"));
  assert.equal(git(env.proj, "rev-list", "--count", "HEAD").trim(), commits);
  assert.match(git(env.proj, "status", "--porcelain", "-uall"), /docs\/gaps\//);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 0, GAP: 1 });
  assert.match(git(env.remote, "log", "-1", "--format=%s", "main").trim(), /^gap\(GAP-0001\): reserve id [0-9a-f]{8}$/);
  assert.equal(check(env).status, 0);
  const second = gapJson(env, ["gap", "new", "--sev", "watch", "--surface", "src/a.js", "--title", "Second."]);
  assert.equal(second.id, "GAP-0002");
  assert.match(second.warnings.join("\n"), /placeholder/);
  assert.match(fs.readFileSync(path.join(env.proj, second.path), "utf8"), /^## Safe to do anyway\n\nTODO: /m);
});

test("gap new follows the padding of the register and starts above every existing id, open or closed", () => {
  const env = gapsEnv({}, true);
  put(env, "docs/gaps/GAP-062.md", build({ id: "GAP-062" }));
  put(env, "docs/gaps/closed/GAP-099.md", build({ id: "GAP-099", closed: "2026-01-01" }));
  assert.equal(gapJson(env, ["gap", "new", "--sev", "watch", "--surface", "src/a.js", "--title", "x"]).id, "GAP-100");
  const unpadded = gapsEnv({}, true);
  put(unpadded, "docs/gaps/GAP-7.md", build({ id: "GAP-7" }));
  assert.equal(gapJson(unpadded, ["gap", "new", "--sev", "watch", "--surface", "src/a.js", "--title", "x"]).id, "GAP-8");
  const seeded = gapsEnv({}, false);
  put(seeded, "docs/gaps/GAP-0005.md", build({ id: "GAP-0005" }));
  lkOk(seeded, ["store", "init"]);
  assert.equal(gapJson(seeded, ["gap", "new", "--sev", "watch", "--surface", "src/a.js", "--title", "x"]).id, "GAP-0006");
});

test("gap new refuses bad input before it reserves an id", () => {
  const env = gapsEnv({ limits: { gap: 10 } }, true);
  const base = ["gap", "new", "--surface", "src/a.js", "--title", "Short."];
  const cases = [
    [["--sev", "urgent"], /--sev must be one of/],
    [["--sev", "watch", "--surface", ""], /--surface needs at least one path/],
    [["--sev", "watch", "--title", "x\ny"], /--title is the gap in one line/],
    [["--sev", "watch", "--title", "A title that is far too long for the limit."], /limit 10/],
  ];
  for (const [extra, pattern] of cases) {
    const r = lk(env, [...base, ...extra]);
    assert.equal(r.status, 1, extra.join(" "));
    assert.match(r.stderr, pattern);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(storeDir(env), "counters.json"), "utf8")), { DEMO: 0, GAP: 0 });
  assert.equal(fs.existsSync(path.join(env.proj, "docs/gaps")), false);
});

test("id race: two checkouts of one store allocate different gap ids", () => {
  const env = gapsEnv({}, true);
  const other = path.join(env.root, "proj-b");
  fs.mkdirSync(path.join(other, "src"), { recursive: true });
  fs.copyFileSync(path.join(env.proj, "lanekit.json"), path.join(other, "lanekit.json"));
  fs.writeFileSync(path.join(other, "src/a.js"), "x\n");
  const args = ["gap", "new", "--sev", "watch", "--surface", "src/a.js", "--title", "x"];
  const a = JSON.parse(lkOkIn(env, env.proj, [...args, "--json"], "a")).id;
  const b = JSON.parse(lkOkIn(env, other, [...args, "--json"], "b")).id;
  const c = JSON.parse(lkOkIn(env, env.proj, [...args, "--json"], "a")).id;
  assert.deepEqual([a, b, c], ["GAP-0001", "GAP-0002", "GAP-0003"]);
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 0, GAP: 3 });
});

test("id race: a checkout that read the store before another lane reserved an id retries on the new counter", () => {
  const env = gapsEnv({}, true);
  const other = path.join(env.root, "proj-b");
  fs.mkdirSync(path.join(other, "src"), { recursive: true });
  fs.copyFileSync(path.join(env.proj, "lanekit.json"), path.join(other, "lanekit.json"));
  fs.writeFileSync(path.join(other, "src/a.js"), "x\n");
  const project = loadProject(other, other);
  const store = createStore(project, path.join(env.root, "home-b"));
  store.sync();
  const second = atFixedTime(() => {
    assert.equal(gapJson(env, ["gap", "new", "--sev", "watch", "--surface", "src/a.js", "--title", "x"]).id, "GAP-0001");
    return newGap({ project, store, values: { sev: "watch", surface: "src/a.js", title: "y" }, positionals: [] });
  });
  assert.equal(second.json.id, "GAP-0002");
  assert.ok(fs.existsSync(path.join(other, "docs/gaps/GAP-0002.md")));
  assert.deepEqual(JSON.parse(git(env.remote, "show", "main:counters.json")), { DEMO: 0, GAP: 2 });
});

test("lk check warns when a landed task closes a gap that is still open, or one that does not exist", () => {
  const env = gapsEnv({}, true);
  put(env, "docs/gaps/GAP-0001.md", build());
  put(env, "docs/gaps/closed/GAP-0002.md", build({ id: "GAP-0002", closed: "2026-01-01" }));
  lkOk(env, ["id", "GAP", "-n", "2"]);
  lkOk(env, ["new", "task", "--title", "landed-open", "--closes", "GAP-0001"]);
  lkOk(env, ["new", "task", "--title", "open-open", "--closes", "GAP-0001"]);
  lkOk(env, ["new", "task", "--title", "landed-closed", "--closes", "GAP-0002"]);
  lkOk(env, ["new", "task", "--title", "unknown", "--closes", "GAP-0099"]);
  lkOk(env, ["new", "task", "--title", "dropped", "--closes", "GAP-0098"]);
  for (const id of ["DEMO-0001", "DEMO-0003"]) lkOk(env, ["claim", id]), lkOk(env, ["done", id, "--landed"]);
  lkOk(env, ["set", "DEMO-0005", "state=dropped"]);
  const r = JSON.parse(lkOk(env, ["check", "--json"]));
  assert.deepEqual(r.warnings, ["DEMO-0001 is landed but closes GAP-0001, which is still open", "DEMO-0004 closes GAP-0099, which does not exist"]);
  const noGaps = setup();
  lkOk(noGaps, ["new", "task", "--title", "t", "--closes", "GAP-0099"]);
  assert.deepEqual(JSON.parse(lkOk(noGaps, ["check", "--json"])).warnings, []);
});

test("landing a task reminds about each gap it closes that is still open", () => {
  const env = gapsEnv({}, true);
  put(env, "docs/gaps/GAP-0001.md", build());
  put(env, "docs/gaps/closed/GAP-0002.md", build({ id: "GAP-0002", closed: "2026-01-01" }));
  lkOk(env, ["new", "task", "--title", "t", "--closes", "GAP-0001,GAP-0002"]);
  lkOk(env, ["new", "task", "--title", "u", "--closes", "GAP-0001"]);
  lkOk(env, ["claim", "DEMO-0001"]);
  const review = lkOk(env, ["done", "DEMO-0001"]);
  assert.equal(review, "DEMO-0001 -> review");
  const landed = lkOk(env, ["done", "DEMO-0001", "--landed"]);
  assert.equal(landed, "DEMO-0001 -> landed\nreminder: DEMO-0001 closes GAP-0001, which is still open: run lk gap close GAP-0001 and commit it");
  lkOk(env, ["claim", "DEMO-0002"]);
  assert.deepEqual(JSON.parse(lkOk(env, ["done", "DEMO-0002", "--landed", "--json"])).openGaps, ["GAP-0001"]);
});

test("lk land prints the same reminder after the push", () => {
  const env = gapsEnv({}, true);
  put(env, "docs/gaps/GAP-0001.md", build());
  projectRepo(env, { gate: ["true"] });
  lkOk(env, ["lane", "create", "a"]);
  const dir = fs.realpathSync(`${env.proj}-lane-a`);
  lkOk(env, ["new", "task", "--title", "t", "--closes", "GAP-0001"]);
  lkOkIn(env, dir, ["start"]);
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "work");
  const out = lkOkIn(env, dir, ["land"]);
  assert.match(out, /^landed [0-9a-f]+\.\.[0-9a-f]+ on main\nreminder: DEMO-0001 closes GAP-0001, which is still open/);
});

test("the dashboard shows the Gaps section with counts, blocking gaps and the not re-verified count", () => {
  const env = gapsEnv({ staleDays: 30 }, true);
  register(env);
  put(env, "docs/gaps/GAP-0006.md", build({ id: "GAP-0006", sev: "blocking", verified: "2000-01-01", surface: "[src/a.js]" }));
  put(env, "docs/gaps/GAP-0007.md", "garbage\n");
  const text = lkOk(env, []);
  const at = text.split("\n");
  const i = at.indexOf("Gaps");
  assert.deepEqual(at.slice(i, i + 5), ["Gaps", "5 open: 2 blocking, 2 deferred, 1 watch  ·  1 not re-verified  ·  1 unreadable", "  GAP-0001  Blocking thing.", "  GAP-0006  The parser skips rows.", ""]);
  const json = gapJson(env, []).gaps;
  assert.deepEqual([json.open, json.bySeverity, json.notReverified, json.unreadable, json.trend], [5, { blocking: 2, deferred: 2, watch: 1 }, 1, 1, null]);
  assert.deepEqual(json.blocking.map((b) => b.id), ["GAP-0001", "GAP-0006"]);
  assert.ok(!text.includes("last 14 days"));
});

test("the dashboard has no Gaps section and no gaps key without a register", () => {
  const env = setup();
  const text = lkOk(env, []);
  assert.ok(!text.includes("Gaps"));
  assert.equal(JSON.parse(lkOk(env, ["--json"])).gaps, null);
});

test("the dashboard trend counts gap files added to the register in the last 14 days from git history", () => {
  const env = gapsEnv({}, true);
  projectRepo(env);
  const commit = (message, when) => {
    git(env.proj, "add", "-A");
    const keep = [process.env.GIT_COMMITTER_DATE, process.env.GIT_AUTHOR_DATE];
    process.env.GIT_COMMITTER_DATE = process.env.GIT_AUTHOR_DATE = when;
    try {
      git(env.proj, "commit", "-q", "-m", message);
    } finally {
      [process.env.GIT_COMMITTER_DATE, process.env.GIT_AUTHOR_DATE] = keep;
      if (keep[0] === undefined) delete process.env.GIT_COMMITTER_DATE, delete process.env.GIT_AUTHOR_DATE;
    }
  };
  const old = new Date(Date.now() - 30 * 86400000).toISOString();
  const now = new Date().toISOString();
  put(env, "docs/gaps/GAP-0001.md", build());
  put(env, "docs/gaps/GAP-0003.md", build({ id: "GAP-0003" }));
  commit("old gaps", old);
  put(env, "docs/gaps/GAP-0002.md", build({ id: "GAP-0002" }));
  put(env, "docs/gaps/GAP-0004.md", build({ id: "GAP-0004" }));
  commit("new gaps", now);
  lkOk(env, ["gap", "close", "GAP-0001", "--note", "Done."]);
  commit("close one", now);
  git(env.proj, "push", "-q", "origin", "main");
  const json = gapJson(env, []).gaps;
  assert.deepEqual(json.trend, { days: 14, opened: 2, closed: 1 });
  assert.match(lkOk(env, []), /\nlast 14 days: 2 opened, 1 closed\n/);
});

test("the trend is left out, not guessed, for a repository without history and for a shallow clone", () => {
  const env = gapsEnv({}, true);
  git(env.proj, "init", "-q", "-b", "main");
  assert.equal(gapJson(env, []).gaps.trend, null);
  projectRepo(env);
  put(env, "docs/gaps/GAP-0001.md", build());
  git(env.proj, "add", "-A");
  git(env.proj, "commit", "-q", "-m", "gap");
  git(env.proj, "push", "-q", "origin", "main");
  assert.equal(gapJson(env, []).gaps.trend.opened, 1);
  const shallow = path.join(env.root, "shallow");
  git(env.root, "clone", "-q", "--depth", "1", `file://${path.join(env.root, "project.git")}`, shallow);
  assert.equal(JSON.parse(lkOkIn(env, shallow, ["--json"])).gaps.trend, null);
  const full = path.join(env.root, "full");
  git(env.root, "clone", "-q", `file://${path.join(env.root, "project.git")}`, full);
  assert.equal(JSON.parse(lkOkIn(env, full, ["--json"])).gaps.trend.opened, 1);
});

test("reports: team gets the severity table and blocking gaps with ids, client gets counts and sentences only", () => {
  const env = gapsEnv({ staleDays: 30 }, true);
  register(env);
  const team = lkOk(env, ["report"]);
  assert.match(team, /## Gaps\n\n\| Severity \| Open \|\n\| --- \| --- \|\n\| blocking \| 1 \|\n\| deferred \| 2 \|\n\| watch \| 1 \|\n/);
  assert.match(team, /\*\*Blocking\*\*\n\n- GAP-0001: Blocking thing\. \(src\/a\/\)\n/);
  const client = lkOk(env, ["report", "--audience", "client"]);
  assert.match(client, /## Gaps\n\n4 open: 1 blocking, 2 deferred, 1 watch\.\n\n\*\*Blocking\*\*\n\n- Blocking thing\.\n/);
  assert.doesNotMatch(client, /GAP-0001|src\/a\//);
  const clientJson = lkOk(env, ["report", "--audience", "client", "--json"]);
  assert.doesNotMatch(clientJson, /GAP-0001|src\/a\//);
  const html = lkOk(env, ["report", "--format", "html", "--audience", "client"]);
  assert.match(html, /<h2>Gaps<\/h2><p>4 open: 1 blocking, 2 deferred, 1 watch\.<\/p>/);
  assert.ok(!lkOk(setup(), ["report"]).includes("## Gaps"));
});

test("portfolio shows the blocking gaps of projects that have a register", () => {
  const env = gapsEnv({}, true);
  register(env);
  fs.writeFileSync(env.machine, JSON.stringify({ machine: "m", actor: "tester", projects: [{ name: "demo", path: env.proj }] }));
  const rows = JSON.parse(lkOk(env, ["portfolio", "--json"]));
  assert.equal(rows[0].blockingGaps, 1);
  assert.match(lkOk(env, ["portfolio"]), /1 blocking gap\n/);
  const plain = setup();
  fs.writeFileSync(plain.machine, JSON.stringify({ machine: "m", actor: "tester", projects: [{ name: "demo", path: plain.proj }] }));
  assert.equal(JSON.parse(lkOk(plain, ["portfolio", "--json"]))[0].blockingGaps, null);
  assert.ok(!lkOk(plain, ["portfolio"]).includes("blocking gap"));
});

test("gap check on a project in another directory reads that project's register", () => {
  const env = gapsEnv();
  put(env, "docs/gaps/GAP-0001.md", build());
  const r = lkIn(env, env.root, ["gap", "check", "--project", env.proj]);
  assert.equal(r.status, 0, r.stderr);
});

const errorsOf = (env) => JSON.parse(lk(env, ["gap", "check", "--json"]).stdout).errors.map((e) => `${e.file}: ${e.msg}`);
const warningsOf = (env) => JSON.parse(lk(env, ["gap", "check", "--json"]).stdout).warnings.map((e) => `${e.file}: ${e.msg}`);
const newArgs = (surface) => ["gap", "new", "--sev", "watch", "--surface", surface, "--title", "x"];
const counter = (env) => JSON.parse(fs.readFileSync(path.join(storeDir(env), "counters.json"), "utf8")).GAP;

test("surfaceMustExist makes a missing surface path an error; tags, globs and closed gaps stay exempt", () => {
  const files = (env) => {
    put(env, "docs/gaps/GAP-0001.md", build({ surface: '[src/missing.js, src/a.js, decision:client, "src/*.none"]' }));
    put(env, "docs/gaps/closed/GAP-0002.md", build({ id: "GAP-0002", closed: "2026-01-01", surface: "[gone.js]" }));
  };
  const off = gapsEnv();
  files(off);
  assert.deepEqual(errorsOf(off), []);
  assert.deepEqual(warningsOf(off), ["docs/gaps/GAP-0001.md: surface path src/missing.js does not exist"]);
  const on = gapsEnv({ surfaceMustExist: true }, true);
  files(on);
  assert.equal(check(on).status, 1);
  assert.deepEqual(errorsOf(on), ["docs/gaps/GAP-0001.md: surface path src/missing.js does not exist"]);
  assert.deepEqual(warningsOf(on), []);
  const r = lk(on, newArgs("src/missing.js"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /surface path src\/missing\.js does not exist/);
  assert.equal(counter(on), 0);
  assert.equal(gapJson(on, newArgs("src/a.js,decision:client")).id, "GAP-0003");
});

test("surfaceNotIgnored makes a surface path git ignores an error, and says so outside a repository", () => {
  const files = (env) => {
    put(env, ".gitignore", "build/\n*.log\n");
    put(env, "build/out.js", "x\n");
    put(env, "build/kept.js", "x\n");
    put(env, "docs/gaps/GAP-0001.md", build({ surface: "[build/out.js, build/kept.js, src/a.js, run.log, café.log, decision:client]" }));
    git(env.proj, "init", "-q", "-b", "main");
    git(env.proj, "add", "-f", "build/kept.js");
  };
  const off = gapsEnv();
  files(off);
  assert.deepEqual(errorsOf(off), []);
  const on = gapsEnv({ surfaceNotIgnored: true }, true);
  files(on);
  assert.equal(check(on).status, 1);
  assert.deepEqual(errorsOf(on), [
    "docs/gaps/GAP-0001.md: surface path build/out.js is ignored by git, so CI cannot see it",
    "docs/gaps/GAP-0001.md: surface path run.log is ignored by git, so CI cannot see it",
    "docs/gaps/GAP-0001.md: surface path café.log is ignored by git, so CI cannot see it",
  ]);
  const r = lk(on, newArgs("build/out.js"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /build\/out\.js is ignored by git/);
  assert.equal(counter(on), 0);
  assert.equal(gapJson(on, newArgs("src/a.js")).id, "GAP-0002");
  const bare = gapsEnv({ surfaceNotIgnored: true });
  put(bare, "docs/gaps/GAP-0001.md", build());
  assert.equal(check(bare).status, 1);
  assert.match(errorsOf(bare).join("\n"), /^docs\/gaps: gaps\.surfaceNotIgnored: git check-ignore failed: fatal: not a git repository/);
});

test("idMinDigits refuses a short gap number, open or closed, and gap new pads to it", () => {
  const files = (env) => {
    put(env, "docs/gaps/GAP-7.md", build({ id: "GAP-7" }));
    put(env, "docs/gaps/GAP-0008.md", build({ id: "GAP-0008" }));
    put(env, "docs/gaps/closed/GAP-12.md", build({ id: "GAP-12", closed: "2026-01-01" }));
  };
  const off = gapsEnv();
  files(off);
  assert.deepEqual(errorsOf(off), []);
  const on = gapsEnv({ idMinDigits: 4 });
  files(on);
  assert.equal(check(on).status, 1);
  assert.deepEqual(errorsOf(on), ["docs/gaps/GAP-7.md: GAP-7 has 1 digit(s); gaps.idMinDigits is 4", "docs/gaps/closed/GAP-12.md: GAP-12 has 2 digit(s); gaps.idMinDigits is 4"]);
  const empty = gapsEnv({ idMinDigits: 5 }, true);
  const made = gapJson(empty, newArgs("src/a.js"));
  assert.equal(made.id, "GAP-00001");
  assert.equal(check(empty).status, 0);
  const narrow = gapsEnv({ idMinDigits: 3 }, true);
  put(narrow, "docs/gaps/GAP-7.md", build({ id: "GAP-7" }));
  assert.equal(gapJson(narrow, newArgs("src/a.js")).id, "GAP-008");
});

test("closedRequires needs the named sections on a closed gap, and gap close refuses without them", () => {
  const files = (env) => {
    put(env, "docs/gaps/closed/GAP-0001.md", build({ closed: "2026-01-01" }));
    put(env, "docs/gaps/closed/GAP-0002.md", build({ id: "GAP-0002", closed: "2026-01-01" }, `${DEFAULT_SECTIONS}\n## What proved it\n\nA test.\n`));
    put(env, "docs/gaps/GAP-0003.md", build({ id: "GAP-0003" }));
  };
  const off = gapsEnv();
  files(off);
  assert.deepEqual(errorsOf(off), []);
  const on = gapsEnv({ closedRequires: ["What proved it"] });
  files(on);
  assert.deepEqual(errorsOf(on), ["docs/gaps/closed/GAP-0001.md: missing section ## What proved it (gaps.closedRequires)"]);
  const bare = lk(on, ["gap", "close", "GAP-0003"]);
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /--note is required: gaps.closedRequires names "What proved it"/);
  assert.ok(fs.existsSync(path.join(on.proj, "docs/gaps/GAP-0003.md")));
  lkOk(on, ["gap", "close", "GAP-0003", "--note", "A test went red, then green."]);
  assert.deepEqual(errorsOf(on), ["docs/gaps/closed/GAP-0001.md: missing section ## What proved it (gaps.closedRequires)"]);
  const detail = gapsEnv({ closedRequires: ["What proved it", "Detail"] });
  put(detail, "docs/gaps/GAP-0001.md", build());
  const r = lk(detail, ["gap", "close", "GAP-0001", "--note", "Proved."]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /GAP-0001 has no ## Detail section, which gaps.closedRequires needs on a closed gap/);
  assert.ok(fs.existsSync(path.join(detail.proj, "docs/gaps/GAP-0001.md")));
});

test("strictFiles makes any file in the register that is not a gap file an error, except the allow list", () => {
  const files = (env) => {
    put(env, "docs/gaps/GAP-0001.md", build());
    put(env, "docs/gaps/README.md", "# register\n");
    put(env, "docs/gaps/notes.txt", "x\n");
    put(env, "docs/gaps/index.json", "{}\n");
    put(env, "docs/gaps/closed/GAP-0002.txt", "x\n");
    put(env, "docs/gaps/closed/readme.md", "x\n");
  };
  const off = gapsEnv();
  files(off);
  assert.deepEqual(errorsOf(off), []);
  const on = gapsEnv({ strictFiles: true });
  files(on);
  assert.equal(check(on).status, 1);
  const stray = (rel) => `docs/gaps/${rel}: not a GAP-<number>.md gap file`;
  assert.deepEqual(errorsOf(on), [stray("index.json"), stray("notes.txt"), stray("closed/GAP-0002.txt"), stray("closed/readme.md")]);
  const allowed = gapsEnv({ strictFiles: true, allow: ["README.md", "index.json", "notes.txt", "readme.md"] });
  files(allowed);
  assert.deepEqual(errorsOf(allowed), [stray("closed/GAP-0002.txt")]);
});

test("configuration of the optional gap rules is validated", () => {
  const cases = [
    [{ surfaceMustExist: "yes" }, /"gaps.surfaceMustExist" must be true or false/],
    [{ surfaceNotIgnored: 1 }, /"gaps.surfaceNotIgnored" must be true or false/],
    [{ idMinDigits: 0 }, /"gaps.idMinDigits" must be an integer >= 1/],
    [{ idMinDigits: 2.5 }, /"gaps.idMinDigits" must be an integer >= 1/],
    [{ closedRequires: ["Proof"] }, /"gaps.closedRequires" names Proof, which is not a section/],
    [{ closedRequires: "What proved it" }, /"gaps.closedRequires" must be a list/],
    [{ strictFiles: "true" }, /"gaps.strictFiles" must be true or false/],
    [{ allow: ["README.md"] }, /"gaps.allow" needs "gaps.strictFiles": true/],
    [{ strictFiles: true, allow: ["sub/README.md"] }, /"gaps.allow" lists file names, not paths/],
  ];
  for (const [extra, pattern] of cases) {
    const r = lk(gapsEnv(extra), ["gap", "check"]);
    assert.equal(r.status, 1, JSON.stringify(extra));
    assert.match(r.stderr, pattern, JSON.stringify(extra));
  }
});

function landedRegister() {
  const env = gapsEnv({}, true);
  projectRepo(env);
  put(env, "docs/gaps/GAP-0001.md", build({ sev: "blocking" }));
  put(env, "docs/gaps/GAP-0002.md", build({ id: "GAP-0002", sev: "deferred" }));
  put(env, "docs/gaps/closed/GAP-0003.md", build({ id: "GAP-0003", closed: today() }, `${DEFAULT_SECTIONS}\n## What proved it\n\nA test.\n`));
  git(env.proj, "add", "-A");
  git(env.proj, "commit", "-q", "-m", "gaps");
  git(env.proj, "push", "-q", "origin", "main");
  return env;
}

test("the dashboard, reports and gap list read the register from origin/<landBranch>, not the working tree", () => {
  const env = landedRegister();
  put(env, "docs/gaps/GAP-0004.md", build({ id: "GAP-0004", sev: "blocking" }));
  fs.rmSync(path.join(env.proj, "docs/gaps/GAP-0002.md"));
  const dash = gapJson(env, []).gaps;
  assert.equal(dash.open, 2, "the unpushed gap is not counted, the unpushed deletion is not seen");
  assert.deepEqual(dash.blocking.map((b) => b.id), ["GAP-0001"]);
  assert.deepEqual(gapJson(env, ["gap", "list"]).map((g) => g.id), ["GAP-0001", "GAP-0002"]);
  assert.deepEqual(gapJson(env, ["gap", "list", "--all"]).map((g) => [g.id, g.status, g.path]), [["GAP-0001", "open", "docs/gaps/GAP-0001.md"], ["GAP-0002", "open", "docs/gaps/GAP-0002.md"], ["GAP-0003", "closed", "docs/gaps/closed/GAP-0003.md"]]);
  const report = lkOk(env, ["report", "--audience", "team"]);
  assert.match(report, /GAP-0001/);
  assert.doesNotMatch(report, /GAP-0004/);
  const md = lkOk(env, ["gap", "list"]);
  assert.match(md, /GAP-0001 {2}blocking {2}The parser skips rows\./);
  assert.doesNotMatch(md, /GAP-0004/);
});

test("a gap file read from the tree is parsed like one from disk, and a bad one is unreadable, not fatal", () => {
  const env = landedRegister();
  put(env, "docs/gaps/GAP-0005.md", "---\nid: GAP-0005\nsev: [broken\n---\n");
  git(env.proj, "add", "-A");
  git(env.proj, "commit", "-q", "-m", "bad gap");
  git(env.proj, "push", "-q", "origin", "main");
  const dash = gapJson(env, []).gaps;
  assert.equal(dash.open, 2);
  assert.equal(dash.unreadable, 1);
});

test("without origin/<landBranch> the working tree is read, as before", () => {
  const env = gapsEnv({}, true);
  projectRepo(env, { landBranch: "nowhere" });
  put(env, "docs/gaps/GAP-0001.md", build());
  assert.equal(gapJson(env, []).gaps.open, 1);
});

test("lk check refuses an open task whose path covers the whole gaps directory; landed and narrower paths are fine", () => {
  const env = gapsEnv({}, true);
  const ok = lkOk(env, ["new", "task", "--title", "narrow", "--paths", "docs/gaps/GAP-0001.md,src/"]);
  for (const bad of ["docs/gaps", "docs/gaps/", "docs", "./docs"]) {
    const r = lk(env, ["new", "task", "--title", `covers ${bad}`, "--paths", bad]);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /covers the whole gaps directory docs\/gaps/);
  }
  assert.match(lkOk(env, ["check"]), /^ok$/m);
  const landed = lkOk(env, ["new", "task", "--title", "old work", "--paths", "src/"]);
  lkOk(env, ["claim", landed]);
  lkOk(env, ["done", landed, "--landed"]);
  lkOk(env, ["set", landed, "paths=docs"]);
  assert.match(lkOk(env, ["check"]), /^ok$/m);
  assert.ok(ok);
});

test("a task that already covers the gaps directory can still be claimed and finished; changing its paths to one is refused", () => {
  const env = gapsEnv({}, true);
  const id = lkOk(env, ["new", "task", "--title", "legacy", "--paths", "src/"]);
  const file = path.join(storeDir(env), "items", `${id}.md`);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^paths: .*$/m, "paths: [docs/gaps/]"));
  assert.match(lk(env, ["check"]).stdout, /covers the whole gaps directory/);
  assert.equal(lk(env, ["check"]).status, 1);
  lkOk(env, ["claim", id]);
  assert.equal(lk(env, ["set", id, "paths=docs"]).status, 1, "a new path of that kind is refused");
  lkOk(env, ["set", id, "paths=src/,docs/gaps/GAP-0001.md"]);
  lkOk(env, ["done", id, "--landed"]);
  assert.match(lkOk(env, ["check"]), /^ok$/m);
});
