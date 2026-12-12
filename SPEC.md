# lanekit specification

This file specifies the behaviour of lanekit 0.5. It is organised by topic. The README
is the front page and the pages under `docs/` explain the ideas and show how to use them;
this file states the rules. The history of
how the rules arrived is in `CHANGELOG.md`.

lanekit coordinates work on a project across lanes (persistent clones) and machines. It
keeps a planning store in its own git repository and manages lanes, project services,
landing and an unattended runner.

Hard rules for the code:

- Node >= 22, ES modules, no dependencies, no build step. Tests use `node:test`.
- The kit holds no project data. Nothing in code, tests or docs names a real project,
  client or company; examples use `demo` / `DEMO`.
- Smallest correct thing: no plugin system, no abstraction without two users.
- No comments unless the why is non-obvious.

Source layout:

```
bin/lk.mjs            entry; parses argv, dispatches, sets the exit code
src/commands/*.mjs    one file per command; each exports `meta` and `run`
src/config.mjs        project and machine configuration
src/frontmatter.mjs   parse and serialise the restricted frontmatter
src/git.mjs           thin wrappers over `git` (execFile, never a shell string)
src/store.mjs         store checkout, sync, commit-and-push with retry
src/items.mjs         load, validate, graph helpers
src/plandoc.mjs       plan documents: parse, check, apply, export (see 11)
src/gaps.mjs          gap files: parse, validate, query, trend (see 12)
src/merged.mjs        the merge verdict of a review task, from git (see 7.1)
src/migrations.mjs    migration chains, units, kept and protected units (see 7.4)
src/eligibility.mjs   which items a lane may take
src/progress.mjs      weights, progress, forecast, bars
src/report.mjs        team and client reports
src/tiers.mjs         roles, tiers, efforts, model selection (see 13)
src/result.mjs        the structured result (see 13.1)
src/brief.mjs         the brief (see 13.2)
src/portfolio.mjs     cross-project reading and the runner's yield decision
src/runner.mjs        the unattended runner
test/*.test.mjs
```

## 1. Store and files

### 1.1 Store

The store is a git repository of Markdown and JSON files. Layout:

```
items/DEMO-0001.md     tasks and questions
plans/<key>.md         plans (key is a lowercase slug)
counters.json          {"DEMO": 12, "GAP": 40}: last allocated number per prefix
control/<machine>.json runner pause state (see 8.7)
activity/<machine>/<lane>.json  a worker's heartbeat (see 8.10)
STATUS.md              the status page (see 9.7), when written
archive/               anything; ignored by lanekit
```

`check` ignores `control/`, `activity/` and `archive/`.

The checkout of a store is `$LANEKIT_HOME/stores/<project>`. `LANEKIT_HOME` defaults to
`~/.local/share/lanekit`. lanekit clones the store on first use. `lk store init` creates
the layout and `counters.json` in an empty remote and refuses if `items/` exists.

### 1.2 Gaps

When `gaps` is configured, gaps live in the project repo, not in the store:
`<gaps.dir>/<id>.md` is an open gap and `<gaps.dir>/closed/<id>.md` a closed one, for ids
matching `^<gaps.prefix>-\d+$`. Their format and commands are in section 12. Item ids that
other items name (`depends_on`) resolve against the file names. `lk id <PREFIX>` and
`lk gap new` allocate gap ids from `counters.json`.

### 1.3 Project settings

lk walks up from the working directory (`--project <dir>` starts the walk in another
directory) and takes the first folder that holds `lanekit.json` or `.lanekit/workspace.json`;
in one folder `lanekit.json` wins. Finding neither is a usage error.

- **The workspace file** is the `lanekit.json` at the root of a workspace. It is local to
  that folder on that host, in no repository, and only finds the store: `project`
  (required), `store.remote` (required), `store.branch` (default `main`), `checkout` (the
  folder of the project's main checkout inside the workspace, default `code`) and `lanes`,
  the lanes that differ from a plain dev lane at `lanes/<name>` (6.1): `{ "<name>": {
  "kind": "dev" | "server", "own": true | false, "worker": true | false, "path": "<dir>",
  "ignored": true | false } }` (defaults `dev`, `false`, `false`, `lanes/<name>`, `false`; a
  lane name matches `^[a-z0-9]+$`; `worker` needs `own`; a relative `path` is taken from the
  workspace). The folder that holds it is the workspace.
- **A settings file** is a `lanekit.json` with any other top-level key: it holds the
  settings below, as in a project set up before the store held them. The two never overlap,
  because the settings always name `idPrefix` and the workspace file never does; a file
  that mixes them is a settings file with unknown keys, an error. A settings file is read
  where it is found, in a repository or at a workspace root (then the folder is the
  workspace too), until `lk config migrate` moves the settings to the store.
- **The old workspace file** `.lanekit/workspace.json` of lk 0.10 and earlier is read like
  the workspace file, without `lanes` (any other key is an error). `lk check` warns about it,
  and `lk workspace sync` converts it.

Two folders follow from what was found. The **main checkout** (`root`) is the folder of a
settings file, or `<workspace>/<checkout>`; a workspace whose checkout folder does not
exist, and a settings file outside a repository, have none, and `root` is then the
workspace folder. The **checkout** is where repository paths resolve, such as the gap
register (12) and the path arguments of `lk gap list`: inside a registered lane (6.2) that
lane, whether or not it holds a `lanekit.json`; elsewhere the folder of a settings file,
or the main checkout of a workspace. At a workspace root without a main checkout there is
none: commands that write repository files there refuse and name the free lane (6.4), and
commands that only read fall back to a lane (12.5). `lk lane add` and the project
directory of 6.1 keep using the main checkout.
- **The store's `config/project.json`** holds the same settings as a settings file, without
  `store`. Once it exists, lk reads the settings from it after the sync and no longer from
  the settings file, so every machine reads the same ones; `project` in it must equal the name
  in the file that found the store. A workspace file whose store has no
  `config/project.json` is a usage error. `agent.rules`, `run.implementPrompt` and
  `run.reviewPrompt` are then paths inside `config/agents/` of the store.

`lk config get [<key>]` prints the settings in use, or one of them by dotted key (`gate.0`,
`branches.work`); its JSON names `source` (`file` or `store`) and the file.
`lk config set <key> <value>` and `lk config set <key> --unset` change one setting of the
store (exit 2 while the settings are in a settings file): the value is parsed as JSON and
taken as a string when it is not JSON, the result is validated like the file, and the
commit is `config: set <key> (<actor>)`. An unchanged value makes no commit.

`lk config migrate [--workspace <dir>]` moves the settings of a settings file into the store
in one commit, `config: migrate lanekit.json (<actor>)`: `config/project.json`, and the
files named by `agent.rules`, `run.implementPrompt` and `run.reviewPrompt` copied to
`config/agents/<base name>` with the keys rewritten. It writes the workspace file
`<dir>/lanekit.json`, or the one of the workspace that was found: `project` and `store`,
keeping `checkout` and `lanes` of a workspace file already there. A settings file at the
workspace root is that file, so it is rewritten in place. It removes an old workspace file
in that folder. A settings file inside a repository is left for the owner to remove in a
commit: an older lk still reads it. Run again, it only writes the workspace file.

`lk workspace sync [--force]` first converts an old workspace file: it writes its keys to
`lanekit.json` in the same folder, unless a workspace file is there already, and removes it
(and `.lanekit/` when that is empty), printing `converted .lanekit/workspace.json to <file>`;
next to a settings file it converts nothing and says to run `lk config migrate`. Next it
moves the machine file's lanes of the project into the workspace `lanekit.json` (6.1),
printing `moved lanes <names> from <machine file> to <file>`. Then it writes `AGENTS.md` in
the workspace from
`config/agents/AGENTS.md` of the store, and `CLAUDE.md` with the same text
(not an `@AGENTS.md` import, which Claude Code started in a lane asks to allow).
Both start with a line that marks them as written by lk. A file without that line is not
overwritten (exit 2) unless `--force`. `lk sync` does the same when the store has the
guide, and prints a refusal as a warning. Outside a workspace, and without the guide and
nothing to convert or move, `lk workspace sync` is a usage error; having done either, it says
`the store has no config/agents/AGENTS.md: no AGENTS.md written` and exits 0.

`lk check` warns about an old workspace file that is read (`<file> is the old workspace
file: lk workspace sync converts it to <workspace>/lanekit.json`), about one next to a
workspace file (`... is no longer read, <workspace>/lanekit.json is the workspace file:
remove it`), and about a settings file at the workspace root once the store holds the
settings (`<file> holds project settings that are no longer read, the store holds them: lk
config migrate leaves only the project name and the store in it`).

A top-level key of the settings other than those below is an error naming the key.

| Key | Rule |
| --- | --- |
| `project` | required, non-empty string |
| `idPrefix` | required; uppercase letters and digits, starting with a letter |
| `store.remote` | required; a git URL or a path |
| `store.branch` | optional; default `main` |
| `gaps` | optional; `dir` and `prefix` are required when present; `severities`, `blocking`, `limits`, `staleDays`, `tags` are optional (see 12.1) |
| `minVersion` | optional; `major.minor.patch`. A command that writes to the store, run by an `lk` older than this, is refused with exit 2 (4.2); reads still work |
| `branches.base` | optional string: the project's own branch. Default: the default branch of the remote (`origin/HEAD` of the lane, the main checkout or a registered lane), read when a command runs |
| `branches.work` | optional string: the branch lanekit lands work on. Default `branches.base` |
| `branches.deleteMerged` | optional boolean, default `false`: `lk reconcile --apply` deletes the remote branch `review/<id>` of a landed task once `branches.base` holds it (7.2). Only with `branches.base` set under that name, not by default and not through `integrationBranch`: otherwise the configuration is an error |
| `branches.archiveTags` | optional boolean, default `false`: push the tag `archive/<id>` at the tip of a branch before it is deleted |
| `integrationBranch`, `landBranch` | the old names of `branches.base` and `branches.work`, still read. An old and a new name that differ are an error |
| `lane.setup` | optional list of commands run by `lk lane create` |
| `lane.copy` | optional list of files copied by `lk lane create` |
| `lane.pathTemplate` | optional; where `lk lane create` clones, default `{parent}/{dir}-lane-{lane}`; see 6.1 |
| `gate` | optional list of commands run before a push |
| `precheck` | optional list of commands run by `lk precheck` and by the runner before it publishes for review (13.6) |
| `sets` | optional named check sets that a machine profile picks with `set` (1.4) |
| `serialPaths` | optional list of paths inside the project where two branches cannot both add a file, such as a migration chain (3) |
| `bundle` | optional `{ min, maxGates, maxWaitHours, incomingGate, maxPushRetries, maxStack }`: `min`, `maxGates` and `maxWaitHours` are positive integers with defaults 3, 4 and 24, `incomingGate` is a list of commands (default none), `maxPushRetries` an integer of 0 or more (default 3), `maxStack` an integer of 0 or more (default 0, which is never); with the block the worker bundles by itself (7.3), and with `maxStack` above 0 an idle lane takes tasks stacked on reviewed work (8.3) |
| `migrations` | optional; the migration chains of the project and what lanekit does with them (7.4). Absent means off |
| `services.up`, `services.down` | optional lists of commands |
| `run` | optional runner settings (see 8.1) |
| `agent` | optional; `tiers` (ordered list of lowercase names, last = strongest, default `["fast","standard","deep"]`), `efforts` (default `["low","medium","high"]`), `models` (tier or `default` to model name) and `rules` (path inside the project of the standing rules for agents, printed by `lk brief`). Unknown keys are errors |
| `stamps` | accepted and ignored |

A missing optional key is an error only when a command needs it; the error names the key.
Every list holds non-empty strings.

This specification calls `branches.work` `landBranch` and `branches.base`
`integrationBranch`. `landBranch` is the branch all landing goes through. Wherever this specification says a lane
starts from, rebases onto or pushes to "the land branch", it means `landBranch`. A human
merges `landBranch` into `integrationBranch` by merge request. When `landBranch` differs
from `integrationBranch`, nothing in lanekit pushes to `integrationBranch`: `lk land --to
<integrationBranch>` is refused with exit 2.

Command strings (`lane.setup`, `gate`, `services.*`) run through `sh -c` with the lane
directory as the working directory and inherit stdio. `{lane}` is replaced by the lane name
and `{base}` by `origin/<landBranch>` (for `lk land --to X`, by `origin/X`).

### 1.4 Machine file

`~/.config/lanekit/machine.json`; the environment variable `LANEKIT_MACHINE` overrides the
path. The file is optional, and no host needs to edit it: a host with none is named after
its host name and keeps its workspaces in lk's state (10.1). It must be a JSON object.
lanekit rewrites it when a lane outside a workspace with a `lanekit.json` is added or
removed, and `lk init` and `lk machine sync` write `machine` and `portfolio` in it, keeping
unknown keys and 2-space JSON.

| Key | Rule |
| --- | --- |
| `machine` | machine name; default the host name |
| `actor` | default for `--as` outside a lane; default the host name |
| `user` | the `--who` used by bare `lk`; default `user` |
| `maxActiveLanes` | positive integer; the most tasks `<machine>:*` may hold claimed. Absent: no limit |
| `projects` | list of `{ name, path, priority?, group? }`; still read and copied into the host's workspaces (10.1), then no longer needed |
| `portfolio` | `{ remote, branch?, root? }`: the portfolio repository of this machine (10.6), `branch` default `main`, `root` (default `~/lanekit`) where `lk machine sync` makes workspaces. Written by `lk machine sync` |
| `runner` | runner settings (see 8.1) |
| `lanes` | list of `{ project, name, path, kind }`; in a workspace with a `lanekit.json`, moved there by `lk workspace sync` (6.1) |

`kind` is `dev` or `server` (default `dev`). A lane name matches `^[a-z0-9]+$`. Paths may
start with `~/`.

`lk check` says what the file holds that is no longer needed: `<file>: "projects" is no
longer needed, lk keeps the workspaces of this machine in <home>/state.json: remove it`,
and `<file>: "lanes" is empty and no longer needed: remove it`, besides the lanes of
6.1.

#### Machine profiles

The store may hold one profile per machine, `config/machines/<machine>.json`, named after
`machine` of the machine file (a name of letters, digits, `.`, `_` and `-`; any other name
has no profile). Every machine reads its own after the sync, so a profile is changed from
any machine. All keys are optional; an unknown key is a usage error.

| Key | Rule |
| --- | --- |
| `tiers` | the tiers of `agent.tiers` this machine takes by itself. Absent: all |
| `roles` | the roles it takes by itself; a task without a role is taken. Absent: all |
| `provides` | list of lowercase words (`[a-z0-9][a-z0-9_-]*`) for what the host offers, such as `docker` or `macos`; see `needs` in 2.2. Absent: nothing |
| `lanes` | positive integer; replaces `maxActiveLanes` of the machine file |
| `heavy` | command prefixes; replaces `runner.heavy` of the machine file (13.5) |
| `heavySlots` | positive integer, default 1: how many heavy commands run at once (13.5) |
| `minFreeMemMb` | replaces `runner.minFreeMemMb` of the machine file |
| `env` | `{ NAME: "value" }`, set in the environment of `lk` and so of every command it runs |
| `set` | `full` (default), or the name of a set of the project settings |
| `bundle.after` | optional list of commands that run on this machine after a bundle (7.3) |
| `whenIdle` | `{ "gaps": { "max", "severity", "paths", "tier" } }`, checked as `run.whenIdle` (8.12), except that `max` may be 0; replaces the project's `run.whenIdle.gaps` on this machine, and with `max` 0 the machine makes no fallback task (the other keys are then not checked, and no `gaps` register is needed). Absent: the project's rule |
| `keepAwake` | `true` or `false`, default `true`: on macOS the worker keeps the host awake while it has work (8.13). `false` in the profile of any project the worker serves turns it off |
| `memoryMaxMb` | integer >= 0: the hard memory limit, in MB, of the worker's systemd unit (`MemoryMax`, 8.13). Absent: the RAM of the host less 2048 MB, at least half of it. `0`: no limit. The worker serves every project of the host, so the unit takes the lowest cap of the profiles of all of them (8.13) |
| `memoryHighMb` | integer >= 1, not above `memoryMaxMb`, not with `memoryMaxMb` 0: the soft limit (`MemoryHigh`, 8.13). Absent: 1024 MB under the hard limit, at least three quarters of it; a value above the default hard limit is lowered to it |
| `notify` | a shell command the worker runs once for each silent-host item it raises (8.10), without waiting for it: `sh -c <command>` in a process group of its own, with the item's title as `$1` and in `LANEKIT_NOTIFY_TITLE`, its id in `LANEKIT_NOTIFY_ID` and the host in `LANEKIT_NOTIFY_HOST`. The group is killed when the command still runs after a minute. A command that cannot start, exits nonzero or is killed prints `lk run: notify for <id> failed: <reason>`. A run that ends by itself, as with `--once`, ends after the command did; a worker that a signal ends (8.9), at once or after its running tasks, kills the command then. Set it once every host that reads the store runs an lk that knows the key and keeps the heartbeats of 8.10. Absent: none |

Project settings key `sets`: `{ "<name>": { "gate"?: [...], "precheck"?: [...] } }`, the
name lowercase and not `full`. On a machine whose profile names a set, the `gate` and the
`precheck` of that set replace the project's; a list the set does not name stays the
project's. Under a set other than `full`, `lk land` exits 2 (nothing reaches a branch on
less than the full gate), and the runner records `gate=pass(<set>)`.

"Takes by itself" is `lk next --take` and the runner: a task whose tier is not in `tiers`
(a task without a tier counts as the strongest tier), or whose `role` (or the role of a
legacy stamp) is not in `roles`, is skipped; the runner logs why. `lk claim` and
`lk start` with an id are a person's choice and are not narrowed by `tiers` and `roles`.

A task whose `needs` (2.2) are not all in `provides` is never taken: `lk next --take` and the
runner skip it, and `lk claim` and `lk start` refuse it with exit 2, `<id> needs <words>,
which this machine's profile does not provide`. A machine with no profile provides nothing.

`lk config get --machine <name> [<key>]` prints a profile (exit 1 when the store has none),
and `lk config set --machine <name> <key> <value>` or `--unset` changes one key of it,
creating the file, validated like the file, in one commit `config: set <name> <key>
(<actor>)`; it works wherever the project settings are. `lk check` lists each profile that
cannot be read as a defect.

### 1.5 Local state

All under `$LANEKIT_HOME`:

- `state.json`: `{ "activeProject": "demo" | null }`, which project has its services up,
  and `"sessionTier": { "<project>": "<tier>" }`, the `--tier` of the last `lk claim` or
  `lk start` per project (9.4).
- `locks/land-<project>.lock` (7), `locks/run-<project>-<lane>.lock`, `locks/store-<project>.lock` (7.3): lock files holding a pid (see 4.4).
- `runs/<project>/<lane>.bundle.json`: what the bundle that runs in the lane does now (7.3).
- `runs/<project>/no-stack.json`: the stacked takes the worker gave up (8.3).
- `runs/<project>/<lane>.json`: runner journal. It names the `agent` that wrote it (absent: `claude-code`); a journal of another agent than the selected one is refused. `.outcome.json`: outcome file. `.result`: the agent's result file (13.1). `.log`:
  appended log (see 8.2).

Tests set `LANEKIT_HOME` and `LANEKIT_MACHINE` to temporary paths and use local bare
repositories as remotes. `LANEKIT_FRESH_SEC` (default 30, 4.1), `LANEKIT_SLOW_SYNC_SEC`
(default 5, 4.1) and `LANEKIT_GIT_TIMEOUT_SEC` (default 120, 4.1) tune the sync; tests set the
first to 0. `LANEKIT_STORE_WAIT_SEC` (default 300, 7.3) is how long a bundle waits for the
store lock: a number of seconds above 0, read as `LANEKIT_GIT_TIMEOUT_SEC` is (4.1) with 0
refused as well, `LANEKIT_STORE_WAIT_SEC must be a number of seconds above 0, not "<value>"`
(exit 1).

## 2. Item model and states

### 2.1 Item files

An item file is Markdown with a frontmatter block between `---` lines, then a free body.

The frontmatter is not YAML. It is one `key: value` per line. A value is a bare scalar, a
double-quoted string (`\"` and `\\` escapes), or an inline list `[a, "b, c", d]`. There is no
nesting and there are no multi-line values. The serialiser quotes a string only when needed
(leading or trailing space, starts with `[` or `"`, contains `: ` or ` #`, is empty, or,
inside a list, contains `,` or `]`). Parse then serialise preserves key order and the body
byte for byte. A malformed line is an error with file and line number.

### 2.2 Keys

| Key | Kinds | Rule |
| --- | --- | --- |
| `id` | all | required; equals the file name without `.md`. Tasks and questions: `<idPrefix>-<4+ digits>`. Plans: the slug |
| `kind` | all | `task`, `question` or `plan` |
| `title` | all | required, non-empty |
| `state` | all | see 2.3 |
| `handle` | task, question | optional lowercase slug; written by `lk plan apply` on items it creates, unique within a plan (11.4) |
| `plan` | task, question | optional; must name an existing plan |
| `phase` | task, question | optional string; if the plan lists `phases`, must be one of them |
| `phases` | plan | optional list of phase keys, in order |
| `after` | plan | optional list of `<plan>`, `<plan>:<phase>` or item ids the plan is sequenced after (section 3). An unknown id or phase, or the plan itself, is a defect |
| `depends_on` | all | list of ids: store items, plans or gap ids |
| `waits_on` | all | optional free string naming who must act (`user`, `client`, ...) |
| `lane` | task | `dev`, `server` or `any`; default `any` |
| `stamp` | task | optional string, legacy: free text such as `[role @ effort]`. Kept working: the first word is the model key of the runner when no `tier` is set (8.1), and the size class when there is no `role` or `tier` (9.1). `lk check` suggests `role` and `effort` for the form `[<role> @ <effort>]` |
| `role` | task | optional single word (`[A-Za-z0-9_-]`); a free label such as `build` or `review` |
| `tier` | task | optional; one of `agent.tiers` (1.3), the weakest session allowed to claim the task and the key of `agent.models` (8.1) |
| `effort` | task | optional; one of `agent.efforts` (1.3) |
| `paths` | task | list of repo paths the task owns; a directory ends in `/` |
| `needs` | task | list of lowercase words (`[a-z0-9][a-z0-9_-]*`) for what the host must provide, such as `docker`; a host takes the task only when its machine profile `provides` every one (1.4); `lk check` reports a word that does not match |
| `closes` | task | list of gap ids; `lk check` warns about unknown or still-open ones (2.5) and landing prints reminders (7) |
| `exit` | task, plan | optional string |
| `priority` | task, plan | integer. Tasks: default 50, lower runs first. Plans: lower is more important; plans without it sort after those with it, then by key |
| `estimate` | task | optional positive number; always wins over the derived weight |
| `summary` | all | optional one plain sentence for reports, no ids |
| `internal` | all | `true` or `false`, default false. A task of an internal plan is internal |
| `claimed_by`, `claimed_at` | task | set by `claim`; removed by `release` and when the task leaves `claimed` for `open` |
| `stacked_on` | task | list of ids; set by a stacked claim, by hand or by the worker (8.3); cleared by `release`, `park`, `reject` and `answer` of a `needs-input` task |
| `review_at` | task | ISO date-time; stamped when the state changes to `review`; removed by `reject` |
| `landed_at` | task | ISO date-time; stamped when the state changes to `landed` |
| `result_red` | task | `true` when the stored result has a failing check (13.1) |
| `precheck` | task | `passed <ISO time> <commit>`, written by `lk precheck` on the claimed task (13.6) |
| `agent_runs`, `agent_turns`, `agent_cost`, `agent_cost_unit`, `agent_tier` | task | what the runner spent on the task, appended across runs (13.7) |
| `answered_at` | question | ISO date-time; stamped when the state changes to `answered` |
| `options` | task, question | list of at least two `<key>=<text>` entries: the answers offered (2.6) |
| `recommended` | task, question | one key of `options`, the recommended answer |
| `answer_option` | task, question | the key of `options` that `lk answer` selected; written by `answer`, removed by a new `block` |
| `created` | all | ISO date, set by `new` |

`review_at`, `landed_at` and `answered_at` are stamped whenever the state changes to those values (so
`done --landed`, `land`, `accept`, `answer` and `set state=...` all stamp) unless the change
names the key itself. They are never cleared.

An unknown key, or a key that does not belong to the item's kind, is a `check` error.

### 2.3 States

- task: `open`, `claimed`, `needs-input`, `review`, `landed`, `dropped`
- question: `open`, `answered`, `dropped`
- plan: `draft`, `proposed`, `active`, `paused`, `done`, `dropped`; `waiting` is the old name of
  `paused`: it is still valid and means `paused`, and `lk plan resume` moves it to `active`

**Resolved** means: task `landed`; question `answered`; plan `done`; gap closed. `dropped`
is not resolved. An unknown id is not resolved.

### 2.4 Run records

A run record is appended under a `## Runs` heading (created once) as one list line:
`- <ISO time> <actor> <new state> commits=<range> result=<text> — <note>`, omitting absent
parts.

### 2.5 `lk check`

`check` validates the whole store, lists every defect and exits 1 if there is any. It
reports: malformed frontmatter; unknown or missing keys; an id not matching the file name;
duplicate ids; a state invalid for the kind; unknown `plan` or `phase`; a dependency on an
unknown id; a dependency cycle (it prints the cycle); a non-resolved item depending on a
`dropped` one; two `claimed`/`review` tasks with overlapping paths (a stacked item's own
base excepted); a counter lower than the highest allocated number of its prefix; a `claimed`
task without `claimed_by`; an `estimate` that is not a positive number; an `internal` that
is not `true` or `false`; a bad timestamp; a `tier` or `effort` outside the configured lists; a `role` that is not one word; a defect of `options`, `recommended` or `answer_option` (2.6); and, when `gaps` is configured, a task that is not `landed` or `dropped` with a path that covers the whole gaps directory (the directory itself or a parent of it, `.` included): `DEMO-0004: path docs/ covers the whole gaps directory docs/gaps: name the gap files the task changes`. A write refuses such a path only for a task that is new or whose `paths` change, so a task that already has one can still be claimed and finished, while `lk check` keeps reporting it.

It also prints warnings, which do not change the exit code: a task with the legacy stamp `[<role> @ <effort>]` and no `role` or `effort` (`DEMO-0001 has the legacy stamp "[assay @ high]": set role=assay effort=high`); claims older than 24 hours and
reviews older than 48 hours (both by `claimed_at`); tasks whose dependencies are all
resolved but that still carry `waits_on`; stacked items whose base was rejected, released,
dropped or is missing; and, when `gaps` is configured, a task that is not `dropped` and
`closes` an id that is no gap (`DEMO-0004 closes GAP-0099, which does not exist`), and a
`landed` task that `closes` a gap that is still open. From the settings: a configured
`landBranch` or `integrationBranch` that origin does not have (`branches.work lanekit/next
is not on origin`, from the refs of the last fetch in a checkout of the project; nothing
without a checkout); two names among those branches and `store.branch` of which one is a
folder of the other (`lanekit` and `lanekit/next`), which one repository cannot hold; a
settings file in a repository that is no longer read because the store holds the
settings; the workspace files of 1.3; and a
`config/project.json` whose last commit is not a `config: ` commit of `lk config set` or
`lk config migrate`; and a registered lane that is a clone (no `own` flag, 6.4)
with a Compose file (`compose.yaml`, `compose.yml`, `docker-compose.yaml` or
`docker-compose.yml`) that has no top-level `name:`, while neither `lane.setup` nor the lane's
`.env` mentions `COMPOSE_PROJECT_NAME`: Compose then names the containers, networks and
volumes after the folder, which a second checkout of the project can share. The JSON output
holds the warnings under `warnings`.

### 2.6 Options

A question, or a task in `needs-input`, may offer answers a person can pick with one word.
They are held in the grammar of 2.1, with no nesting: `options` is a list whose entries are
`<key>=<text>`, split at the first `=`. A key matches `[A-Za-z0-9][A-Za-z0-9_-]*`; the text
is not blank and may contain `=`, `,` or `]` (the serialiser quotes such an entry). For
example:

```
options: [A=Keep the current parser, "B=Rewrite it, with tests"]
recommended: A
```

`lk check` reports, as errors: an entry that is not `<key>=<text>` with such a key, an entry
with blank text, a key used twice (keys are compared without case, so `a` and `A` collide),
fewer than two entries, and a `recommended` or `answer_option` that is not a key of
`options` (compared exactly) or that is set without `options`. Input given as `--option`
or in a plan document is trimmed around the `=`.

`lk ask` and `lk block` take `--option <key>=<text>` (repeatable) and `--default <key>`,
which sets `recommended`; `--default` without `--option` is a usage error. `lk block` replaces
the options of an earlier round of the task, and removes them and `answer_option` when given
none. `lk answer <id> <words>`: when the item has `options` and the words, trimmed, equal a
key without regard to case, the key is stored as `answer_option` and the option's text is
appended as the answer; otherwise the words are the answer, `answer_option` is removed, and
the output adds `(free text, not one of the options A, B)` when the item has options.
`answered_at` and the commit are as for any answer.

## 3. Eligibility and stacking

A task is eligible for lane kind L when all of these hold:

- `state` is `open`;
- every `depends_on` id is resolved;
- `waits_on` is empty;
- its plan is not `draft`, `paused`, `done` or `dropped` (`plan <key> is <state>`; a task without a
  plan, or whose plan is `proposed` or `active`, passes);
- every entry of its plan's `after` is over (`plan <key> is after <entry> <why>`; see
  "Sequencing" below);
- `lane` is `any` or L (no L given: any lane);
- its `paths` do not overlap the `paths` of any task in state `claimed` or `review`.

**Sequencing.** A plan's `after` is the owner's order between plans; `depends_on` stays the
technical dependency and is not changed by it. An entry is `<plan>`, `<plan>:<phase>` or an
item id. It is over when: an item is resolved (a task `landed`, a question `answered`); a
plan is `done`, or has at least one task and every task and question of it is landed,
answered or dropped; a phase likewise, counting only the items of that phase, or its plan is
`done`. An entry that is `dropped`, or a plan or phase with no task yet, holds the plan
until the owner removes the entry. A task that is already claimed is not touched.
`lk plan after <key> add|rm <ref>` edits the list in one commit, `plan(<key>): after <ref>`
or `plan(<key>): no longer after <ref>`; `add` refuses an unknown id, a phase the plan does
not have, the plan itself or one of its own items, a dropped entry, and an entry whose plan
already waits for this one. `lk plan after <key>` lists each entry with `over` or the
reason it holds. `lk plan show` names the entries under the plan's first line. `lk plan
apply` does not change `after`.

Two paths overlap when they are equal or one is a directory prefix of the other on a path
segment boundary: `src/a/` overlaps `src/a/b.ts`; `src/a` does not overlap `src/ab`. A path
without a trailing `/` is still treated as a possible directory prefix on a segment
boundary. A task with no `paths` overlaps nothing.

**Serial paths.** Project key `serialPaths` lists paths inside the project, for example a
migration directory whose snapshots link to the one before. Two tasks that each have a path
overlapping the same serial path are on that chain. A task is not eligible while another task
on its chain is `claimed` or `review` (`serial path <path> is held by <id>`), also when the
two tasks' own `paths` do not overlap. This rule has no exception: a stacked claim does not
skip a base on the chain.

Order: `priority` ascending, then the plan's `phases` order where both tasks share a plan,
then id number ascending.

**Stacked claims.** With `--stacked`, a task may be claimed when every unresolved dependency
is a task in `review`, and its paths may overlap tasks in `review`: that work exists and the
claim builds upon it. Its bases are the unresolved dependencies plus every `review` task whose
paths overlap. The claim records `stacked_on: [ids]` (shown by `lk show`). The paths rule
skips the bases, in eligibility and in `check`; an overlap with a `claimed` task still refuses.
Tasks in `open` never take part in the paths rule, stacked or not. Once claimed, the task
locks its paths like any claim. `lk next` and plain claims are unchanged. `lk start --stacked`
needs an id, refuses more than one base and cuts the lane from `origin/review/<base>`.

**The worker's stacked take.** The worker stacks by itself only for a lane that has nothing
eligible, and under a narrower rule (8.3). A task is taken stacked when all of these hold:

- every reason that holds it is `paths overlap <id>`. One other reason rules it out: a
  dependency that is not resolved (also one in `review`, which a stacked claim by hand
  accepts), `waits_on`, its plan, the lane kind, a serial path;
- every such `<id>` is a task in `review` that passed its review. A reason that names a
  `claimed` task rules the task out;
- the tasks it would stand on are at most `bundle.maxStack`: the tasks named by the reasons
  and, through their `stacked_on`, every task under them that has not landed. Each of those
  passed its review too. `maxStack` is 0 unless the project sets it, and with 0, or without
  a `bundle` block, the worker never stacks and does nothing of what this section and
  "A stacked task whose base is gone" (8.5) describe. A stacked claim by hand does not read
  the setting.

A task passed its review when its last `review` record under `## Runs` is the worker's,
carries `verdict=pass` and names the commit by its full name in `commits=`, and the task
has no red result (`result_red`). A verdict in a result document (13.1), a review that was
skipped (`verdict=skipped`, `none`) and a record written by `lk done` by hand do not count.
The review branch must be `origin/review/<id>` at exactly that commit: a branch that moved
after the review, or that is gone, is not stacked on until a new review record names its
tip. The claim records `stacked_on` with the tasks named by the reasons, in the order of the
store, as a stacked claim does.

A fix round on a base after a task was stacked on it changes nothing for that task, for a
stacked claim by hand and for the worker's alike: it stays as it is, with its `stacked_on`
and its own branch, which holds the base's commits as they were. The bundle merges the
base's new tip and then the task's branch (7.3). Commits added on top of the base merge with
the stacked branch as they are. A base whose branch was rewritten (rebased, amended) still
lands its old commits through the stacked branch where the two merge, and where they do not
the bundle sends back the task that does not merge. Nothing checks that the stacked branch
holds the base's branch as it is now.

**Taking.** `lk next --take --max-tier <t> [--as <actor>] [--lane dev|server] [--skip <ids>]
[--allow-held]` claims one task
for a script that feeds itself (the worker of 8.3 does not use it). It takes the first task, in the order above,
that is eligible (never stacked) for `--lane` (none given: any lane) and also:

- is no stronger than `--max-tier`, by the order of `agent.tiers` (1.3). A task without
  `tier` is of unknown strength and counts as the strongest tier, so only a session of the
  strongest tier takes it;
- has a model by the runner's rule (8.1): `agent.models` of its `tier`, or for a task without
  `tier` the legacy `run.models` match, `run.models.default` or `agent.models.default`.
- is not named in `--skip` (a comma-separated id list). A queue names the tasks it parked in
  the same run, so it does not take a failing task again at once.

A lane works one task at a time: while the actor holds a `claimed` task, `--take` refuses with
exit 2, `<actor> still holds <id>; finish, park or release it first, or pass --allow-held`.
A parked or released task is `open` and is not held. `--allow-held` turns the check off. The
check runs inside the write, with the selection.

It reads only the store of the project it runs in. Selection happens inside the claim's write
(4.2): when the push is rejected because another lane claimed first, the retry re-reads the
store and selects again, so two lanes taking at once never get the same task. The claim is the
one `lk claim` makes (`claimed`, `claimed_by`, `claimed_at`). `--as` defaults as for `lk claim`. On success it prints one
line `<id>:<plan>:<model>`, with `-` for a task without a plan; the model is last because a
model name may hold `:`. JSON: `{ id, plan, model, tier, stamp, claimed_by }`. When no task
fits it prints `nothing to take for tier <t>` (JSON `null`), changes nothing and exits 3.
`--take` without `--max-tier`, a `--max-tier` outside `agent.tiers`, `--take` with `-n` or
`--offline`, and `--as`, `--max-tier`, `--skip` or `--allow-held` without `--take` are usage
errors.

## 4. Sync and writes

### 4.1 Sync

Every command starts with sync, except `store init` and the commands that do not read a
store (`up`, `down`, `init`, `portfolio`, `lane add`, `lane create`, `run`). Read commands
accept `--offline`, which skips the sync but needs an existing checkout; write commands
refuse `--offline`.

A read command skips the whole sync when the previous one on this checkout finished less than
`LANEKIT_FRESH_SEC` seconds ago (default 30; 0 never skips). The time is the modification time
of `.git/lanekit-synced` in the checkout, touched after every sync that ends without error.
Write commands, `lk sync`, `lk portfolio`, `lk up` and the runner always sync in full.

A sync that takes longer than `LANEKIT_SLOW_SYNC_SEC` seconds (default 5) prints one line
to stderr, `lk: sync took 7.2 s; slowest step: git fetch 6.1 s`, naming the git subcommand
that took longest.

A network git command (`fetch`, `push`, `pull`, `ls-remote`, `clone`), in the sync and
everywhere else lk runs git, has a time limit of `LANEKIT_GIT_TIMEOUT_SEC` seconds (default
120; only 0 turns it off, and a positive value under a millisecond counts as one
millisecond). The limit is on the whole command, a transfer that is still running
included. A `clone` carries the whole history and gets ten times the limit (default 1200 s).
A first clone of the store that runs out of time fails with the `git clone` line and leaves
no store directory, so the next sync clones again with the clone's limit; only a clone that
fails otherwise (the remote has no store branch yet) starts an empty checkout to fetch into.
Git is stopped at the limit and the command fails with one line that names the remote,
`git fetch with origin (<url>) did not finish within 120 s (raise LANEKIT_GIT_TIMEOUT_SEC for
a large transfer)`; a sync that fails this way prints no slow-sync line. A user and password
in a remote URL (`https://user:token@server/demo.git`) are left out of the line. A push in the
sync that runs out of time fails the sync at once instead of being retried. A value of
`LANEKIT_GIT_TIMEOUT_SEC` that is not a number of seconds, 0 or more, is refused with
`LANEKIT_GIT_TIMEOUT_SEC must be a number of seconds, 0 or more, not "<value>"` (exit 1).

The worker loop of `lk run` (8.13) runs the network git commands of its own syncs, the clone
and fetch of the portfolio and the clone, fetch and push of each store, as child processes it
does not wait on: ticks that are running go on, a tick that ends is logged at once, and the
local heartbeat (8.10) keeps being written while a sync waits on its remote. A pass syncs the
portfolio, then every store side by side, then starts ticks. A store whose sync fails, out of
time or otherwise, is left out of that pass and its line goes to stderr as `lk run: <project>:
<line>`; the other projects go on. A remote that ran out of time is not waited on again: while
it is down, each pass tries it once more in the background and goes on without it, and the
pass after a try that ended lets it in again; meanwhile a command of a tick that would talk to
that remote synchronously fails at once with the same line and `; not tried again until the
worker reaches it in the background`. So a remote that never answers costs the loop one time
limit, not one per pass. The portfolio and each store are held down apart, a project named
`portfolio` included: a portfolio remote that is down leaves that project's store sync alone,
and the other way round. A pass does not sync the store of a project that has a tick running:
that tick's store writes commit, push and on a rejected push fetch in the same checkout
without waiting on the loop, and a fetch or push of the pass beside them could fail either
side on a locked ref (`cannot lock ref`) or turn a push that reached the remote into a failed
write (`git push failed, nothing was changed`). The pass works from the checkout as the tick
leaves it, and the first pass after the project's last tick ends syncs it again. The host
check of 8.10 does not follow this: whenever it has an item to raise or drop it syncs the store
first, with a tick running in it or not, in one blocking call, as a tick does, so nothing of the
loop runs beside it. A store whose
remote is down is still tried in the background while its ticks run, since their writes to it
fail at once without the network until a try gets an answer. Other `lk` processes on the
machine that write the same checkout (an agent's `lk note`, a second worker) are not
serialised with the worker. The loop does not cover the git commands of a tick: a tick's sync,
its host view sync, the push of a store write and its fetches and pushes to the project's
origin still block the process, and with it the loop and the local heartbeat (8.10), for up to
`LANEKIT_GIT_TIMEOUT_SEC` each, ten times that for a clone. That happens when a remote stops
answering during a tick before a background sync has found it down, always for the project's
origin (the loop does not sync it, so never finds it down), and for a first clone. The two
store writes at the end of a pass (8.10) block it the same way, for up to
`LANEKIT_GIT_TIMEOUT_SEC` per git command: the push of the heartbeats the pass keeps, and the
sync and the write of the host check. When no project is left in a pass because every store sync
failed, the worker writes the lines and waits `run.pollSec` for the next pass, ticks running or
not; `lk run --once` stops with `lk run needs a project with a "run" block and a land branch:
<project>: <line>` (exit 1), and `--until-empty` stops with the lines. A store write whose push
runs out of time resets the checkout to the fetched branch and adds `; the change may not have
been published, check and run again`: the push may have arrived, and the next sync fetches it back
if it did. A caller that runs the command without needing it to succeed treats a timeout as a
failed command.

Network git commands run ssh with `-o ServerAliveInterval=15 -o ServerAliveCountMax=4
-o ConnectTimeout=20` in `GIT_SSH_COMMAND`, so a connection that dies in sleep ends in about a
minute. An option that `~/.ssh/config` names anywhere is left out, and nothing is added when
`GIT_SSH_COMMAND` or `GIT_SSH` is set or git has `core.sshCommand`.

The settings of the store (1.3) are read after the sync. A command that does not sync reads
them from the checkout as it is, and clones the store first when a workspace file found it.

1. If the checkout is dirty, commit everything as `edit: manual changes`.
2. If the checkout has no commit yet but the store branch was fetched (a first clone that
   was interrupted), check that branch out. When that fails, refuse with one line that names
   the checkout and says to delete it and run again.
3. `git pull --rebase`. On a conflict, abort the rebase and fail, naming the files.
4. Push if ahead.

### 4.2 Writes

Before any write, `minVersion` of the project file (1.3) is compared with the running version: an older lk
exits 2 with `lk <version> is older than minVersion <x>` and changes nothing.

Every write is one commit, pushed at once. Commit messages are `<verb>(<id>): <title or
note>`, for example `claim(DEMO-0007): laptop:a`. If the push is rejected, lanekit resets
hard to the remote branch, re-reads, re-validates the operation against the new state and
retries, at most 3 times. A failed push leaves no local-only write behind. An operation that
is no longer valid after the re-read fails with a clear message and exit code 2; for `claim`
the message is `lost race: <id> is claimed by <actor>`.

Id allocation (`new`, `id`) bumps `counters.json` in the same commit as the files it
creates, so the same retry rule makes ids unique across machines.

### 4.3 Exit codes and output

`lk --version` (or `-v`, as the only argument) prints the version of the running lk and
exits 0, outside a project too. All commands accept `--json` for machine output and `--project <dir>` (`lk init` and `lk run` read `--project` as a project name). Exit codes: 0 ok, 1
usage or validation error, 2 operation refused (lost race, not eligible, wrong state), 3
nothing to take (`lk next --take`, 3).

Every command module exports `meta.usage` and `meta.summary`. `lk help`, `lk --help` and
`lk <command> --help` are generated from them.

### 4.4 Locks

A lock file contains a pid and, on a second line, a JSON object with the holder's `boot` and
`start` beside whatever the user of the lock records. On Linux `boot` is
`/proc/sys/kernel/random/boot_id` and `start` field 22 of `/proc/<pid>/stat`, compared exactly.
On macOS a lock records no `boot`: the boot time moves when the wall clock is stepped, as
after a wake, and would make a live holder look like one from an earlier boot. There `start`
alone decides; it is seconds since the epoch, for another process from `ps -o lstart=`, which a
clock step does not move, and matches within 2 seconds. `ps` runs with `TZ=UTC` and its time is
read as UTC, never as local time, which names two instants an hour apart in the hour repeated
when daylight saving time ends. A `boot` recorded by an older lk is
ignored on macOS. A process takes its own start
when lk loads, from its uptime, and not when it takes its first lock: the uptime runs on the
monotonic clock, which drifts seconds from the wall clock over days. Taking a lock spawns no
process; judging a live holder on macOS runs one `ps`. A lock is stale and is replaced
when it names no pid, its pid is not alive, its pid is a thread and not a process (Linux
accepts a thread id in `kill(pid, 0)`), its `boot` differs from the current boot id, or the
current start time of its pid differs from `start`. A lock without `boot` or `start` (an older
lk) is judged on the others. Taking over a stale lock writes one line to standard error, `lk:
took over the stale lock <name> of pid <pid>, <actor>, <command>, since <time>: <reason>`
(the parts the lock does not record left out). A lock is always released on exit, including on
failure.

## 5. Commands

| Command | Does |
| --- | --- |
| `lk store init` | Creates the layout and `counters.json` in an empty remote; refuses if `items/` exists |
| `lk sync` | Runs sync, then writes the workspace guide when it changed (1.3) |
| `lk config get [--machine <name>] [<key>]`, `lk config set [--machine <name>] <key> <value>`, `lk config set [--machine <name>] <key> --unset`, `lk config migrate [--workspace <dir>]`, `lk workspace sync [--force]` | See 1.3 |
| `lk status [--brief [--lane]]` | The dashboard of bare `lk`, and each bundle that runs in a lane of this machine, under "Now" and in the lane's row (text only); `--brief` a few lines for an agent. See 9.4 |
| `lk plans [--plan <key>]` | Per plan: state, bar and percent; per phase the counts by state, bar and percent, and each non-resolved item (`id state title`, plus `waits_on` and unresolved dependencies). Items with no plan last, and only the unresolved ones. JSON gains `progress` |
| `lk next [--lane dev\|server] [-n N]` | The first N eligible tasks (default 5) with stamp, tier (when set) and paths. JSON gains `role`, `tier`, `effort`. Below the list, after an empty line, `held: <n>` (`held: <n>, the first 5` over five) and the first five held tasks in the order of 3, one per line: `<id>  p<priority>  <reasons>  <title>`, the reasons of 3 joined with `; `. A held task is an open task that is not eligible for the lane kind; a task of the other lane kind and a task held by its plan are left out. No held task: nothing is added. The JSON is the list of eligible tasks, without the held ones |
| `lk next --take --max-tier <t> [--as <actor>] [--lane dev\|server] [--skip <ids>] [--allow-held]` | Claims the first task a session of tier `t` may take and prints `<id>:<plan>:<model>`; exit 3 when none fits, exit 2 while the actor holds a claimed task (unless `--allow-held`). See 3 |
| `lk inbox [--who <name>] [--format md] [--ids]` | Open questions and `needs-input` tasks, filtered by `waits_on` when `--who` is given, each with the count of items that transitively depend on it, most-blocking first. A row with options ends with them inline: `A) <text>  B) <text>  recommended: A`. JSON rows gain `options` (`[{ key, text }]`) and `recommended`. `--format md` prints the digest of 5.1 |
| `lk graph [--plan <key>]` | Mermaid `flowchart LR` of items and dependency edges, one class per state, to stdout |
| `lk show <id>` | Prints the file; an item with options is followed by a blank line, `Options:`, one line per option `  <key>) <text>` (`  (recommended)` after the recommended one) and `answered: <key>` when one was selected. JSON: `{ id, frontmatter, body, result, usage, options, recommended, answerOption }` |
| `lk new <task\|question\|plan> --title ...` | Creates the item, prints its id. Flags: `--id <slug>` (plans), `--plan`, `--phase`, `--phases`, `--depends a,b`, `--waits-on`, `--lane`, `--stamp`, `--paths a,b`, `--needs a,b`, `--closes a,b`, `--exit`, `--priority`, `--estimate`, `--summary`, `--internal`, `--body` |
| `lk new --batch <file.json>` | Creates many items in one commit. Entries are objects with the same keys plus an optional `ref` and an optional `state` (for imports); `depends_on` and `plan` may name another entry's `ref`, replaced by its allocated id. Prints a ref to id map. Gap ids come from file names |
| `lk id <PREFIX> [-n N]` | Allocates N ids (default 1) for a prefix and prints them |
| `lk claim <id> [--as <actor>] [--stacked] [--tier <t>]` | Requires eligibility; sets `claimed`, `claimed_by`, `claimed_at`. With `--tier` (the tier of the claiming session) a task whose `tier` is stronger is refused with exit 2: `DEMO-0001 needs tier deep; this session is tier standard`. A tier outside `agent.tiers` is refused too. Without `--tier` there is no check |
| `lk release <id>` | `claimed` to `open`, clears the claim |
| `lk note <id> <text>` | Appends `- <YYYY-MM-DD> <actor>: <text>` to the `## Log` section of any item (task, question or plan), creating the section before `## Runs` when it is missing; one commit `note(<id>): <text>`. The text may be given as several words; an empty text or an unknown id is a usage error. `lk show` prints `Last log: <line>` after the file (JSON `lastLog`), and the dashboard shows the last log line of each task in Now under its row. `lk check` warns about every item whose `summary` is longer than 300 characters (`<id> has a summary of <n> characters (over 300)`): the summary is one short sentence, progress goes to `lk note` |
| `lk plan pause\|resume\|drop\|reopen\|done\|rework <key> [--note <text>]` | Moves a plan to the next state and commits `plan(<key>): <paused\|resumed\|dropped\|reopened\|done\|sent back to draft>[: <note>]`; with `--note` a dated line `<actor>: <verb>: <note>` is appended to the plan's `## Log`. Allowed moves: `pause` from `proposed` or `active` to `paused`; `resume` from `paused` to `active`; `drop` from `draft`, `proposed`, `active` or `paused` to `dropped`; `reopen` from `done` or `dropped` to `active`; `done` from `proposed`, `active` or `paused` to `done`; `rework` from `proposed`, `active` or `paused` to `draft`. Any other move is a usage error naming the state. A task of a plan that is `draft`, `paused`, `done` or `dropped` is not eligible (section 3), so `lk next`, `lk claim`, `lk start` and the runner skip it; a task already claimed is not touched. `lk plan apply` keeps the plan's `## Log` when the document has none. JSON `{ id, state }` |
| `lk plan after <key> [add\|rm <ref>]` | Lists, adds to or removes from the plan's `after` (section 3). JSON `{ id, after }` |
| `lk plan new --draft <title> [--body <text> \| --edit]` | Creates a plan in state `draft` (id from the title, as `lk new plan`) to be worked out from free text: the body is `--body`, or what `$VISUAL`, `$EDITOR` or `vi` leaves in a temporary file with `--edit`; `--body` and `--edit` exclude each other. Prints the id; commit `plan(<id>): new draft`. The dashboard lists a draft under Plans as `draft <key> <title> needs planning` (the status page as `Draft <key>`); it is not counted as a plan with nothing planned. A paused plan keeps its row with `paused` |
| `lk park <id> --note <text> [--patch <file>]` | The same change as `lk release`, in the same write, plus a `## Parked` section appended to the body: the note, `Patch: <absolute path>` when `--patch` is given, and `Parked by <claimed_by> at <ISO time>.` The patch must be an existing file; the store records only its path. The commit is `park(<id>): <title>`. A queue parks a task that stopped or failed (`docs/worker.md`). JSON: `{ id, note, patch, claimed_by }` |
| `lk done <id> [--landed] [--commits <range>] [--result <text>] [--result-file <path>] [--note <text>] [--nothing-to-merge] [--force]` | `claimed` to `review`, or `claimed`/`review` to `landed` with `--landed`; appends a run record. With `--landed` and `gaps` configured it prints `reminder: <id> closes <gap>, which is still open: run lk gap close <gap> and commit it` for each gap the task `closes` that is still open; the JSON holds them as `openGaps`. Inside a lane (or outside every lane for a task a lane of this machine holds, 6.5), with no `--landed` and no `--commits`, `done` checks for work to merge: when the lane has no commit past `origin/<landBranch>` and `origin/review/<id>` does not exist, a task that declares no `paths` goes to `landed` (run record `landed result=no commits past origin/<landBranch> and no review branch — nothing to merge`); a task that declares `paths` is refused with exit 2 and a hint unless `--nothing-to-merge` is given |
| `lk block <id> --question <text> [--who <name>] [--option <key>=<text>]... [--default <key>]` | `claimed` to `needs-input`, sets `waits_on` (default `user`), appends the question to the body, sets `options` and `recommended` (2.6) |
| `lk ask --title ... --who <name> [--blocks a,b] [--body ...] [--option <key>=<text>]... [--default <key>]` | Creates a question with `waits_on`, `options` and `recommended`, and adds it to `depends_on` of each `--blocks` item, in one commit |
| `lk answer <id> <key or text> [--note <text>]` | Question to `answered` with the answer appended and `waits_on` cleared; or a `needs-input` task to `open` with the answer appended and `waits_on` cleared. A bare option key selects that option (2.6). `--note` adds `Note: <text>` under the answer in the same `## Answer` section. JSON: `{ id, state, option, answer }` |
| `lk ui [--tab overview\|plans\|inbox\|lanes\|hosts] [--who <name>]` | The console; see 9.8. Without a terminal on stdin and stdout, or with `--json`, it prints one tab and exits 0: the inbox (JSON: the entries) unless `--tab` names another |
| `lk set <id> <key>=<value>...` | Edits frontmatter keys, validated like `check`. An empty value removes the key. List keys take `a,b` or `[a, b]`. `id` and `kind` cannot be changed |
| `lk check` | See 2.5 |
| `lk plan check\|apply\|show\|export` | See 11 |
| `lk gap new\|list\|show\|close\|verify\|check` | See 12 |
| `lk` | The dashboard (see 9.4) |
| `lk report ...` | See 9.5 |
| `lk status-page [--out <path>]` | See 9.7 |
| `lk portfolio [--group <g>]` | See 10.2 |
| `lk machine sync [--portfolio <remote>] [--branch <branch>] [--root <dir>] [--name <machine>]` | See 10.6 |
| `lk host list\|pause\|resume\|assign\|unassign\|lanes ...`, `lk project priority <project> <n\|none> [--host <host>]` | See 10.8 |
| `lk init ...` | See 10.3 |
| `lk demo [<dir>] [--remove]` | See 10.5 |
| `lk lane add\|create\|list\|free\|remove` | See 6.1 |
| `lk up [<id>]`, `lk down [<id>]` | See 6.3; with an id, in the lane that holds that task's claim (6.5) |
| `lk start [<id>] [--stacked]` | See 6.4; at the workspace root it picks the first free lane |
| `lk land [<id>] [--no-item] [--to <branch>] [--force]` | See 7; with an id, in the lane that holds that task's claim (6.5) |
| `lk reconcile [--into <branch>]... [--apply] [--accept <ids>]` | See 7.2 |
| `lk bundle [--plan <key>] [--dry-run]` | See 7.3 |
| `lk migrations list [--all]` | See 7.4 |
| `lk run`, `lk pause`, `lk resume`, `lk accept <id> [--force]`, `lk reject` | See 8 |
| `lk agent-guide`, `lk brief`, `lk results`, `lk exclusive`, `lk precheck` | See 13 |
| `lk help`, `lk <command> --help` | Print usage |

### 5.1 The inbox digest

`lk inbox [--who <name>] --format md [--ids]` prints Markdown a person can paste into a
message. It covers the same items as `lk inbox`. First `N open question(s), most blocking
first.`, then per item a numbered entry: the question (the title of a question; the text of
the last `## Question` section of a `needs-input` task, else its title), then a list: `Blocks
N: <title>; <title>; <title>; and M more` (the items that transitively depend on it, a
`needs-input` task itself first, at most three titles, breadth first and by id within one
level; `Blocks nothing yet` when there are none), one line `<key>) <text>` per option and
`Recommended: <key>`. Entries are ordered by the number of blocked items, most first, then
by id. The last line says how to answer: `Reply with the question number and an option, for
example "1 A", or answer in your own words.` when any entry has options, else `Reply with
the question number and your answer.` An empty digest is `No open questions.` The digest
holds no ids, unless `--ids` adds `(<id>)` after the question and each blocked title, and
never an actor or machine name. `--ids` without `--format md`, and a `--format` other than
`md`, are usage errors. JSON: a list of `{ id, question, blocked: [{ id, title }], options,
recommended }`.

## 6. Lanes and services

### 6.1 Lane commands

**Lanes are folders.** In a workspace whose file is a workspace `lanekit.json` (1.3), the
lanes of the project on this host are the git checkouts `<workspace>/lanes/<name>` whose
name matches `^[a-z0-9]+$`, and the entries of its `lanes` that give a `path`, in the order
of their names. Each is a dev lane unless its entry says `kind`, `own` or `worker`; an entry
with `"ignored": true` is no lane. Nothing else lists them: cloning a folder under `lanes/`
adds a lane. The machine file's `lanes` (10.1) is still read: an entry of this project wins
over a folder of the same name and comes first. `lk check` warns while it lists lanes of
such a workspace (`<machine file> lists lanes a, b of this project: lk workspace sync moves
them to <workspace>/lanekit.json`), and `lk workspace sync` moves them: each becomes an entry
of `lanes` holding only what differs from a dev lane at `lanes/<name>` (none for such a
lane), and the machine file keeps the lanes of other projects. In a workspace found through
the old workspace file or a settings file, and outside a workspace, the machine file alone
lists the lanes, as before. The lanes of the other projects the machine file registers are
read the same way, from their workspaces.

| Command | Does |
| --- | --- |
| `lk lane add <name> [--path <dir>] [--kind dev\|server] [--own [--worker]]` | Registers an existing checkout (default: the project directory) as a lane. Refuses a duplicate name or path. `--own` marks the lane as the project's own checkout (6.4) and is a usage error for any other directory; the entry then holds `"own": true`. `--worker` (only with `--own`) adds `"worker": true`, which lets `lk run` work in the lane (8.3). In a workspace with a `lanekit.json` the entry goes into its `lanes`, and only when the lane differs from a dev lane at `lanes/<name>` (a path relative to the workspace when it is inside it); elsewhere into the machine file |
| `lk lane create <name> [--kind ...] [--path <dir>]` | Clones the project's `origin` URL to the path of `lane.pathTemplate` (or `--path`; `<workspace>/lanes/<name>` when a workspace file found the project and the setting is absent), copies each `lane.copy` file from the main checkout if it exists there, runs `lane.setup` in the clone, registers the lane. Without a main checkout (1.3) the `origin` URL and the `lane.copy` files come from the current lane, else from the first lane of the project that exists; with none either, it is a usage error that names `lk lane add`. A failed setup leaves the clone unregistered and says so; in a workspace with a `lanekit.json` its entry is then `"ignored": true`. A lane is registered as `lk lane add` does. Refuses a path inside or around the directory of any registered lane, and clones nothing then |
| `lk lane list` | Lanes of this project: name, kind, path, branch, claimed item. JSON rows `{ name, kind, path, registered, branch, item }`, `registered` being `workspace` or `machine` (where the lane is listed) |
| `lk lane free` | Prints the path of the first free lane (6.4). Exit 2 `no free lane: <lane>: <why>; ...` when there is none, exit 1 when no dev lane is registered. JSON `{ name, kind, path }` |
| `lk lane remove <name>` | Unregisters, from any lane of the project or the project directory, the lane removed included: from the machine file, and from the workspace `lanekit.json`, where a checkout `lanes/<name>` that stays gets `"ignored": true`. Refuses while the lane has a claimed task. Deletes the lane's activity record (8.10); never deletes the directory |

`lane.pathTemplate` placeholders: `{parent}` (the directory that holds the project
directory), `{dir}` (the project directory's base name), `{project}` (the `project` key)
and `{lane}` (the lane name, required). Any other `{...}` is an error when the project file
is read. A leading `~/` is the home directory; a relative result is taken from the project
directory. The project directory is the `path` of the host's workspace entry (10.1) for
the project when there is one, else the directory of the `lanekit.json` that was found, so
`lk lane create` run inside a lane places the clone beside the project only with that
entry. The default `{parent}/{dir}-lane-{lane}` is `<project dir>-lane-<name>`; a project
laid out as `<parent>/<project>/lane-<x>` says `{parent}/{dir}/lane-{lane}`, which works as
long as the project directory itself is not a registered lane.

### 6.2 Current lane and actor

The current lane is the registered lane of this project whose path equals or contains the
working directory (realpath on both sides). A sibling directory whose name merely shares a
prefix is not inside the lane. The actor of a lane is `<machine>:<lane>`, and it replaces
the default `--as` whenever a command runs inside a lane.

### 6.3 Services

`lk up` runs `services.up` and records `activeProject`. `lk down` runs `services.down` and
clears it. `up` while another project is active runs that project's `down` first (its path
comes from the host's workspaces, 10.1), unless a task in that project's store is claimed
by an actor of this machine; then it refuses with exit 2 naming the task. `up` when already
active for this project still runs the commands, so they must be idempotent.

### 6.4 `lk start`

Inside a lane, or at the workspace root (below). It refuses (exit 2) when:

- the lane already has a claimed task;
- the number of tasks claimed by `<machine>:*` in this store is already `maxActiveLanes`;
- the working tree is dirty;
- the local branch `lane/<name>` has commits not in `origin/<landBranch>`.

Otherwise: fetch; pick `<id>` or the first task eligible for the lane's kind (none: exit 2
`no eligible tasks`, nothing changed); run `lk up` if `services.up` is configured; `git
checkout -B lane/<name> origin/<landBranch>`; and only then claim the task. It prints the
item file. The claim comes last so that a failing `up` or checkout never leaves a task
claimed.

A lane is free when it is a dev lane of this project that is a checkout, holds no claim of
its actor, has a clean working tree and has no commit, on `HEAD` or on `lane/<name>`, that no
remote-tracking branch holds. Outside every lane (the workspace root, or any other
directory), `lk start [<id>] [--stacked] [--tier <t>]` runs the steps above in the first free
lane in the order of the machine file, and prints the lane's path alone on stdout (JSON
`{ id, lane, path, branch }`); `claimed <id> in lane <name>` goes to stderr. With no dev lane
registered it is a usage error (exit 1); with none free it exits 2 and names each lane and
why it is not free. `lk lane free` prints the same lane and claims nothing. `lk land`, `lk
accept` and `lk precheck` outside a lane with no task id stay usage errors, and the message
names the free lane, or says that none is free. Read commands work from the workspace root
as anywhere. A command that names a task finds its lane from the claim (6.5).

A lane may be the project's own checkout: its path is the project directory (`code/` of a
workspace, or the repository that holds `lanekit.json`), registered with `lk lane add <name>
--own` (an entry with `"own": true`; without `--own` that directory is an ordinary lane, as
before). Such a lane works on `landBranch` itself and has no `lane/<name>` branch.
`lk start` refuses (exit 2) unless the checkout is on `landBranch` and `landBranch` holds no
commit that `origin/<landBranch>` lacks; it refuses `--stacked`; it refuses while the working
tree holds a change, tracked or untracked, outside the `paths` of the task (a task without
`paths` allows none), and changes inside them stay in the tree; it moves `landBranch` to
`origin/<landBranch>` with `git merge --ff-only` instead of `git checkout -B`. `lk land` does
the same checks for the branch and the paths, then rebases onto `origin/<landBranch>` and
pushes as for any lane, so a repository that keeps a linear history and signs its commits
(`commit.gpgsign`) gets rebased commits signed again by git; lanekit sets no signing option.
`lk accept` refuses in such a lane, and `lk brief` names `landBranch` as its branch. `lk run` works in it only when the entry holds `"worker": true` (8.3).

### 6.5 A command that names a task

`lk land <id>`, `lk precheck <id>`, `lk up <id>`, `lk down <id>`, `lk done <id>`,
`lk brief <id>` and `lk note <id>` look up the task. When it is `claimed` and its
`claimed_by` is the actor of a lane of this project on this machine (6.2):

- outside every lane (the workspace root, or any other directory) the command runs as if
  started in that lane: its directory, its actor and its checkout (1.3). So an agent at the
  workspace root claims with `lk start`, works in the printed path and lands with
  `lk land <id>` without changing folder; the note line and the run record name the lane's
  actor, `done` checks that lane for work to merge (5) and `brief` names its branch;
- inside that lane, it works as without the id;
- inside another lane it is refused with exit 2:
  `<id> is claimed in lane <name>, not in lane <current>: run this in <path> or at the
  workspace root`. Nothing is run or written.

A task no lane of this machine holds (open, in review, claimed by another machine or by an
actor that is not a lane) leaves `done`, `brief` and `note` where they are, as before. The
commands that need a lane (`land`, `precheck`, `up`, `down`) refuse it with exit 2:
`<id> is <state>` (`<id> is claimed by <actor>` for a claim), then at the root `, not by a
lane of this machine: lk <command> runs in the lane that holds the claim` and inside a lane
`, not in lane <current>`.
`lk land <id>` with `--no-item` is a usage error. Without an id, `up` and `down` run where
they did (6.3) and `land` and `precheck` need a lane (6.4).

`lk accept <id>` takes a task in `review`, which holds no claim: inside a lane it runs there,
and outside every lane in the first free lane (6.4) that is not the project's own
checkout; with none free it exits 2 and names each lane and why.

## 7. Landing

`lk land` runs inside a lane, or with the id of a claimed task in that task's lane (6.5). The target branch T is `--to` or `landBranch`.

1. The lane must have exactly one claimed task, unless `--no-item`. A dirty working tree is
   refused.
2. Take the landing lock of the project, `$LANEKIT_HOME/locks/land-<project>.lock`. Held by
   a live pid: exit 2 `another landing is running (pid N)`. The lock is per project: `lk
   land`, `lk accept` and `lk bundle` of one project exclude each other, and none of them is
   refused because another project lands; the heavy locks (13.5) bound what the gates of
   all projects run at once. In the file name the project name is percent-encoded as
   `encodeURIComponent` does, so a name with a slash or a space is still one file name. The
   machine-wide `locks/land.lock` of an older lk is ignored: a landing that an older lk
   still runs does not refuse this one.
3. Fetch. If `origin/T` exists, rebase onto it; on a conflict abort the rebase and exit 2
   naming the files. If HEAD equals `origin/T`: exit 2 `nothing to land`.
4. Run each `gate` command in order. The first non-zero exit gives exit 2 naming the
   command; nothing is pushed.
5. `git push origin HEAD:refs/heads/T`, never forced. Rejected because T moved: back to
   step 3, at most 3 rounds in all (the gate runs again each round). Any other push
   failure: exit 1 with git's message.
6. With an item: mark it landed exactly as `lk done <id> --landed --commits
   <old origin/T>..<HEAD>` does (a new branch: just `<HEAD>`).
7. If no task in this store is claimed by `<machine>:*` any more, run `lk down`.

It prints the landed range and the target branch, then the same gap reminders as
`lk done --landed` (step 6 reads the gap files of the lane's working tree, after the
rebase; a gap closed by the landed commits gets no reminder).

`lk accept <id>` lands runner work the same way (see 8.6). Both refuse an item with `result_red` before pushing, unless `--force` (13.1); `lk accept` also refuses a task stacked on one that has not landed (8.6).

### 7.1 Merge evidence

`src/merged.mjs` decides from git whether the work of a task in `review` is in a target
branch. It reads the local refs and objects of a checkout and never fetches or writes; the
caller fetches first. Tasks in any other state are not judged.

A target is `origin/<branch>` for a branch that exists in the checkout; a branch that does
not is reported as missing and nothing is guessed in its place. The review branch of a
task is `origin/review/<id>` (the prefix `review/` is a parameter). The recorded tips of a
task are the commits named by `commits=` in its `review` run records (2.4), the end of a
range `a..b`; only a hexadecimal commit name counts, and one the checkout does not have
is no evidence.

| Verdict | Rule (evidence) | First that holds |
| --- | --- | --- |
| `merged` | `branch`: the review branch exists and is an ancestor of the target | 1 |
| `merged` | `recorded`: no review branch, and the tip of the last `review` run record is an ancestor of the target | 2 |
| `partly merged` | `recorded`: the review branch exists and is not an ancestor, but the tip of the last `review` run record is | 2 |
| `partly merged` | `older`: the tip of an earlier `review` run record is an ancestor of the target, the last one (or the branch) is not | 3 |
| `candidate` | `renamed`: a branch `origin/review/<id>-*` is an ancestor of the target | 4 |
| `candidate` | `subject`: a commit of the target has a subject that ends `(<id>)` or names `review/<id>` (`Merge branch 'review/<id>'`, `take review/<id>`) | 5 |
| `no evidence` | none of the above | 6 |

A name alone, in a subject or of a branch, never gives `merged`: someone has to accept a
candidate. History that a branch merely shares with the target is no evidence.

With several targets a task takes its strongest verdict (the order of the table), and on
a tie the first target. Each verdict carries: the target branch; the rule; the evidence
tip (full commit name); the review branch tip; for work that is not merged, the count of
commits of the review branch (or, without one, of the last recorded tip) that the target
lacks; for a candidate, its commits (newest first) and renamed branches; and, for `merged`
and `candidate`, where it landed: the first commit on the target's first-parent line that
contains the evidence tip (the tip itself when it sits on that line, otherwise the merge
that brought it in) and that commit's committer time.

### 7.2 `lk reconcile`

`lk reconcile [--into <branch>]... [--apply] [--accept <ids>]` marks as landed the tasks in
`review` whose work was merged outside lanekit. It never touches a task in another state.

- **Checkout.** It reads the lane it runs in, else the project root when that is a
  repository, else the first registered lane of the project that is one; without any it is
  a usage error. It runs `git fetch --prune origin` there, unless `--offline`.
- **Targets.** Every branch among `landBranch`, `integrationBranch` and each `--into` that
  exists on origin. A missing one is a warning line; when none exists it exits 1 naming the
  keys and branches. Nothing is guessed.
- **Dry run** (no `--apply`). Prints `targets: ...`, then the verdicts of 7.1 grouped
  strongest first: each `merged` task with the rule, the evidence commit, the target and the
  merge time; each `partly merged` task with the count of commits outside the target; each
  `candidate` with its commits or renamed branches; the ids without evidence on one line. A
  task whose result is red is marked `(red result)`. The last line is
  `dry run: lk reconcile --apply lands <n>`, or `nothing to reconcile`. It writes nothing.
- **`--apply`.** One store commit `reconcile: <n> landed (<branch>[, <branch>])` sets, per
  task with the verdict `merged`, `state: landed`, `landed_at` to the committer time of the
  landing commit of 7.1 (the time of the run when there is none) and appends the run record
  `- <now> reconcile landed commits=<landing commit> — merged into <branch>; evidence <rule> <tip>`.
  `claimed_by`, `review_at` and `stacked_on` are kept. The verdicts are computed again on
  each attempt of the write (4.2). With nothing to land there is no commit and the output
  is `nothing to reconcile`, so a second run changes nothing. A red result does not stop the
  landing: the merge is a fact. No branch is deleted unless `branches.deleteMerged` is on (1.3):
  then, after the write, each remote branch `review/<id>` of a task in `landed` whose tip
  `origin/<branches.base>` holds is deleted, after a tag `archive/<id>` is pushed at its tip
  when `branches.archiveTags` is on (a branch whose tag cannot be pushed stays), and the
  output lists `deleted merged branches: review/<id> ...`; JSON `deleted` lists the ids. A
  failed push is a warning. `--offline` with `--apply` is a usage error.
- **`--accept <ids>`** (comma-separated) lands the named `candidate` tasks as well, with
  `accepted as merged into <branch>` in the run record. An id that is already landed, or
  whose verdict is `merged`, is accepted silently. An unknown id is a usage error; an id in
  another state, or with the verdict `partly merged` or `no evidence`, is refused (exit 2)
  and nothing is written. A `partly merged` task is never landed by reconcile.
- **After the landing** it prints `still in review: ...` with the counts left, a warning for
  each landed task with an entry of `stacked_on` that stays in `review`, and the gap
  reminders of `lk done --landed` (12).
- **`--json`**: `{ targets, missing, applied, landed, verdicts, warnings }`; each verdict is
  the object of 7.1 plus `red` and `lands`.

The run-record actor `reconcile` is not a lane (9.6).

### 7.3 `lk bundle`

`lk bundle [--plan <key>] [--dry-run]` takes every ready task in `review` into the work
branch (`landBranch`) as one gated bundle. It runs inside a dev lane that is not the
project's own checkout, with a clean tree, no claimed task and nothing on `lane/<name>`
that the work branch lacks, and only on a machine that runs the full check set (1.4): a
task built under a lighter set gets its full gate here. It holds the landing lock of the
project (7 step 2) from before its first merge until it ends.

**Ready.** A task is ready when it is in `review`, `origin/review/<id>` exists, it has no
`result_red`, its `precheck` names the tip of that branch (when the project has `precheck`
commands), the tip is not in the work branch already (that is for `lk reconcile`), and each
task it needs is landed or ready too. A task needs its `depends_on` and its `stacked_on`.
`--plan` takes the tasks of one plan only.

**Order.** By plan, then by the order of the plan's phases, then by id, with every task
after the tasks it needs.

**Steps.**

1. Fetch. Check out the tip of the work branch, detached.
2. When the base branch (`integrationBranch`) is another branch, merge it in. A conflict
   stops the bundle (exit 2): nothing is pushed and no task is touched.
3. Send back each ready task whose branch changes a serial path (3) that the work branch
   also changed since the two parted, whatever `paths` the task declares.
4. Merge each task with `--no-ff` (`merge <id>: <title>`). A task whose merge conflicts is
   sent back. A task that needs a task which left the bundle stays in `review`.
5. Run the `gate`. On green the merged tasks are taken. A red command counts only when it
   is the tasks' (**A red gate**, below). On red the tasks are split at the
   middle of their order: the first part is merged and gated alone, then the second on top
   of what the first part kept. A task that is red alone is sent back. A combination that
   was already gated red is not gated again. After `bundle.maxGates` gate runs (default 4)
   the tasks not yet decided stay in `review`. Before the first task is sent back for a red
   gate with nothing taken yet, the gate runs once without any task; when that is red for
   more than test files that are red on the base (**A red gate**) the bundle stops (exit 2)
   and sends nothing back. It does not run when the base was seen without the failure.
6. Merge the result into the tip of step 1 with `--no-ff` as `bundle: <ids>`. This is the
   gated commit: write it to `refs/wip/<machine>/<lane>/bundle-<short sha>` on origin, fetch
   the work branch, and push the commit to it when the branch has nothing new (**A work
   branch that moved**, below). Each bundle is one commit on the first-parent line of the
   work branch, so it can be reverted alone. When the push fails, no task lands, and the
   message says where the gated commit is. A push that reports a failure has still arrived
   when the fetch after it shows the bundle commit in the work branch, at its tip or under
   commits pushed since, and then the bundle goes on.
7. Mark each taken task `landed`, with `commits=<the tip the bundle commit is built
   on>..<bundle commit>` and `bundle <commit> of <n> task(s)` in the run record, and delete
   its review branch. Then delete the ref under `refs/wip`; a deletion that fails is a
   warning.
8. Run the commands of `bundle.after` of this machine's profile (1.4) in the project's
   main checkout (1.3). A failing command is a warning and stops the rest of the list.
   Without a main checkout none runs, and a warning says so.

A task is **sent back** as `lk reject` does it (8.6): to `open`, with the reason under
`## Rejected`, its branch moved to `refs/wip/rejected/<id>`. The lane ends on
`lane/<name>` at the tip of the work branch. A second run with nothing new does nothing.

**A red gate.** Before a bundle splits, sends a task back or stops for a red gate command,
it finds out whether the failure is the tasks'. This needs an output that names the test
files that failed, and a command that can run one of them:

- The names come from `node --test`, its spec or its TAP reporter, and from the files listed
  under a line such as `Failed tests` or `Failed integration tests (2):`, up to the first
  blank line after the list starts. A `:line` or `:line:column` after a file is dropped. A
  line of the list that names no file of the checkout (a path relative to another directory,
  a message) makes the whole failure the tasks', and the log names the line. A listed file
  counts as one that failed as a whole when no named test is in it. A test marked todo or
  skip is not a failed one. For a command that runs one file through `LANEKIT_TEST_FILES`
  only the listed files count: it can be red for more than the tests `node --test` names.
  Without a list its failure is the tasks'.
- A plain `node --test` command (no shell operator, quote or variable, no `--test-shard` and
  no `--test-coverage-*`; a file after a flag only when that is `--test` or a
  `--flag=value`) runs one file in place of its files. Any other command gets it through
  `LANEKIT_TEST_FILES`, the path of a file with one test file per line, when the command, or
  a file of the checkout that it names, contains `LANEKIT_TEST_FILES`. Such a script runs
  only the files listed there, and prints the list of failed files only when nothing but
  these files failed. lk removes the variable from its own environment when a bundle starts,
  so a script sees it in these runs alone.

When no test file is named, one cannot be run by itself, or the command ended with an exit
code of 126 or more, so that it did not run to its end and its output may lack a failure,
the failure is the tasks'. Otherwise the bundle holds every heavy slot, as the runner does
for its lone rerun (8.4), and runs each failed file again:

1. **Alone**, on the same commit. Green: not the tasks', when that run passed each test that
   failed in the file, by name (`✔` or `ok` in its output), or the file failed as a whole or
   is in the list of a script that reads `LANEKIT_TEST_FILES`. `node --test` places a test
   where `test()` was called, which can be a helper file that runs no test by itself; green
   without those names, the failure is the tasks'. A file whose run alone ends with an
   exit code of 126 or more is the tasks', red on the base or not.
2. **On the base**, for the files that are red alone: the commit under the tasks, that is
   the work branch with the base branch merged in, or the new tip after a move. The gate
   commands before the red one run there first. It is the same lane, so what the gate
   leaves there (a database, a service) is the same. Red there too, with no failing test
   that the base lacks (8.4): not the tasks'. The bundle remembers what a file did on the
   base. A file that the base does not have, or that is green there, is the tasks'. So is
   one the base cannot tell about: an earlier command is red there, the run ended with an
   exit code of 126 or more, or the lane could not be checked out there. An earlier command
   that this gate run passed as red on the base is expected to be red there.

When nothing is left that is the tasks', the command counts as green: after a run on the
base the commands before it run again on the tasks' commit, and the gate goes on with the
command after it. Nothing is split and no task is sent back. A command before it that is red
in that run, and was not passed as red on the base, makes the gate red as any other, with
the output of that run. Else the gate is red, with `command failed: <command> (<the failing
tests that are the tasks'>)` as the reason. Each file that was not the tasks' is named in
the run record of every task the bundle lands, `bundle <commit> of <n> task(s); red in the
gate and not theirs: <file> (green alone), <file> (red on <work> <sha> too)`, in a warning,
and in `notTheirs` of `--json`. These runs are not counted in `gates`. The gate without any
task runs on the base itself: there a file that is red alone is red on the base, and is
passed as one that is green alone is, unless it is a file the bundle counted as the task's
because the base could not tell. That one stops the bundle, so that no task goes back for
it. The bundle copies the output of a gate command through a pipe, so a process that a
command leaves running with that output open is waited for.

**The gate's environment.** Two red gate runs that decide no common task, fail at the same
command, name the same failing tests, where the output names any, and end with the same
message (the last 20 lines of the output, without times, durations and commit ids) are red
for what the gate runs in, not for a task. The bundle then stops splitting and sends no task
back for the gate: the undecided tasks stay in `review`, what was gated green before lands,
and one open question, waiting on the `user` of the machine file, says which command failed,
for which tasks and with what message. It is not raised again while one for that command is
open. A task that is red alone is therefore sent back only at the end of step 5, unless its
command said nothing or the base was seen without its failure; a failure of either kind is
never the environment's.

**A work branch that moved.** The gate can run for hours, and the work branch can gain
commits meanwhile. lk sees it at the fetch of step 6, or when the push is refused and a
second fetch shows a new tip. The gated work is not thrown away:

1. Check out the new tip and merge the gated tasks, the result of step 5, into it with
   `--no-ff` as `bundle: <ids>`. This is the commit a bundle started on the new tip would
   make: the first-parent line of the work branch keeps the incoming commits, with one
   bundle commit on top. A conflict stops the bundle (exit 2): nothing is pushed and no task
   is touched.
2. Run the commands of `bundle.incomingGate` on that commit, or the full `gate` when the
   project has none. They run with `LANEKIT_INCOMING_FILES` in their environment: the path
   of a file outside the checkout that lists the incoming files, one path per line, relative
   to the repository root. The incoming files are those of `git diff --name-only
   --no-renames <old tip> <new tip>`, so a renamed file is listed with both of its paths.
   Nothing is quoted: a path that contains a newline takes two lines. The file is removed
   when the commands end. The variable is set for these runs only: lk removes it from its
   own environment when a bundle starts, so neither the gate runs of step 5 nor
   `bundle.after` see one. A red run stops the bundle (exit 2): nothing is pushed and no task
   is sent back, as its tasks passed the gate before the work branch moved.
3. On green that commit is the gated commit: write it to a ref of its own name under
   `refs/wip`, delete the ref of the gated commit before it, and go back to the fetch and
   the push of step 6. When the work branch moves again, the tasks are merged into the newer
   tip, never onto the bundle commit of the tip before. `commits=`, the first line and
   `--json` `commit` name the bundle commit that was pushed.

One bundle does this at most `bundle.maxPushRetries` times (default 3, 0 for never): each
time costs a gate run, and a work branch that moves under every one of them needs a person
more than another run. Past that the bundle stops (exit 2), with nothing pushed and no task
touched. These gate runs are counted in `incomingGates`, not in `gates`, and
`bundle.maxGates` does not limit them: `maxPushRetries` does.

Three things are not a move:

- A work branch that went back to a commit the gated commit has. lk pushes, and the push
  puts the gated commit on it, the commits the branch went back over included, as it did
  before lk fetched at this step.
- A work branch that was rewritten: its new tip does not have the tip the bundle is built
  on. A merge would bring back what someone took out, so the bundle stops (exit 2), with
  nothing pushed and no task touched.
- A fetch that fails. lk pushes all the same, as origin refuses a push to a work branch
  that moved. After a refused push lk fetches again; when that fails too, the refusal is
  that of a failed push.

Every refusal after the gate is one line that says what happened, what lk did and where the
gated commit is:

- `<work> moved by <n> commit(s) by <authors> during the gate; <what lk did>; the gated
  commit is kept at refs/wip/<machine>/<lane>/bundle-<short sha> on origin: land it by
  hand, or run lk bundle again`. The line starts with `push refused: ` and has no `during
  the gate` when lk learned of the move from a refused push. `<authors>` are the distinct
  author names of the incoming commits, newest first, three at most, then `and <k> more`.
- `<work> was rewritten during the gate; its new tip <sha> does not have <sha>, which the
  bundle is built on, so nothing was pushed and no task was touched; the gated commit is
  kept at ...`, with `push refused: ` in front in the same way.
- A push that fails while the work branch has nothing new: `the push of the bundle to
  <work> failed (<git's words>), so no task landed; the gated commit is kept at <ref> on
  origin; run lk bundle again`, with the lines git wrote joined by ` / `.
- When the ref of the latest gated commit could not be written, `the gated commit <short
  sha> is only in the reflog of lane <name>, as writing <ref> to origin failed (<git's
  words>)` takes the place of `the gated commit is kept at <ref> on origin`, followed by `;
  <ref> on origin holds the earlier gated commit <short sha>` when a ref of this bundle
  holds one. A write that fails stops nothing by itself: a bundle that lands gives the
  warning `the gated commit <short sha> was not kept on origin: writing <ref> to origin
  failed (<git's words>)`.

A kept ref stays until someone deletes it (`git push origin :<ref>`); a later bundle starts
from the tasks again and does not read it. To land a kept commit by hand, merge it into the
work branch, gate that, and push it; `lk reconcile` (7.2) then lands its tasks. A bundle
that landed after a move says so on its first line: `bundle <commit> on <work>: ... after
<n> gate run(s); <work> moved by <n> commit(s) by <authors> during the gate (bundle built
again on it, incoming gate green)`, with `full` for `incoming` when the full gate ran, once
per move. The worker's tick line is that line, and for a bundle that failed lk's own line:
the last line of what the bundle wrote to stderr that starts with `lk: `, as gate commands
write there too.

**Progress.** A bundle writes what it does, as it does it, to the lane's run log,
`<LANEKIT_HOME>/runs/<project>/<lane>.log`, one `<ISO time> bundle <what>` line each:

- its start, `start on <work> <sha>: <ids>`, and each merge, `merged <id> (<sha>)`;
- each gate run's start, `gate <n>/<maxGates> start: <ids>` with the tasks it decides, and
  its end, `gate <n>/<maxGates> green in <s>s` or `red in <s>s: <the red step>`; the gate
  without any task reads `gate on <work> without any task`;
- for a red command whose test files are run again, `gate <n>/<maxGates>: running <file>
  again alone`, `... running <files> on <work> <sha>`, `... <file> is <green alone | red on
  <work> <sha> too>, so it is not the tasks'`, or why it cannot be told; a gate that is
  green then ends with `green in <s>s, not counting <files>`;
- `red alone <id>: <the red step>` for a task that is sent back at the end of step 5, and
  `stops splitting: ...` when the gate's environment is at fault;
- each split, `split <ids>: <ids> first, then <ids>`, a combination that is `not gated
  again, red before: <ids>`, and each task `sent back <id>: <reason>` or `left <id> in
  review: <reason>`;
- each ref written for a gated commit, `kept <sha> at <ref> on origin`, or `not kept <sha>
  on origin: <why>`;
- each move of the work branch, in the words of its refusal (`<work> moved by <n>
  commit(s) by <authors> during the gate`, or `push refused: <work> moved by ...`), the
  commit built on the new tip, `built again on <tip> as <sha>`, and the start and end of
  its gate run, named `incoming gate after move <k>/<maxPushRetries>`, or `full gate after
  move ...` when the full gate runs;
- a store write that waits for the store lock, `<write> waits for the store lock: waiting
  for <holder>`;
- the end: `pushed <sha> to <work>: <ids> after <n> gate run(s)`, with ` and <k> after a
  move` when there were any, `nothing landed after <n> gate run(s)`, or `stopped: <the
  refusal>`;
- after a push, the commands of `bundle.after` when there are any: `after start: <ids>`,
  then `after done in <s>s` or `after failed in <s>s: <the command that failed>`.

An entry is one line: a command or an output of several lines is written with its lines
joined by ` / `, as the lines of a refusal are.

While it runs, `<LANEKIT_HOME>/runs/<project>/<lane>.bundle.json` holds what it does now,
`{ "pid", "start", "boot", "phase", "ids", "activity", "since" }`:

- `phase` is the words before the tasks: `bundle merging`, `bundle gate <n>/<maxGates>:`
  for each gate run (`bundle gate on <work> without any task:` for that one), `bundle
  landing` from the gated commit to the last task marked landed, `bundle incoming gate
  after move <k>/<maxPushRetries>:` (or `full gate ...`) while the gate after a move runs,
  and `bundle after:` while the commands of `bundle.after` run.
- `ids` is every task the phase is about.
- `activity` is the two on one line with the first three tasks at most, `bundle gate 2/4:
  <id>, <id>, <id> and <k> more`, so the lane's heartbeat and its row stay short for a
  bundle of any size; a phase without a task loses its colon. The log names every task.
- `pid`, `start` and `boot` name the process as a lock does (4.4), `start` and `boot` where
  the system gives them.

The bundle deletes the file when it ends. A file is read only as the record of the process
that wrote it: one whose pid is gone, whose pid started at another time (within the 2
seconds of 4.4) or before the last boot, or that does not say when its writer started
where that can be read, is not read, and neither is a file that is not such a record. Its
texts are read as one line each. `lk status` shows a bundle in a lane of this machine
under "Now" and in the lane's row, in its text only (9.4).

Neither the log nor the record can stop a bundle or change how it ends. A write of either
that fails, as for a log that is read-only, is left out, and a bundle that ends by itself
says so once among its warnings: `warning: the bundle's log or record could not be written
(<error>), so the lane log and lk status miss some or all of this bundle`. A bundle that
stops prints its refusal alone.

**The store lock.** A bundle that the worker started runs beside it, and both write the
project's store checkout: the bundle when it sends a task back or marks one landed, the
worker when it writes the lane's heartbeat (8.10). A store write is several git commands,
and two at once can take each other's files into the wrong commit or fail each other's
push. So each of the two makes these writes under the lock
`<LANEKIT_HOME>/locks/store-<project>.lock`, held for one write at a time:

- The bundle waits for it, up to `LANEKIT_STORE_WAIT_SEC` seconds (default 300; 1.5), which
  it reads before it does anything, so a value that is refused never stops a bundle after
  its push. For a task it sends back the lock covers the store write alone, not the pushes
  that move the review branch after it. Past the wait it stops (exit 2): before the push
  with `the store lock stayed held (lk gave up after <s>s waiting for <holder>), so <id>
  was not sent back and nothing was pushed; run lk bundle again`, after it with `..., so
  the bundle <sha> is on <work> without these tasks marked landed: <ids>; lk reconcile
  --apply marks them; their review branches stay on origin (lk reconcile --apply deletes
  them only with branches.deleteMerged, once the base branch holds them), and so does
  <ref>, which nothing deletes: git push origin :<ref> does`, where `<ref>` is the ref
  kept under `refs/wip` for the gated commit (left out when none was kept).
- The worker does not wait: while the lock is held it puts the heartbeat off to its next
  look, a second later, and logs `activity write put off: waiting for <holder>` once for a
  write that waits. After a write of its own it leaves the lock alone for half a second,
  so a bundle that waits for it, and looks four times a second, gets it before the worker
  takes it again. A write that fails is logged, `activity write failed: <reason>`, and
  tried again no sooner than a heartbeat interval later, as a tick does it (8.10): each
  try is a push made under the lock the bundle needs.
- A lock whose holder is gone is taken over at once, with one line (4.4).

Only these two take the lock. Any other `lk` that syncs or writes the same store checkout
while a bundle writes it, another lane's tick or a command a person runs, is not held back
by it.

`--dry-run` fetches and prints the tasks it would bundle in order, the ones it would send
back for a serial path, and why each other task in `review` waits. It changes nothing and
runs on any machine and in any lane. `--json`: `{ work, commit, landed, sentBack, left,
gates, incomingGates, moved, notTheirs, warnings }`, where `notTheirs` has one `{ file, why }`
for each test file that was red in a gate run and not for the tasks, and `moved` has one `{ refused, commits,
authors, files, tip, commit, gate }` for each move of the work branch that the bundle was
built on again (`files` a count, `commit` the bundle commit on `tip`, `gate` `incoming` or
`full`); the dry run gives `{ work, ready, sentBack, left }`.

**The worker** (8.3) bundles by itself only when the project settings have a `bundle`
block and the machine runs the full check set: in a free dev lane, as a process of its
own, when `bundle.min` tasks are ready (default 3), when the oldest ready task has been in
`review` (its `review_at`) longer than `bundle.maxWaitHours` (default 24), or when at least
one is and no lane of the project is working or can start a task. It looks before it
claims: in each pass the first free dev lane that would take a new task bundles instead
when a bundle is due, and takes a task in a later pass, so a machine whose lanes are never
all free still bundles. A run narrowed with `--plan` does not
bundle. It does not bundle again until the work
branch, the base branch or the ready tasks have changed. With a `bundle` block the worker
does not gate each task (`run.gate`, 8.1): a task reaches `review` on its precheck, and the
bundle gate is its full gate. While its bundle runs, the worker reads the bundle's
`.bundle.json` every second and keeps the lane's heartbeat (8.10) on its `activity`: it
writes the record when the `activity` changed or the heartbeat is due, under the store lock
(above), so a gate of hours keeps its heartbeat and `lk worker status` reads `worker:
working` with `<lane>: bundle gate <n>/<maxGates>: <ids>, heartbeat <age> ago`. When the
bundle ends the worker writes `idle`, for which it tries the lock every quarter of a
second for up to ten seconds and does not wait out a write that failed before, and
appends the output of `lk bundle` to the lane's log. A worker that is killed while its
bundle runs leaves the record at the bundle's phase; the next pass of a worker replaces it
once the bundle is gone (8.10).

### 7.4 Migration chains

A project whose branches add database migrations in parallel describes them in the
`migrations` block of its settings (1.3). Without the block lanekit treats migration files as
any other file.

**Terms.**

- A **chain** is a directory of migrations that apply in order (`dir`), with a name. One
  chain per directory. A `group` names chains that the migration tool handles together.
- A **unit** is one migration: the files of a chain whose path relative to `dir` matches the
  units regex, whose one capture group is the unit's **key**. The files of one unit share
  the key: `0028_x.sql` and `meta/0028_snapshot.json`, or every file of a folder
  `20260101120000_x/`. Units are ordered by key: keys of digits as numbers, keys of digits
  and dots (`1.10`) segment by segment, anything else as strings; keys that order the same
  (`028` and `28`) by their text.
- A **ledger** is a file the migration tool keeps about the chain as a whole
  (`meta/_journal.json`, `../schema.rb`, a lock file), named in the chain's `ledgers`. A
  ledger is never a unit. A file in the chain directory that is neither a unit nor a ledger
  (a repeatable migration, a README) is an ordinary file.
- A **kept unit** is one that a squash never merges with others: one of its files has the
  `keep.marker` in its first 20 lines, or the path of one of its files from the project root
  matches `keep.paths`.
- A **protected unit** is one with a file on a protected ref: `origin/<integrationBranch>`
  always, and each ref that an entry of `protect` matches, as last fetched. A unit on no
  protected ref is **new**.
- A protected unit with a file on no protected ref **collides**: the checkout added a
  migration under a key that a protected ref already uses (two lanes took the same next
  key, and one landed first). It stays one unit, protected, and its files on no protected
  ref are its **new files**.

**Settings.** Every key is optional unless the rule says otherwise; `null` is the same as
absent.

| Key | Default | Rule |
| --- | --- | --- |
| `chains` | required unless `chainsCommand` | a non-empty list of `{ name, dir, group?, units?, ledgers? }`, in apply order. A `*` in `dir` matches one path segment and gives one chain per matching folder (in path order), and `{1}` in `name` is the segment the first `*` matched (`{2}` the second); a `dir` with a `*` needs a `{n}` in its name. `units` replaces the units regex for the chain. `ledgers` are paths or globs (`*`, `?`) relative to `dir`; `..` is allowed while the path stays inside the project |
| `chainsCommand` | none | a command, run with `sh -c` in the checkout (`{lane}` and `{base}` expanded as in 1.3), that prints the chains as a JSON list of `{ name, dir, group?, ledgers? }` in apply order, validated like `chains`. Used instead of `chains`; the two exclude each other |
| `units` | `^(\d+)_` | the units regex, on the path relative to `dir`, with exactly one capture group, the key |
| `keyFormat` | `%0Nd`, N the width of the widest key | the format of a new key: `%d` or `%0<N>d`, or `utc:<strftime>` with `%Y %m %d %H %M %S` for timestamp keys |
| `keep` | `{ "marker": "lanekit:keep", "paths": null }` | `marker` a non-empty string, `paths` a regex |
| `adapter` | `command` | `command` (runs `commands.*`) or `numbered` (built in: plain files, no ledger) |
| `fold` | `off` | `off`, `bundle` or `always` |
| `squash` | `off` | `off`, `bundle`, `pack` or `manual` |
| `workDatabases` | none | `lanes` or `shared`: who applies the units of the work branch |
| `commands.fold`, `commands.squash`, `commands.verify` | none | commands |
| `commands.rebaseline`, `commands.rebaselineShared` | `[]` | lists of commands |
| `protect` | `[]` | further protected refs: branch names or globs of `origin` (`release/*`), or `tag:<glob>` |
| `archiveTags` | `true` | boolean |
| `squashName` | `bundle_{short}` with `squash: bundle`, else `pack_{date}` | the name part of a squashed unit; placeholders `{date}`, `{short}`, `{n}`; no `/` |

Errors, each naming the key: an unknown key (of the block, a chain, `keep` or `commands`);
neither or both of `chains` and `chainsCommand`; a regex that does not compile, and a units
regex without exactly one capture group; a `dir` that is not a folder inside the project
(absolute, `.`, or leaving it through `..`); a ledger outside the project; two chains with
one `dir`; a `name` with a `{n}` that `dir` has no `*` for, or a `dir` with a `*` and a name
without one; a bad `keyFormat` or `squashName`. And what a mode needs:

- `fold` other than `off` with the `command` adapter needs `commands.fold`; `squash` other
  than `off` with it needs `commands.squash`;
- `squash` other than `off` needs `commands.verify`;
- `squash: bundle` needs `fold` other than `off`;
- `squash: pack` or `manual` needs `fold: always`, `workDatabases`, `branches.base` set
  explicitly under that name (not read from `origin/HEAD`, nor from its old name
  `integrationBranch`), and a work branch other than the base branch (the base branch is
  always protected), and none of the branch entries of `protect` may match the work branch;
- `workDatabases: shared` needs `commands.rebaselineShared`.

Where the chains are resolved (a glob or `chainsCommand`), two chains on one folder, a chain
inside another and two chains of one name are errors too; a glob that matches no folder is a
warning.

`lk migrations list [--all]` resolves the chains in the working tree of the checkout (1.3;
tracked files and files not ignored) and prints the protected refs, then per chain its name,
`dir` and group, the count of units, protected, kept and new units with the key of the last
protected one, the count of colliding units, its ledgers, and one line per unit that is new,
kept or colliding (`--all`: every unit): `<key>  <new|protected> [collides] [kept]  <files
relative to dir>`, followed for a colliding unit by `(new: <its new files>)`. A file that a
merge or rebase conflict leaves unmerged counts once. It does not fetch: protected means
on the refs as last fetched, and a base branch that is not fetched is a warning. Without a
`migrations` block it is a usage error. `--json`: `{ refs, warnings, chains: [{ name, dir,
group, pattern, ledgers, units: [{ key, files, kept, on, newFiles, protected, new, collides }], other }] }`,
with paths from the project root, `on` the protected refs that hold a file of the unit and
`newFiles` its files on none of them.

## 8. Runner and recovery

The worker, `lk run`, takes tasks through implement, review, gate and publish without a
person. One process serves every project of the machine and several lanes at once (8.3,
`docs/worker.md`); in each lane it works one task at a time. Principle: every step is recorded before it
starts, and every step can be repeated. The store says what is claimed; a local journal says
how far the lane got; the lane's working tree and branch hold the work. A tick reads all
three and continues.

The runner drives the agent through an adapter (`src/agents/`, contract in `docs/agents.md`).
An adapter is an object with `name`, `defaultBin`, `newSession()`, `command({ bin, session,
resume, prompt, model, maxTurns })` returning `{ argv }`, and `classify({ code, stdout,
stderr })` returning `{ ok, limit, turnLimit, lostSession, retryAt, errorText, summary, turns, cost }`.
It may also have `envFile`: the name of the environment variable through which the agent
sources a file before each shell command (Claude Code: `CLAUDE_ENV_FILE`). When it is set and
the machine has heavy prefixes, the runner points that variable at `<lane>.shim.sh` (13.5).
The runner owns the phases, the journal and the pause; the adapter owns every flag of the
agent CLI and the reading of its output. Only `claude-code` exists. Sections 8.4 and 8.8
describe it.

### 8.1 Configuration

Project file `run` block (all keys optional; unknown keys are errors):

| Key | Default | Rule |
| --- | --- | --- |
| `models` | `{}` | legacy, for tasks without a `tier`: maps the `role` (or the first word of the `stamp`; `[deep @ high]` gives `deep`) to a model name. No match: `default`, then `agent.models.default`. None of them: the task is not eligible for the runner. Prefer `agent.models` |
| `maxTurns` | 250 | integer >= 1 |
| `implementPrompt` | built in | path of a prompt file, read from the lane. The built-in prompt names `Outcome file: {outcome}` and `Result file: {result}` |
| `reviewPrompt` | none | path of a prompt file. Without it the review step is skipped (verdict `skipped`); there is no default review prompt |
| `reviewModel` | none | model of the review step |
| `reviewRounds` | 2 | integer >= 0 |
| `attempts` | 3 | integer >= 1 |
| `maxTasksPerDay` | none | integer >= 1; see 8.11 |
| `stopAfterFailures` | none | integer >= 1; see 8.11 |
| `unansweredPolicy` | `next` | `next` or `wait`; see 8.11 |
| `whenIdle` | none | `{ "gaps": { "max", "severity", "paths", "tier" } }`; see 8.12 |
| `pollSec` | 120 | number >= 0; how long the worker waits before it looks at the stores again when no lane ended (8.3) |
| `reconcile` | `false` | `true`: each tick first runs `lk reconcile --apply` (never `--accept`); a failure is logged and the tick goes on |
| `gate` | `true` without a `bundle` block, `false` with one | `false`: the gate phase (8.4) runs the `precheck` commands and not the `gate` commands; the bundle gate (7.3) is the one full gate |

In prompt files `{id}`, `{item}` (the item file text), `{lane}`, `{target}` (the land
branch), `{outcome}` (absolute path of the outcome file), `{result}` (absolute path of the result file, 13.1) and `{findings}` are replaced.

Machine file `runner` block (all keys optional; unknown keys are errors):

| Key | Default | Rule |
| --- | --- | --- |
| `agent` | `claude-code` | adapter name; an unknown name is a usage error listing the known names |
| `bin` | the adapter's `defaultBin` (`claude`) | the agent executable (tests point it at a fake) |
| `claude` | none | deprecated alias of `bin`; if both are given and differ, that is an error |
| `wrap` | empty | prepended to every agent and gate command line; split on whitespace into an argv prefix, no shell |
| `minFreeMemMb` | 1500 | number >= 0 |
| `minFreeDiskGb` | 5 | number >= 0 |
| `idleSleepSec` | 300 | number >= 0 |
| `limitSleepSec` | 1800 | number >= 0 |
| `heavy` | `[]` | list of command prefixes that run under the machine-wide lock `heavy` (13.5) |
| `heartbeatSec` | 600 | integer from 60 to 600; the longest the worker leaves its heartbeat record unwritten (8.10) |

`lk run` needs a `run` block and a land branch; a project without them is not served. Gate commands run as `<wrap>
sh -c <command>`, with `{lane}` and `{base}` expanded first.

### 8.2 Files

- Journal `$LANEKIT_HOME/runs/<project>/<lane>.json`, replaced atomically (write a temp file,
  rename): `{ id, phase, agent, sessionId, sessionStarted, attempts, round, bodyHash, bodyChanged,
  base, startedAt, lastError, findings, turns, cost, sessions, models, verdict, gate,
  precheckRounds, onBase, redOnBase, stack }`.
  `phase` is `implement`, `review`, `gate` or `publish`. `precheckRounds` counts the precheck
  fix rounds (13.6). `onBase` is present only while the lane is checked out at `base` for a
  rerun (8.4) and holds what to go back to: the lane's branch, or the commit when HEAD was
  detached. `redOnBase` lists the commands the current gate phase passed as red on the base
  (8.4). It is emptied when a gate phase starts and when the gate result is written; between
  the two, through a fix round, it stays in the journal and nothing reads it, so a mark of an
  earlier gate run never reaches a gate result.
  `gate` is the gate result of the run record (8.4). `stack` is present only for a task the
  worker took stacked (8.3): `{ on: [ids], at: <commit> }`, the tasks of `stacked_on` and the
  commit the lane was cut at, which is the journal's `base` too. A journal that is made
  again for such a claim in a `server` lane gets it again (8.3).
- Outcome `$LANEKIT_HOME/runs/<project>/<lane>.outcome.json`, written by the agent.
  Implement: `{ "status": "done" | "blocked", "summary": "...", "question": "..." }`. Review:
  `{ "verdict": "pass" | "fix" | "block", "findings": ["..."] }`. The runner deletes it
  before every agent start.
- Log `$LANEKIT_HOME/runs/<project>/<lane>.log`, appended.
- Lane state `$LANEKIT_HOME/runs/<project>/<lane>.lane.json`: `{ "failures": n }` (8.11).
- `$LANEKIT_HOME/runs/<project>/no-stack.json`: `{ "given": [...] }`, the stacked takes the
  worker gave up (8.3), each `<task> <id>@<commit> ...`. Replaced atomically; an entry of a
  task that is no longer open is dropped at the next write. A write that fails is a warning
  in the lane log and the tick goes on (8.3).

### 8.3 One tick

A tick holds the lock `$LANEKIT_HOME/locks/run-<project>-<lane>.lock`. Held by a live pid:
exit 0, nothing done. Steps, in order:

1. **Sync** the store. No network: sleep and retry; never work offline.
2. **Pause**: `control/<machine>.json` has a future `pausedUntil`, or `null` with a `reason`
   (meaning indefinitely): the tick does nothing.
3. **Resources**: free memory (MemAvailable on Linux; free + inactive + purgeable + speculative pages of `vm_stat` on macOS) or free disk in the lane below the machine
   limits: the tick does nothing and logs it. It never claims while short.
4. **Reconcile** the journal with the store:
   - the journal names item X and the store has X `claimed` by this lane: continue X at the
     journal's phase;
   - the store has a task claimed by this lane but there is no journal: in a `server` lane
     (a crash between claim and journal, or a `lk start` by hand) new journal, phase
     `implement`; in a `dev` lane the claim is a session's and the tick does nothing
     (status `busy`);
   - the journal names X but the store no longer has X claimed by this lane (released,
     dropped, re-planned): **park** (see 8.5);
   - neither: **take** the first task, in the worker's order below, that is eligible for
     the lane's kind, belongs to an `active` plan or to none, resolves to a model and fits
     the profile, unless a limit of 8.11 holds the lane back; a `dev` lane is taken only
     with a clean tree and no commit that no remote holds (else `busy`); in a `server` lane
     with none and `whenIdle` set, make the fallback task of 8.12; `lk start` it; write the journal. None: `lk down` if this machine holds no claims; the
     tick does nothing. With no eligible task to take, and before the fallback task, the
     lane takes a task stacked on reviewed work (see "Stacked takes" below).
5. **Body check**: if the item body's hash differs from `bodyHash`, record the new hash; the
   next agent prompt is prefixed with one line saying the item text changed.
6. Run the journal's phase, write the journal, continue with the next phase in the same tick
   until the item leaves the lane or the tick must stop.

The worker's order: `priority`, then the number of open tasks that depend on the task,
directly or through other open tasks (more first), then the order of section 3. With
`run.reconcile`, a tick runs `lk reconcile --apply` after the fetch of step 4. With a
`bundle` block the worker also bundles (7.3). A tick never
runs in a lane that is the project's own checkout (`own`) unless the lane entry holds `"worker": true`: it reports `busy`. A worker lane that is `own` counts as a `dev` lane whatever its kind, so it is taken only with no claim, a clean tree and no commit that no remote holds; the lane is reset to `landBranch` itself, not to a `lane/<name>` branch, and a rebase in progress there is aborted only when the worker has a journal in it.

A tick that stops on a usage limit reports `stopped (limit)`; later ticks report `paused`.
At the end of every tick that could sync, the runner writes the status page (9.7).

**Stacked takes.** A lane that has a task to take takes it exactly as above. Only when it
has none does it take the first task, in the worker's order, that the rule of section 3
("The worker's stacked take") allows and that belongs to an `active` plan or to none,
resolves to a model and fits the profile. Everything else of a take holds: the pause, the
limits of 8.11, the lane kind, the tier, the `dev` lane rules, the slots of the worker. A
lane that is the project's own checkout never stacks. The take:

1. fetches with `--prune`, and refuses a task when `origin/review/<id>` of one of the tasks
   it would stand on is not at the commit that task's review passed;
2. cuts the lane branch from `origin/review/<first>` and merges each further
   `origin/review/<id>` into it, in the order of `stacked_on`, as `merge review/<id>: a
   base of <task>` (a branch that is in the lane already merges without a commit);
3. claims the task with `stacked_on`, as `lk start --stacked` does. In the store the claim
   is written to, the rule must hold again and give the same tasks, else the claim is
   refused and the lane goes back to `origin/<landBranch>`: of two lanes that are idle at
   once only one gets a task, and a task whose paths overlap the task the first lane
   claimed is held by a `claimed` task from then on and is not taken.

A take that the review branches do not allow (step 1, or a merge conflict in step 2, after
which the lane is back on `origin/<landBranch>`) is logged once as `not taking <task>
stacked on <ids>: <why>`, and the tick goes on to the next such task; with none left it
reports `idle` with the last such line as its note. The worker remembers it in
`no-stack.json` (8.2) and does not try or log it again until one of those tasks has a new
review record. When that file cannot be written, the lane log says `warning: could not write
<file>, so this take is tried again at the next tick: <error>`, the tick goes on, and the
take is tried and logged at every tick until the file can be written.

A take that is refused for any other reason (the claim of step 3, a task another lane took
first) is logged as `cannot take <task>: <why>` and not remembered. The tick goes on to the
next such task, which it checks against the store as it is then; with none left it reports
`idle` with the last line as its note.

The lane log says `claimed <task> stacked on <id>, <id>`, and the line of the
tick that took the task carries the note `stacked on <id>, <id>`, before any other note and
joined to it with `; `: `tick: finished DEMO-0007 (stacked on DEMO-0003, DEMO-0004)`.

The journal of such a task holds `stack` (8.2) and its `base` is the commit the lane was cut
at, so the task's own commits are the ones after it. The agent's prompt is prefixed with one
line that says so and tells it not to rebase. The gate phase does not rebase the lane (8.4).

When a `server` lane holds a claim with `stacked_on` and has no journal (step 4), in a
project where the worker stacks, the new journal gets `stack` again, so the lane is not
rebased either: `on` is `stacked_on`, and `at`, with the journal's `base`, is read from the
lane. With one base it is the commit where the lane left `origin/review/<base>`; with
several, the commit `merge review/<last>: a base of <task>`; when neither is found, the
commit where the lane left `origin/<landBranch>`. The lane log says `took up <task> without
a journal: the lane stays cut from the review branch of <id>`. A claim made there by `lk
start --stacked` by hand is taken up the same way, and counts as the worker's from then on.

**The worker.** `lk run [--once] [--until-empty] [--lane <name>] [--project <name>]... [--plan <id>]... [--tasks <n>] [--for <duration>] [--until <time>]`, started outside a lane and
without `--lane`, serves every workspace of the host (10.1), by `priority` then
name; when the list does not name the project it runs in, that project alone. One pass,
per project in that order: sync the store; skip a project without `run` or a land branch,
and a paused one; in each lane that is not `own` (or is `own` with `worker`), start a tick when the
lane has a journal (or, for a `server` lane, a claim); else start one when the lane is free,
the project has a task the worker may take, and the tasks claimed by this machine over all
those projects are fewer than `maxActiveLanes`. A tick runs up to its claim before the next
lane is looked at, so two lanes never count the same slot or take the same task. Before the
lanes of a project are looked at, the pass reopens the tasks in review that the worker
stacked on a task that has left review without landing (8.5), so the same pass can take
that task again. Ticks of
different lanes run side by side in the one process; each project's profile environment
(1.4) reaches only its own agent and gate commands. In this mode the yield of 10.4 is not
used: the pass already serves projects in order.

The worker makes the next pass when a tick ends, and otherwise every `run.pollSec` seconds
(the smallest of the served projects). A lane whose tick did nothing (`idle`, `busy`,
`paused`, `offline`, `resources`, `locked`, `yielded`, or an error) is not started again
before the next poll. Each ended tick prints `<project>:<lane> tick: <status> [<id>]
[(<note>)]`. `--until-empty` exits 0 when no tick is running and none can start, printing
`stopped: <why>` (`paused` when every project is paused). `--once` makes one pass, waits for
its ticks and prints their lines. No project with a `run` block and a land branch: usage
error.

**Scope.** The options bound one run and never widen what the worker may take.
`--project <name>` (repeatable, or comma-separated) serves only those projects of the list above; `lk run` takes
the name here, not the directory that the global `--project <dir>` takes. `--plan <id>` (repeatable) takes only tasks of those plans, and the fallback task of `whenIdle` is not made. A name that no
served project or store knows is a usage error; when it is a plan of a registered project that is not served (no `run` block or no land branch), the error names that project and what it lacks. `--tasks <n>` stops the worker from taking more than `n` tasks in this run: a
task that the worker continues from a journal does not count, and a tick that takes none gives its slot back. `--for <duration>`
(`90s`, `45m`, `2h`, `1h30m`, `1d`) and `--until <time>` (`HH:MM`, the next one on the local clock, or `YYYY-MM-DDTHH:MM`; a past
time is a usage error) set a deadline, and the two exclude each other. At the deadline, at the `--tasks` count and after one
SIGINT the worker starts nothing, lets the running ticks end and exits 0 printing `stopped: time is up`, `stopped: <n> task(s)
taken (--tasks <n>)` or `stopped: interrupted; the running tasks ended`; JSON `status` is `limit`. A second SIGINT is 8.9.

With `--lane <name>`, or inside a lane's folder (not an `own` checkout without `worker`), `lk run` repeats
ticks in that one lane, sleeping `idleSleepSec` after a tick that did nothing and
`limitSleepSec`-bounded sleeps while paused; `--until-empty` exits after the first tick that
did nothing. An `own` lane without `worker` is refused. The scope options of this section apply; `--tasks` counts tasks that ended.

### 8.4 Phases

- **implement**: start the agent, for `claude-code`: `<wrap> <bin> -p <prompt> --model <m> --max-turns <n>
  --output-format json --permission-mode auto`, plus `--session-id <uuid>` on the first
  start of a round (the uuid is written to the journal first) and `--resume <sessionId>` on
  every later start of the same round. The working directory is the lane. A `--resume` that
  fails with "No conversation found" rotates to a new session. The text of a failed attempt
  is prefixed to the next prompt for that item. By result:
  - usage limit (see 8.8): pause, stop the tick, journal unchanged;
  - the adapter reports the turn limit (`turnLimit`) and the outcome is neither `done` nor
    `blocked`: with changes in the working tree and no earlier resume in this round, start
    the same session again once, the prompt prefixed with a line that says so, taking no
    attempt; otherwise `lk block` with `the agent stopped at the turn limit again after one
    resume` or `... with a clean tree`, park the work, delete the journal;
  - outcome `done`, a result file (13.1) that is absent or valid, and the lane has commits
    over `base`: phase `review`. An invalid result file is a failed attempt whose error text
    is `the result file is invalid: <errors>`;
  - the item is `needs-input` after the agent exited (the agent ran `lk block` itself; this
    is checked first, before the exit code): park the work, delete the journal, take no
    attempt;
  - outcome `blocked`: `lk block <id>` with the question, park the work (the ref is kept for
    whoever answers), delete the journal;
  - anything else (non-zero exit, no outcome, `done` with no commits or with uncommitted
    changes): `attempts + 1`, `lastError` recorded. Below `run.attempts` the tick stops and
    the next one resumes. At the limit the item is blocked with `lastError` as the question
    and parked.

  After every agent exit, push `HEAD` to `refs/wip/<machine>/<lane>/<id>` (best effort), so
  a dead disk loses at most one agent run.
- **review**: a fresh session (new uuid, `reviewModel`), prompt from `reviewPrompt`. An
  item left `needs-input` by the reviewer is parked as in implement. `pass`:
  phase `gate`. `fix`: `round + 1`; within `reviewRounds`, phase `implement` with a new
  session and `{findings}` filled; over it, block with the findings. `block`: block. No
  `reviewPrompt`: straight to `gate`.
- **gate**: fetch, rebase onto `origin/<landBranch>` (a conflict aborts the rebase, blocks
  the item naming the files and parks the work), run the `precheck` commands (13.6), then
  the `gate` commands under `wrap`. After a successful rebase `base` is the new
  `origin/<landBranch>`. A lane the worker cut from review branches (journal `stack`, 8.3)
  is not rebased and keeps its `base`: the commits of the tasks under it must stay the ones
  the bundle lands first. A red precheck or gate command becomes a fix round only when it is
  the task's. The runner finds out with two reruns, and its log holds every run of them with
  its exit code.
  - **Alone.** The command is run again once under every heavy slot (`heavy`, `heavy-2` to
    `heavy-N`, taken in that order and whatever the command, 13.5), so no heavy command of
    another lane runs beside it. When the command starts with `lk exclusive` and names a lock
    with `--name <x>` before its `--`, the runner takes `<x>` first, then the slots, and
    names both as held, so the `lk exclusive` of the command runs its command directly. The
    order is then that of every other holder, a named lock and then a heavy slot; the locks
    are released in reverse. The locks that the commands run before it (below) name this way
    are taken with it, in the order of those commands, because they run under the same
    slots on the base. A named lock taken deeper in a command, in a script for example,
    cannot be seen: such a command can wait on a holder that waits for a heavy slot, so put
    the lock at the start of the command. Green alone: the runner notes `<precheck|gate>
    command passed when run again alone, after failing beside other work: <command>` on the
    task (a `## Log` line as `lk note` writes it) and goes on.
  - **On the base.** Red alone: still holding the slots, the runner checks the lane out at
    `base` (detached, forced; the journal keeps the branch in `onBase` until it is back; a
    stop or park goes back before it parks, and a tick after a runner killed there goes back
    first, before the sync, also a tick that then ends paused, offline, unassigned or short
    of resources). There it runs the commands that ran before the red one and then the red
    one: the commands of its list from the first, and for a gate command the precheck
    commands before those. The red command may read what the earlier ones leave in the
    tree, a build output for example, and on the base it must read the base's output, not
    what the task's commits left there. Then it checks the task's commits out again and
    runs the earlier commands once more, whatever the base run showed, so that the tree holds the
    task's output for the commands that follow or for the agent of the fix round. An
    earlier command that this gate run already passed as red on the base is expected to be
    red in both runs and stops neither.
    - Red on the base too, with an exit code below 126, and both outputs name failing tests
      (`node --test`, or the list of failed files of 7.3): the names are compared, by file
      and name. A test that fails with the task and not on the base is the task's, so the
      command becomes a fix round that names only those, up to 10, each with at most 40
      lines of what the output says of it. A file that failed as a whole on the base, as one
      that does not load, covers all its tests; of several tests of one name in a file,
      each one on the base covers one.
    - Red on the base too otherwise, with an exit code below 126: the failure is not the task's. An
      earlier command that was red when run once more on the task's commits is then a
      failure of that command as any other, with that run's output. Otherwise the runner notes
      `<precheck|gate> command fails on the base <short> too, so it is not the task's and was
      passed: <command>` and goes on, and the gate result of the run record names the
      command: `pass(red on base <short>: precheck <command>; <command>)`, in the order the
      commands were passed, so the precheck entries first (after the check set, as in
      `pass(light; red on base ...)`), where a plain green gate is `pass`. The note is not
      written again when the task's `## Log` already holds it for the same base and command.
    - Green on the base: the failure is the task's.
    - The base cannot tell, and the failure stays the task's, with a line in the runner log
      that says why: a command before the red one is red on the base and was not passed as
      red on the base itself (the line names it);
      the run on the base ended with an exit code of 126 or more, which is a command that
      did not run to its end (the shell could not run it, or a signal ended it); or the lane
      could not be checked out at `base`.
    - The task has no commits of its own left on `base` (`HEAD` is `base`, as after a
      rebase that dropped them): the run alone was a run on the base, and the lane is not
      checked out again. The command is passed as above, with the note `<precheck|gate>
      command fails on the base <short>, and the task has no commits of its own on it, so it
      is not the task's and was passed: <command>`; with an exit code of 126 or more the
      failure stays the task's.

  Where one of the two outputs names no failing test, only the exit codes are compared. Then
  a task that adds new failures to a command already red on the base passes too, and so does
  a command that is red on the base for another reason than on the task, for example a script
  that only the task adds. No command reads the mark; it is
  there for whoever reviews and lands the task. A failure that is the task's: a gate failure
  counts as a `fix` review round, with the failing command and the last 200 lines of its
  output (of the lone run, or of the run after the base), or the new failures alone, as findings; a precheck failure as
  in 13.6. A command passed by a rerun counts as no round. A note of the runner is no change
  of the item text: `bodyHash` follows it, so the next prompt does not say the item changed.
  With `run.gate` `false` (the default when the project has a `bundle` block) the `gate`
  commands are not run: a green precheck goes to publish, and the run record says `gate=off`,
  or `gate=off(red on base <short>: precheck <command>)` when a precheck command was passed
  because it is red on the base too.
- **publish**: `git push --force origin HEAD:refs/heads/review/<id>`; set the item to
  `review` with a run record appended to its body (lane, model, session ids, turns and cost
  summed from the agent results, commit range, review verdict, gate result) and, when the
  agent wrote a valid result file, the `## Result` section, `result_red` and the questions of
  13.1, and the usage keys of 13.7; reset the lane
  to `origin/<landBranch>`; delete the journal. The commit range is `merge-base..HEAD`,
  computed at publish time. The runner never pushes to `landBranch` or `integrationBranch`.
  Crash safety order: push `review/<id>`, set the item `review`, reset the lane, delete the
  journal. A journal at phase `publish` whose item is already `review` is finished by the
  next tick (lane reset, journal deleted) without a second run record.

After a fix round (review `fix` or a gate failure) `attempts` is reset and a new session
starts.

### 8.5 Parking

To park: commit everything in the lane as `wip(<X>): parked by the runner`, push `HEAD` to
`refs/wip/<machine>/<lane>/<X>` (forced, best effort), reset the lane to
`origin/<landBranch>`, delete the journal. The lane is reset only after the wip push
succeeded. If that push fails, the lane and journal are kept and the tick fails, so no
commit is ever lost.

**A stacked task whose base is gone.** A task of `stacked_on` that is neither in `review`
nor `landed` (rejected, sent back by a bundle, released and taken again, dropped, or no
longer in the store) left review without landing, and the branch of the task stacked on it
holds commits that will not land as they are. In a project where the worker stacks
(`bundle.maxStack` above 0), the worker parks such a task when the stacked take was its own;
it does not build it again on something else. The task goes to `open` with a note, by the
commands that exist for that:

- a task the lane holds, whose journal holds `stack` (at the start of a tick and before
  every phase, in the store as it is then): the work is parked as above, then `lk park` of
  the task with the note `Parked by the worker: <id> is stacked on <base>, which is <state>,
  so its branch cannot land as it is. The work is kept at refs/wip/<machine>/<lane>/<id>.`
  (the last sentence only when the lane held work; `<state>` is the state of the base, or
  `missing`). The tick reports `parked <id> (stacked on <base>, which is <state>)`. It does
  not count for `stopAfterFailures` (8.11);
- a task in `review` whose last `review` record under `## Runs` is the worker's (the record
  of section 3, whatever its verdict): `origin/review/<id>` is copied to
  `refs/wip/rejected/<id>`, then the task is rejected as by `lk reject` (8.6) with the same
  note. Its last sentence names `refs/wip/rejected/<id>`, and is left out for a task that
  had no review branch. When the copy fails, the task stays in review and the lane log says
  `could not park <id>: <why>`. The lane log says `parked <id>, which was in review: stacked
  on <base>, which is <state>`. A task stacked on the parked one is parked next, in the same
  go.

A task in review is looked at in three places: in every tick, after the fetch and before the
lane takes anything; in a pass of the worker (8.3), before the lanes of the project are
looked at; and after each `lk bundle` the worker ran (7.3), in the lane of the bundle. The
pass does it because the stacked task holds its base by its paths: when nothing else is
open no lane has work, so no tick would start. It works from the first lane that is not the
project's own checkout and has no tick running, writes to that lane's log, and writes the
store under the store lock; without such a lane, or while a bundle holds the lock, it is
left to the next pass.

A task that was stacked by hand and finished with `lk done` is not the worker's: it stays in
`review`, where `lk check` (2.5) and `lk bundle` name it.

A parked task is open like any other: its note is in the text the next agent reads, and it
is taken again when it is eligible, or stacked when the rule of 3 allows. It is then built
again from the commit its lane is cut at. The earlier work stays at the ref the note names
and is not picked up by itself; whoever wants it fetches that ref.

### 8.6 Accept and reject

`lk accept <id>` runs inside a dev lane with a clean tree and no claimed task. The item must
be in state `review`. It takes the landing lock of the project (7 step 2) before it fetches
or changes anything in the lane and holds it until it ends, so while another landing of the project
runs it exits 2 `another landing is running (pid N)` and has neither fetched nor checked
anything out. A lane branch with unintegrated commits is refused. It fetches, runs
`git checkout -B lane/<name> origin/review/<id>`, then lands exactly as `lk land` does from
step 3 (rebase, gate, push, mark `<id>` landed from state `review`), then deletes
`origin/review/<id>`. On a rebase conflict or a gate failure nothing is pushed, the item
stays `review` and the lane is reset to `origin/<landBranch>`.

A task whose `stacked_on` names a task that has not landed is refused before the lane is
touched, with exit 2: `DEMO-0004 is stacked on DEMO-0002, which is review: its review branch
holds that work too; land DEMO-0002 first, or use --force to land it all with DEMO-0004`.
Its review branch holds the commits of that task, which would land with it without that
task's own gate, and that task would stay in `review`. With `--force` the branch lands as
it is; only the named task is marked `landed`.

`lk reject <id> --note <text>` moves an item from `review` to `open`, appends the note to
the body, clears `claimed_by`, `claimed_at` and `stacked_on`, copies `origin/review/<id>` to
`refs/wip/rejected/<id>` and deletes `review/<id>`. The work is kept.

### 8.7 Pause and resume

The store holds `control/<machine>.json`: `{ "pausedUntil": "<ISO>" | null, "reason": "..." }`.
`lk pause [--machine <m>] [--until <ISO>] [--reason <text>]` writes it (default: this
machine). Without `--until` it writes `{ "pausedUntil": null, "reason": <reason or "paused"> }`.
Any machine may pause any other. `lk resume [--machine <m>]` writes `{ "pausedUntil": null,
"reason": "" }`, which is not paused. A pause takes effect at the next tick; it does not
interrupt a running agent.

On a machine whose machine file names a portfolio (10.6), `lk pause` and `lk resume` need no
project and change the portfolio instead: `hosts.<m>.paused` is set to `{ until, reason }` or
removed, in one commit `pause(<m>): <reason>` or `resume(<m>)`, and the host is paused for
all its projects (text `<m> paused until resumed for all its projects`, JSON `scope`
`portfolio`; otherwise `project`). A host the portfolio does not name exits 2. With
`--project <dir>` the pause is that project's alone and goes to its store as above. The
worker rests while either pause is in force, and the dashboard shows the portfolio's first.

`lk worker` (8.13) stops and starts the service of a host; a pause is the remote way to stop a host.

### 8.8 Usage limit

A usage limit is an agent result that the adapter classifies as `limit`; for `claude-code`
it is an error whose text matches
`/usage limit|rate limit|limit (will )?reset|overloaded|529|429/i`. The runner writes
`control/<machine>.json` with `pausedUntil` set to the adapter's `retryAt` when it has one
(for `claude-code`, a future time in the text as epoch seconds or ISO), else now + `limitSleepSec`, and reason `limit`. A limit never counts
as an attempt.

### 8.9 Signals and idempotence

On SIGTERM the runner forwards the signal to the child, waits for it, leaves the
journal as it is and exits 0.

The first SIGINT (Ctrl-C) only stops the worker from starting anything (8.3): the running ticks go on to their end. A second
SIGINT stops them like SIGTERM and then parks each task that has a journal: the wip commit and
ref of 8.5, a patch of the work in `$LANEKIT_HOME/runs/<project>/<lane>.<id>.patch`, and `lk park` of the task with a note and that
patch, so the task is `open` again; the tick reports `parked <id>`. When the push of the wip ref fails the lane and journal stay as after SIGTERM.

After SIGTERM the next tick resumes the same session. After SIGKILL of the
runner the agent child keeps running; run the runner under a supervisor that kills the whole
process tree when it stops, such as a systemd service.

Idempotence: killing the runner at any point and running a tick again never claims a second
item, never loses commits, never pushes to the integration branch, and ends in the same
final state as an uninterrupted run.

### 8.10 Heartbeat

A lane's row on the dashboard comes from the claims in the store (9.6): the task it holds
and since when, or `idle since <time>`. Nothing a command writes by hand feeds it, so a row
cannot outlive the claim it describes.

The store holds one more record, written only by the runner, the worker of a lane:
`activity/<machine>/<lane>.json`, `{ "activity": "<phase>", "since": "<ISO>", "heartbeat":
"<ISO>", "heartbeatSec": <n> }`. `activity` is the worker's phase (`building <id>`, `review
of <id>`, `gate <id>`, `precheck <id>`, the `activity` of a bundle the worker runs in the
lane, which starts with `bundle ` (`bundle merging <ids>`, `bundle gate <n>/<maxGates>:
<ids>`, `bundle landing <ids>` and the others of 7.3), `idle`, `paused: <reason>`,
`waiting for resources: <what>`); `since` is when it last changed; `heartbeat` is when the
record was last written.
`lk start`, `lk claim`, `lk next --take`, `lk precheck`, `lk land`, `lk accept`, `lk done` and
`lk park` write no record. A record without a `heartbeatSec` (an older hand-written one) is
not read.

The runner writes the record when the phase changes, riding on a commit it makes anyway where
there is one, and otherwise at most once every `runner.heartbeatSec` (default 600, at most 600)
seconds: an unchanged phase is not written again before the heartbeat is due. While a tick
works, a timer rewrites the record at that interval, so a long agent run or gate keeps its
heartbeat. A failed write is logged and never stops the tick. No record holds a progress
percentage. `lk lane remove` deletes the lane's record.

The worker over every lane (`lk run` outside a worker lane and without `--lane`) also keeps the
heartbeat of a lane it runs no tick in, while the machine holds claims in the project. At the end
of every pass, paused or not, after the pass started its ticks, it looks at each worker lane of
this machine that holds a claim and, while a task is claimed by this machine outside those lanes
(by the bare machine name, from the project's own checkout, by a lane that is no longer
registered), at each of them that has a record. A lane a runner works in is left to that runner:
its run lock (8.3) is held, by a tick or a bundle of this worker or of another `lk run` on the
machine. The pass only reads the lock file and takes or removes none: a file that names a
process that runs is a runner, and so, for this pass, is one it cannot read or that names no
process yet. A file that is stale by the rule of the lock (8.3: taken before the last boot, or
its pid now belongs to a process started at another time) is no runner, so a lane whose tick
died is kept again. In the other lanes a record is kept as it is, and rewritten only when its heartbeat is
due, with the same phase and the same `since`, in two cases. Its phase is a rest (`idle`, `paused:
<reason>`, `waiting for resources: <what>`, every phase but the working ones). Or a later pass
resumes the lane: the pass looks at the project's lanes (the machine and the project are not
paused here, the project is assigned to this machine, the run is not stopping or past its `--for`
time) and the lane has a journal or is a `server` lane that holds a claim. That is a lane whose
tick ended with its task unfinished, as after a failed agent attempt or an error, and whose next
tick writes the same phase again. For a kept record the pass makes no store commit between two
heartbeats, and its `since` does not move. A working phase (`building <id>`, `review of <id>`,
`gate <id>`, `precheck <id>`, a phase of a bundle) in a lane that no runner works in and no pass resumes, as a killed
tick left it or one that ended unfinished before a pause, and a lane without a record are written
at once with the phase true for a lane without a tick: `paused: <reason>` (`paused` without a
reason) while the machine, or the project on this host (10.6), is paused, else `idle`, with a new
`since`. A lane that bundles holds no claim, so a lane whose record names a phase of a bundle
(it starts with `bundle `) is looked at in every pass, whatever the machine's claims: while the
bundle runs, which its `.bundle.json` says (7.3), the record is left as it is, and once the bundle
is gone and no runner works in the lane it is written with `idle` or the pause. That is the
record a worker leaves that was killed during a gate. No later pass resumes a bundle, so its
phase is never kept. A kept phase does not follow a pause that begins or ends: a record that reads `idle`
stays `idle` while the worker is paused, and one that reads `paused: <reason>` stays so after the
resume, until a tick of that lane writes it. All of a pass's writes go in one store commit
`heartbeat(<machine>): <n> lane(s) holding claims`, which says `<n> lane(s) whose bundle is gone`
for the lanes written only for that, after the others and a comma when it has both. Not for a
store whose remote is down (4.1). A
failure prints `lk run: <project>: heartbeat failed: <reason>` and the pass goes on; a commit
whose push failed while the remote was out of reach stays in the checkout, since it writes only
this machine's own records, and goes out with the next sync. So a host whose worker over every
lane runs does not read as silent while it is paused or while its lanes hold claims made by hand.
A one-lane worker (`lk run --lane <name>`, or `lk run` inside a worker lane) writes only the
record of the lane it ticks. A host on an lk without this rule keeps no heartbeat for a lane
without a tick, so it can be reported silent (below) while it is paused or holds only claims made
by hand.

A heartbeat older than 20 minutes reads `no heartbeat since <UTC time>`: the worker died or
lost the network. The row then shows the claim, not the worker's old phase.

The loop of `lk run` also keeps a local heartbeat that does not depend on the network:
`<LANEKIT_HOME>/host/heartbeat.json`, `{ "pid": <n>, "at": "<ISO>", "running": ["<project>:<lane>"] }`,
written at the start and end of every pass and every `runner.heartbeatSec` seconds in between,
with the lanes whose ticks are running. It is replaced whole (a temporary file renamed over
it), so a reader never sees half of it. Because the loop does not wait on its syncs (4.1), a
remote that stops answering between ticks does not age it. A tick's own git commands block the
loop, and so do the heartbeat write and the host check at the end of a pass (4.1): a remote that
stops answering during one of them, or the project's origin, can age it by up to
`LANEKIT_GIT_TIMEOUT_SEC` (120 s by default) per command and a clone by ten times that, as can a
long local step of a tick. A reader that judges the worker by the heartbeat allows
for that. A failed write prints `lk run: heartbeat write failed:
<reason>` and never stops the worker.

Readers (9.4, 9.6) ignore records of this machine's lanes that are no longer registered.

A host is silent while it holds claims (tasks `claimed` by one of its lanes, or by the bare
machine name) and the newest heartbeat of all its lanes' records is older than 30 minutes by the
clock of the worker that looks. A host without any record is not judged: its claims were made by
hand. A host whose worker over every lane runs keeps its heartbeats while it ticks nothing
(above), so a silence most often means that its worker stopped or lost the network. A host also
reads silent when it runs only one-lane workers, or none, and its last tick ended more than 30
minutes ago, when its lk is one without the rule above, and when its clock is far behind the clock
of the worker that looks. At the end of every pass, paused or not, the worker over every lane of
every other machine (a one-lane worker does not watch) looks at each store it serves, not one
whose remote is down (4.1), and keeps one owner inbox item per silence: an open question,
`waits_on` the `user` of its machine file, `handle: host-silent-<host>`, titled `Host <host> is
silent: no heartbeat since <UTC time> while it holds <ids>`, whose body lists the claims with
their titles and ends with `Last heartbeat: <ISO>`. It raises one only when the host has no open
question with that handle, and no question with that handle and that last heartbeat in any state,
so the worker of a second machine, a later pass, or an owner who answered or dropped it raise none
again; the store write retries on a rejected push and sees the item another machine raised. An
open one is set `dropped` by any worker when its host is back: it holds no claims, or its newest
heartbeat is not the item's `Last heartbeat` and does not read silent to that worker either; the
worker of the host itself drops its own item. So an open item stays while its host still reads
silent to the workers that look, and a newer heartbeat that reads silent too gets no new item and
no new `notify`. A worker does not drop an item by its own clock alone: one whose clock
runs behind would drop what another raised for the same heartbeat, and that dropped item would
keep the silence from being raised again. A later silence, after the item was dropped or answered,
has a new last heartbeat and gets a new item. All of this compares another host's heartbeat with
the clock of the worker that looks, so the hosts' clocks must agree to within a few minutes. With
a larger difference a healthy host can be reported, and reported again at each of its heartbeats:
its own worker, or one whose clock agrees with it, drops the item, and the worker whose clock is
ahead raises the next. The worker that raised an item prints `<project>:
<id> <title>` and runs the `notify` command of its profile (1.4) for it once. `notify` may be
missed when the push that raised the item timed out after it arrived: the write counts as failed,
and the next pass finds the item raised.

A pass does not sync a store while one of its ticks runs (4.1), so its checkout can be older than
the remote, and a host that beats can read silent in it. The check judges the checkout first and
goes on only when an item is to be raised or dropped; then it syncs the store and judges again in
the write. When that sync fails it raises and drops nothing and prints `lk run: <project>: host
check skipped, the store did not sync: <reason>`. A commit whose push failed while the remote went
out of reach is taken back from the checkout, so no item waits there unpushed, when it is the one
commit made since the write began and holds only the files of that write. A commit that took
other uncommitted changes of the checkout with it stays, and the worker prints `lk run:
<project>: the commit <sha> stays in the store checkout unpushed: <why>`. Any failure after the
sync prints `lk run: <project>: host check failed: <reason>`, and the pass goes on.

### 8.11 Limits for unattended days

Three `run` keys bound what a runner does while nobody watches. Each is off by default,
which is the behaviour without the key.

- `maxTasksPerDay`: before it takes a new task, the runner counts the tasks of the store
  whose `claimed_by` is the lane and whose `claimed_at` falls on today's date in the
  machine's local time zone (tasks the runner created itself, 8.12, count). At the limit the
  tick does nothing, reports `idle (maxTasksPerDay <n> reached; the next task starts on
  <date>)`, and the worker's phase (8.10) says the same, so the status page (9.7) shows it.
  A task already claimed is finished; only starting is held back. An answer or `lk reject`
  clears `claimed_by`, so such a task stops counting.
- `stopAfterFailures`: the runner keeps the count of the lane's tasks in a row that ended
  in `needs-input` (blocked by the agent, by the review, by a conflict or after
  `attempts` failed runs), in `$LANEKIT_HOME/runs/<project>/<lane>.lane.json` (`{
  "failures": n }`). A task published for review sets it to 0. When it reaches the limit
  the runner writes `control/<machine>.json` with `pausedUntil: null` and the reason
  `stopAfterFailures: <n> tasks in a row ended in needs-input, the last <id>` (as 8.7; it
  lasts until `lk resume`) and sets the count to 0.
- `unansweredPolicy`: what the lane does after one of its tasks went to `needs-input`.
  `next` (default): the work is parked and the next tick takes the next eligible task; the
  task waits for its answer without holding the lane. `wait`: while a task in
  `needs-input` has `claimed_by` this lane, the lane starts nothing and reports `idle
  (waiting for an answer to <id> (unansweredPolicy wait))`. `lk answer` reopens the task
  and clears `claimed_by`, which ends the wait.

A tick that ends a task in `needs-input` reports `finished <id> (needs input)`.

### 8.12 Fallback work when nothing is eligible

`run.whenIdle.gaps` lets an idle lane close gaps of the register (12) instead of doing
nothing. Keys: `max` (required, integer >= 1), `severity` (list of `gaps.severities`;
default all), `paths` (list of paths inside the project; default none, meaning anywhere)
and `tier` (one of `agent.tiers`; default none). It needs a `gaps` register; every name is
checked when the project file is read. A machine profile's `whenIdle.gaps` (1.4) replaces
the whole rule on that machine, and one with `max` 0 turns it off there.

When a tick finds no eligible task with a model, the runner makes one task itself, if all
of these hold:

- no task with `handle: when-idle-gaps` and `claimed_by` this lane is in a state other
  than `landed` or `dropped` (at most one such task per lane, including one in review);
- the rule selects at least one gap: open gaps of the given severities, readable, with at
  least one path in their `surface` (tags are not paths; a glob stands for its literal
  directory), all of those paths under one of `paths`, and no surface entry overlapping
  the `paths` of a `claimed` or `review` task. Order: severity, then number. The register
  is read from `origin/<landBranch>` as 12.5 says, in a lane when the project has no main
  checkout;
- the runner has a model for `tier` (8.1);
- the limits of 8.11 allow a start; the task counts in `maxTasksPerDay`;
- the machine's start decision (10.4) lets this project start.

The task is an ordinary item, made in one store commit `new(<id>): Close up to <max> gaps
(whenIdle)` and then claimed by `lk start` like any task: title `Close up to <max> gaps`,
`lane: server`, `tier` when given, `handle: when-idle-gaps`, `closes` the first `max`
selected gaps, `paths` the paths of their surfaces, and a body that states the selection
rule and lists the selected gaps with severity, first sentence and surface. It runs,
publishes, is accepted or rejected through the same flow as any task. While a real task is
eligible no such task is made.

### 8.13 The worker as a service

`lk worker <action>` runs in a project's workspace and manages one service per OS account,
named `lanekit-worker.service` (a systemd user unit, `~/.config/systemd/user/`, on Linux) or
`dev.lanekit.worker` (a launchd agent, `~/Library/LaunchAgents/`, on macOS); any other
platform is a usage error. The service runs `<node> <lk> run` of the lk that installed it,
in the workspace (or project directory), with the `PATH`, `LANEKIT_HOME` and
`LANEKIT_MACHINE` of the installing shell. It is restarted after a failure exit, not after
`exit 0`, ten seconds later (`Restart=on-failure`; launchd `KeepAlive` with `SuccessfulExit`
false, `ThrottleInterval` 10).

- `install` writes the unit or plist, then on Linux runs `systemctl --user daemon-reload`
  and `enable --now`, and turns lingering on with `loginctl enable-linger <user>` unless
  `loginctl show-user` reports it; when that fails it prints the command to run with `sudo`.
  On macOS it runs `launchctl bootout` (ignored) and `bootstrap gui/<uid>`. A running
  worker keeps its old settings until it is stopped and started. A launchd agent starts at
  login, not at boot. Standard output of the macOS agent goes to `$LANEKIT_HOME/logs/worker.log`.
  `install` reads the stores (a sync for read, failures ignored) for this machine's profiles.
- Memory: the systemd unit carries `MemoryHigh=<high>M`, `MemoryMax=<max>M` from the
  profile's `memoryHighMb` and `memoryMaxMb` (1.4; defaults there) and always
  `OOMPolicy=continue`. One worker serves every project of the host, so `install` reads this
  machine's profile in the store of each: the project it runs in and every project of the
  machine file, only those the portfolio assigns to the host when there is one. When the
  machine file does not list the project `install` runs in, the service's `lk run` serves that
  project alone (8.3, The worker), so `install` reads only its profile. Each profile
  that sets `memoryMaxMb` or `memoryHighMb` gives its own cap (1.4 defaults, `0` none); the
  unit takes the lowest hard and the lowest soft limit of them, no limit only when each of
  them sets `memoryMaxMb` 0, and the default when none sets a key. A project whose profile
  cannot be read adds the line `<project>: could not read its profile for the memory cap:
  <reason>` to the output of `install`, and its profile does not count. The limits hold the worker with every agent and command it starts:
  past `MemoryHigh` the kernel reclaims hard, at `MemoryMax` it kills a process inside the
  unit (usually the largest), and the unit and the worker go on, so the host does not
  freeze. With `memoryMaxMb` 0 the unit has no `Memory` lines. A user unit gets the limits
  only where the user manager has the memory controller delegated (cgroup v2, the default
  of current systemd). launchd has no memory limit for an agent: on macOS the keys change
  nothing and `install` prints `launchd has no memory limit: memoryMaxMb and memoryHighMb
  of the profile apply to systemd only` when the profile sets one.
- `uninstall` disables or boots out the service and removes the file.
- `start` is `systemctl --user start` or `launchctl kickstart`.
- `stop` sends SIGINT to the worker (8.9): it starts nothing and exits 0 when its running
  tasks have ended. `stop --now` sends a second SIGINT after one second, and the tasks are
  parked. Both report `the worker is <state>` and send nothing when the service is not
  running.
- `status` prints `worker: <state>` with the pid and the service kind: `not installed`,
  `stopped`, `restarting`, or, when running, `paused` (the store's control file, with its
  reason and time), `working` or `idle`, then one line per lane of this machine whose
  activity record is not stale: the activity and the heartbeat age (SPEC 8.10), then one line
  per recorded sleep (below) that ended in the last 24 hours:
  `the host slept <from> to <to> (<duration>) while it held <ids>`. JSON:
  `{ worker, service, pid, paused, lanes, sleeps }`.
- `logs` follows `journalctl --user -u lanekit-worker.service` or `tail -f` of the log file;
  `--lines <n>` (default 50) and `--no-follow` change it.
- `--dry-run` (install, uninstall, start, stop) runs and writes nothing and prints the
  steps, and for `install` the file.

Every program is run through `src/service/io.mjs`; a test sets `LANEKIT_SERVICE_RUNNER` to a
script that is run in its place and `LANEKIT_SERVICE_PLATFORM` to `linux` or `darwin`.

**Keeping the host awake.** On macOS, `lk run` (any form) holds one
`caffeinate -i -s -w <its pid>` (no idle sleep, and no system sleep on AC power) while the
machine holds claims (any lane of it, any project served) or a tick is running, and kills it
when a look at the projects finds neither; with one lane (`--lane`, or run in a lane) it holds
it while that lane holds a claim, has a journal or has a task it may take now: not while the
machine or the project is paused or not assigned here, nor while a dev lane is busy, so a
lane that only rests is not held awake once per poll. With `-w`
caffeinate also ends with the worker, so a crash leaves no assertion. A profile's
`keepAwake: false` (1.4) turns this off; on other platforms nothing is run, and a missing
`caffeinate` is tried once. Tests set `LANEKIT_KEEPAWAKE_PLATFORM` and `LANEKIT_CAFFEINATE`
(the program run in its place).

**Sleeps during a claim.** At each look the worker compares how far the wall clock and the
monotonic clock (which stops while the host sleeps, on macOS and Linux) moved since the last
look. When the wall clock moved at least 60 seconds further and the machine held claims (any
lane of it, also with `--lane`) at the last look or at this one, it appends
`{ from, to, claims }`, `claims` the ids of both looks, to `$LANEKIT_HOME/host/sleeps.json`
(the last 20 are kept); `to` is the look after the wake, so both ends are late by at most one
poll. With one lane the worker also looks right after each tick, counting the task the tick
worked as held, because a tick that claims and lands a task holds no claim at the looks
around it. An entry without a `from`, a `to` or a `claims` list is ignored. Tests set
`LANEKIT_CLOCK_SKEW` to a file holding the milliseconds the wall clock is ahead.

## 9. Progress and forecast, dashboard, reports

### 9.1 Weight

The weight of a task is `estimate` when it has one. Otherwise, if at least 3 landed tasks of
the same size class (`stamp`, or `none`) have both `claimed_at` and `landed_at`, it is the
median of their durations in hours (each capped at 48) divided by the median over all such
tasks. Otherwise it is 1. Weights are computed from the store on every call and never
written back.

### 9.2 Groups

A group (a plan, a phase, the project) has `done` (landed), `inFlight` (claimed, review,
needs-input), `todo` and `blocked` (open with an unresolved dependency or a `waits_on`),
each `{weight, count}`; `blockedOnAnswers`; `unestimated` (tasks with no explicit estimate);
`sources` (explicit, calibrated and default counts); `percent` (rounded down; 100 only when
nothing is left; 0 and `nothingPlanned` when empty); and `waiting`: open questions reached
through unresolved dependencies or the `plan` field, `needs-input` tasks and open tasks with
`waits_on`, grouped by `waits_on` (default `unassigned`). Dropped items and questions are
not in the totals. When more than half of the weights are default, the dashboard and the
reports say that estimates are rough.

### 9.3 Velocity and forecast

Speed is the landed weight with `landed_at` in the last 14 days divided by 14. A forecast
needs at least 3 such landings in that window and a speed above 0; otherwise the output is
"no forecast yet". The range is remaining / (speed x 1.3) to remaining / (speed x 0.7), as
dates. The weight blocked on answers is reported next to it.

`bar(done, inFlight, total, width)` draws `█` done, `▓` in flight and `░` for the rest. It is
exact at 0 and 100 percent and shows a full bar only when `done === total`.

### 9.4 Dashboard

Bare `lk` and `lk status` print the dashboard; only the text of `lk status` shows a bundle that
runs, under "Now" and in its lane's row (below). Colour is used only on a terminal with
`NO_COLOR` unset. It fits the terminal width and truncates titles with `…`. Sections:

- header: `<project> · <machine> · <UTC time> · synced <age> ago` (the age of the last
  sync of the store checkout, 4.1; `not synced` when there was none); then `<N> commit(s)
  waiting to be merged into <integrationBranch>` (from the remote-tracking refs; omitted
  when land and integration branch are the same or either ref is missing), or, when the
  first-parent line of `<integrationBranch>..<landBranch>` holds bundles (7.3), `<landBranch>
  is <T> tasks in <B> bundles ahead of <integrationBranch>, oldest <age>`, where `T` counts
  the ids in the subjects `bundle: <ids>`, `B` those commits, and commits of the line that
  are not bundles are added as `and <n> commits landed without one`; JSON `landBundles`
  `{ commits, bundles, tasks, direct, oldestMs }` (null without the two branches); `paused until
  ...` when this machine is paused; inside a lane, the lane and its claimed item; then the
  hints, `hint: <text>` each (below);
- **Now**: one row per claimed task by `claimed_by`, with age since `claimed_at`, `stale?`
  past 24 hours, `stacked on` and the last log line. Then one line per actor that has
  tasks in review: `<actor>  N in review, oldest <age>` and, when K of them need attention
  by 13.4, `, K need(s) a look: lk results`; the actor with the oldest task first. A task
  in review has no row of its own, and a landed task is never listed. Per registered lane
  with a journal, `run <lane>: <phase> <id>`. `lk status` alone adds, per lane of this machine
  where a bundle runs (7.3), `run <lane>: ` and the `activity` of the lane's `.bundle.json`,
  for example `run a: bundle gate 2/4: <ids>`. In **Lanes and hosts** that lane's row then
  names the `activity` and its age where a lane names its task, with the worker's heartbeat
  after it as for a task (`bundle gate 2/4: <ids> for 40m, heartbeat 2m ago`, or `bundle gate
  2/4: <ids> 40m` for a bundle no worker runs), and not `working, unclaimed`, which a lane
  that bundles would read otherwise (9.6): it holds no claim and has merges in its tree. The
  row names as many of the first three tasks as leave room for the age and the heartbeat in
  the width of the output, `<id> and <k> more`, and `<phase> <n> task(s)` when not one fits. Bare
  `lk`, `--brief`, `--json`, `lk ui` and the status page read only the worker's heartbeat:
  `lk status --json` during a bundle is the store's state, as it is without one;
- **Plans**: the plans with work left, one line each: bar, percent, weights, in-flight
  count, who is waited on (or `N task(s) blocked`) and the plan title when it differs from
  the key. Active first, then by plan priority, then key; the plans with nothing eligible
  and nothing in flight come last, dim. The first 6, then `and N more plan(s): lk plans`.
  An overall line follows, with `landed in 7 days: N` (tasks whose `landed_at` is in the
  last 7 days); then `plans not listed: N done, M dropped, K complete, J with nothing
  planned (lk plans)` with the non-zero counts: plans in state `done` or `dropped`, and
  live plans with all their work landed or with no work. The dashboard shows no forecast:
  `lk plan show` and `lk report` do (9.3, 9.5);
- **Needs you**: the first 5 inbox lines for the machine `user`, with the total;
- under Needs you, one dim line `waiting on others: <who> N (blocks M), ...` (omitted when
  empty): the inbox items whose `waits_on` is not the machine `user` (no `waits_on` counts
  as `unassigned`), grouped by who, where M sums the dependents of the items. The first 5
  groups, by M then N then name;
- **Gaps** (only when `gaps` is configured): `N open: <count> <severity>, ...` in severity
  order, `K not re-verified` when K > 0 and `U unreadable` when U > 0; a dim line `last 14
  days: A opened, C closed` when the trend is known (12.5); then the blocking gaps, `<id>
  <first sentence>`, the first 5 and `and N more blocking`. With no open gaps: `no open
  gaps`;
- **Next up**: the first 3 eligible tasks, each with its `tier` when set and, when `run` is
  configured and the runner has no model for it, `not startable by the runner: no model
  for tier <t>` (8.1);
- **Hosts** (only when the store has machine profiles): one line per host with a profile, idle
  ones included, in name order: `<host>  <state>  <detail>  <heartbeat>` (10.7);
- **Lanes and hosts** (last): per machine, then per actor `<machine>:<lane>`, computed from
  `claimed_by`, `claimed_at`, `review_at` and `landed_at` and the lane activity records
  (8.10); see 9.6.

**Hints.** At most three, from fixed rules, in this order:

1. `N in review are merged: lk reconcile --apply`: N tasks in review have the verdict
   `merged` (7.2) against `origin/<landBranch>` and `origin/<integrationBranch>`;
2. `N question(s) wait on you: lk ui`: the inbox of the machine `user` holds N items;
3. `<keys> changed in the last day (<commit subject>): lk config get <key>`: the newest
   store commit of the last 24 hours that changed `gate` or `precheck` in
   `config/project.json`, by `lk config set` or by hand;
4. `<key> <branch> is not on origin: name a branch that exists in lanekit.json`, once per
   configured `landBranch` or `integrationBranch` without a remote-tracking ref; with the
   settings in the store it ends `(lk config set <key> <branch>)`;
5. `only <tier> tasks are eligible (N): start a <tier> session in lane <lane>`: there are
   eligible tasks, every one has a `tier` above the tier of the last session, and
   `<tier>` is the lowest of them with N tasks. The last session's tier is the `--tier`
   of the last `lk claim` or `lk start` on this machine for this project (kept in
   `<LANEKIT_HOME>/state.json`; no hint before the first one). `<lane>` is the first
   registered lane of the project on this machine that holds no claimed task; `in lane
   <lane>` is left out when there is none.

Rules 1 and 4 read the refs of the last fetch in a checkout of the project (the lane, the
project root or a registered lane) and fetch nothing; without a checkout they give no hint.

`lk status --brief` prints the same model in a few lines for an agent, each at most 160
characters and the whole under 2 KB: the header; inside a lane `lane <name> (<kind>):
holding <id> <title>` or `no claimed task`; a pause; `now: N claimed, M in review; needs
you: K; landed in 7 days: L`; `claimed: <actor> <id> <age>; ...` (the first 5, then `and N
more`); `next: <id> [<tier>] <title>` per task of Next up; and the hints. With `--lane` it
prints nothing and exits 0 outside a lane; `--lane` without `--brief` is a usage error.

JSON output (the same for `lk`, `lk status` and `lk status --brief`) keeps the keys
`project`, `paused`, `landAhead`, `runs`, `lane`, `plans`, `inbox` and adds `machine`,
`syncAgeMs`, `working` (the claimed tasks), `review` (`[{ actor, count, attention,
oldestAgeMs, oldestSince }]`), `landed`, `hints`, `overall`, `velocity`, `needsYou`,
`waitingOnOthers` (`[{ who, count, blocks }]`), `gaps` (`null` without a register; else
`{ open, bySeverity, blocking: [{ id, sentence, surface }], notReverified, unreadable,
trend }`), `nextUp` and `progress` per plan. The `inbox` holds up to 10 items and the
total.

### 9.5 Reports

`lk report [--audience team|client] [--format md|html] [--out <file>] [--since <date>]
[--plan <key>]` is a read command. It prints to stdout or to `--out`. `--since` (default 7
days ago) sets the "delivered" window by `landed_at`. Per plan: summary, percent, items
delivered since the date, in progress, next (3), forecast, waiting by who.

- `team` (default): item ids, actors, blockers, stale claims (24 hours) and stale reviews
  (48 hours) under "Needs attention", the Cost of delivered work tables (13.7) and the Lanes
  and hosts table (9.6). Each delivered item with a result also shows its
  `built` entries and the sum of its `checks`.
- `client`: no ids, no lane, machine or actor names, no stamps, no paths, nothing from results. It uses `summary`
  and falls back to the title. Internal plans and internal items are left out of the lists,
  but internal items of a visible plan count in the totals. "Waiting on" lists only
  `waits_on` values other than `user`. The JSON of a client report holds no ids either.
- `html`: one self-contained file with CSS bars, light and dark colours
  (`prefers-color-scheme`), an A4 print layout and escaped text.

- When `gaps` is configured both audiences get a **Gaps** section after the plans. `team`:
  a table of open counts by severity, a line with the not re-verified count and the 14-day
  trend, and the blocking gaps as `<id>: <first sentence> (<surface>)`. `client`: one line
  of counts (`4 open: 1 blocking, ...`) and the blocking gaps as their first sentence only;
  no ids and no paths, in Markdown, HTML and JSON alike. The JSON holds `gaps`.

A footer states how the forecast is computed.

### 9.6 Lanes and hosts

An actor is a `claimed_by` value; the machine is the part before the first `:`. An actor has
a row only while it is a lane of this project registered on this machine (below), has a
heartbeat record (8.10) or holds a `claimed` task. Any other actor that the history of the
store names, such as a lane since removed or a bare machine name, has none: its tasks, its
landings for others and the times they give for `idle since` count for its machine, which is
listed even when it has no row. For each row and, summed, for each machine:

- when the worker has a heartbeat record (8.10) no older than 20 minutes: `<phase> for <time
  since since>, heartbeat <age> ago`; a claimed item that the phase does not name is shown
  before it. A heartbeat older than 20 minutes gives the row below, then `, no heartbeat
  since <UTC date time>`. A worker with a record and no tasks gets a row;
- otherwise (and from the claims alone, as the row of every lane) the current item and its age since `claimed_at`, or `idle since <UTC date time>` when the
  actor holds no `claimed` task (the time of its latest `review_at` or `landed_at`; plain
  `idle` when it has none; a task in `review` is not a claim);
- the tasks landed in the last 7 and 14 days (`landed_at`);
- the median time from `claimed_at` to `review_at` and from `claimed_at` to `landed_at`;
- the share of the landed weight (9.1) of the last 14 days.
- `landed for others 14d <n>`, shown when n > 0: the landed tasks of the last 14 days whose
  last `landed` run record (2.4) names this actor while `claimed_by` names another. A lane
  that gates and lands the reviews of other lanes has no claims of its own, so this is its
  work, and the time of its latest such landing counts for `idle since`. A landing recorded
  by the actor `reconcile` (7.2) is nobody's: it gets no row and no credit, and the task
  counts for `claimed_by`.

- every lane of this project registered in the machine file (1.4) has a row, even without
  claims. Its checkout is probed with `git status --porcelain` and `git rev-list --count HEAD
  --not --remotes`. A lane without a `claimed` task whose tree is dirty or that has commits on
  no remote ref shows `working, unclaimed`; commits on any remote branch are not unpushed. A
  path that does not exist or is not a repository adds `path missing` or `not a repo`, never an
  error. JSON: each actor has `checkout`: `null` (not probed), `clean`, `working`, `missing` or
  `not-a-repo`.

An actor or machine with fewer than three landed tasks with a `landed_at` shows `no history
yet` instead of the counts, medians and share, and a median with fewer than three samples
of its own is `n/a`. A machine's figures pool the tasks of its lanes. The dashboard prints
the section last; the team report has a table `Machine or lane | Now | History` in Markdown
and a list in HTML; JSON holds `lanesAndHosts: { machines: [{ machine, working, history,
landed7, landed14, claimToReview, claimToLanded, share, idleSince, landedForOthers14, actors: [...] }] }`, durations in
milliseconds; a machine's `idleSince` is `null` while one of its actors holds a claim, else
the latest `idle since` time of its actors, with or without a row; each actor adds `activity`: `null` or `{ text, since, heartbeat, heartbeatSec,
ageMs, heartbeatAgeMs, stale }`. The client report has none. No per-task progress percentage is shown anywhere.

### 9.7 Status page

`lk status-page [--out <path>]` (read command) writes a Markdown page into the store,
default `STATUS.md` at its root. `--out` must be a relative `.md` path inside the store and
outside `items/`, `plans/`, `control/`, `activity/` and `counters.json`; anything else is a
usage error. The page holds, in order: `# <project> status`; the line `Generated <UTC time>
by <machine>.`; the land branch line and every paused machine (all `control/*.json`, 8.7);
**Now** (as 9.4: claimed tasks with actor, `claimed_at`, `stale?` and `stacked on`, then
per actor `N in review, oldest since <time>` and how many need a look); **Plans** (as 9.4,
bars as text in backticks, 10 cells, the finished plans and `Landed in 7 days` as list
lines, no forecast); **Needs
<user>** (the inbox digest of 5.1 for the machine `user`, with ids, without the reply
line); **Waiting on others**; **Results of the last 7 days** (the 13.4 classification:
the tasks that need attention with their reasons, then the count that finished cleanly);
**Gaps** when configured; **Next up**; **Lanes and hosts** (9.6, the worker's phase with its
`since` and `heartbeat current`, or the claim and `no heartbeat since <time>`). No colour,
no column padding, every time absolute (UTC), so the page is the same an hour later when
nothing changed.

The page is written in one store commit `status: <path>` when its text differs from the
stored page apart from the `Generated` line; otherwise nothing is written. The runner calls
it at the end of every tick that could sync (8.3), with `STATUS.md`; a failed write is
logged. Runners on several machines write the same page; it differs between them only when
their machine files name different `user`s.

### 9.8 Console

`lk ui` in a terminal is a console with four tabs, and a fifth, Hosts, on a machine whose
machine file names a portfolio (10.6, 10.8). It draws on the alternate screen and
uses no library.

| Tab | Rows | A row that can be marked |
| --- | --- | --- |
| Overview | the dashboard of 9.4, the same lines, 2 columns narrower for the mark | a claimed task, a plan, an item that needs you, a task of "Next up" |
| Plans | every plan in the dashboard's order: key, state, bar, percent, landed and total weight, tasks in flight, title; done and dropped plans dimmed | each plan |
| Inbox | the open questions and `needs-input` tasks whose `waits_on` is `--who` (default the machine's `user`), oldest `created` first, each with its summary and options, the `recommended` option first and marked | each item |
| Lanes | the lanes of the project on this machine: name, kind, `holds <id>`, `free` or why not (6.1; `idle` for a lane that is not a dev lane), path, title of the held task; then the hosts of 9.6 | each lane |
| Hosts | with a portfolio: each host of the portfolio and under it its projects (10.8) | each host and each of its projects |

The first line names the tabs, the current one in brackets, and the number of inbox items.
The last line lists the keys of the current tab; the line above it holds one message.

| Key | Does |
| --- | --- |
| `→` `l` `tab`, `←` `h` `shift+tab` | the next tab, the tab before; they wrap |
| `↑` `k`, `↓` `j`, `g`, `G` | move the mark; the first row, the last row |
| `enter` | the detail of the marked row: an item as `lk show` prints it, a plan as `lk plan show` prints it, a lane with its path, kind, branch, state and the task it holds. `↑↓` `j` `k` scroll a line, `space` and `b` a page, `g` and `G` go to the top and the end, `q`, `esc` or `enter` close it. Long lines wrap |
| `1`-`9` (Inbox) | answers the marked item with that option: the same write as `lk answer <id> <key> [--note]`. An item without options is answered with `lk answer` |
| `n` (Inbox) | a note for the answer; every key goes to the note until `enter` keeps it or `esc` cancels |
| `u`, `d` (Plans, plan detail) | priority: moves the plan one row up or down. Up sets `priority` to one less than the priority of the row above, or, when that row has none, to one more than the largest priority of any plan (50 when no plan has one). Down sets it to one more than the priority of the row below, or removes it when that row has none; a plan without a priority below which no plan has one does not move. The same write as `lk set <key> priority=<n>` |
| `p`, `c`, `o` (Plans, plan detail) | `lk plan pause`, `lk plan resume` (continue), `lk plan reopen` for the plan |
| `x` (Plans, plan detail) | `lk plan drop`, after `y` and `enter` at the prompt |
| `w` (Plans, plan detail) | `lk plan rework --note <text>`: the prompt takes the note, which may be empty |
| `a` (Plans, plan detail) | the prompt takes `add <ref>` or `rm <ref>`: `lk plan after <key> add\|rm <ref>` |
| `n` (Plans) | the prompt takes a title: `lk plan new --draft <title>` |
| `p`, `t` (item detail) | the prompt takes the item's priority, a whole number, or its tier; an empty value removes the key. The same write as `lk set <id> priority=<n>` and `lk set <id> tier=<t>` |
| `p`, `c`, `u`, `d`, `n`, `a`, `x` (Hosts, host or project detail) | see 10.8 |
| `r` | sync now |
| `?` | every key |
| `q`, `ctrl+c` | quit; `q` closes a detail or the key list first |

A prompt shows on the message line; every key goes to it until `enter` ends it or `esc`
cancels. An answer and the keys above are the only things that change the store. Each is
one store commit made by the function the named command uses, with the same commit
subject, and what the command refuses the console refuses with the same words on the
message line. After it the console reads the store again; an open detail shows the item or
plan as it now is. The console offers no key for an item's `paths`, `depends_on` or
`state`, and its item write refuses those three for a claimed item with `<id> is claimed by
<actor>; its <keys> cannot change now`. The console reads the local checkout again every 5 s and
runs `lk sync` in a process of its own every 30 s, so a slow remote never holds a key
back; a failed sync shows its last line as the message. A redraw keeps the mark on the
same item, plan or lane. `--tab` names the tab it opens on.

## 10. Portfolio and priority

### 10.1 Projects on a machine

The workspaces of a host are lk's own state, `workspaces` in `$LANEKIT_HOME/state.json`
(default `~/.local/share/lanekit/state.json`): a list of `{ name, path, priority?, group? }`,
one per project. `path` is the project's main checkout, or its workspace folder when it has
none. `priority` is an integer (default 100, lower is more important), `group` a free label,
names are unique, unknown keys are kept. Every command that names these "the registered
projects" or "the projects of the machine" reads this list.

lk records a workspace when it runs in one (a workspace file, new or old, found the project)
whose project the host does not know yet, with its main checkout as the path; `lk init` and
`lk machine sync` record theirs with their priority and group; `lk lane create` runs in the
workspace and so records it. A known project keeps its entry. The `projects` of an existing
machine file are read and copied into the list, an entry of the file replacing the one of
the same name while the file lists it; removing them from the file then changes nothing.
`lk demo --remove` forgets its project in both.

**Isolation rule.** One store per project, each with its own remote. lanekit never copies
item text between stores. Cross-project views are computed locally and printed locally.

### 10.2 `lk portfolio`

`lk portfolio [--group <g>]` needs no project directory. For each registered project, in
priority order (then name), it loads the config from its path, syncs (unless `--offline`)
and reads that project's own store. It prints progress, the in-flight count, the items
waiting on the user and the next task. For a project with `gaps` configured it also prints
the number of blocking gaps in that project's working tree (JSON `blockingGaps`, `null`
otherwise), and the project's hosts with what each is doing, and a hint when eligible work
has no host that may take it (10.7). A store that cannot be read is listed with the reason.
It never writes a store.

### 10.3 `lk init`

`lk init [--yes] [--machine] [--repo <remote>] [--workspace <dir>] [--project <name>]
[--prefix <PFX>] [--store branch|<remote or path>] [--base <branch>] [--priority <n>]
[--group <label>]` sets a project up on this machine. It runs in a checkout of the project
and takes the URL of `origin` (exit 2 without that remote), or with `--repo` in the folder
that becomes the workspace (exit 1 with neither).

It asks for each value below with the detected one as the default. A flag answers its
question, `--yes` takes every default, and when stdin is not a terminal the answers are its
lines in order, a missing or empty line taking the default.

| Value | Default |
| --- | --- |
| workspace folder | `<checkout>-workspace`; the folder above a checkout named `code`; the current folder with `--repo` |
| project name | the name of the checkout, or of the remote |
| store | `branch`: the branch `lanekit/store` of the project's remote. Else a remote or a path, created as a bare repository when missing, with the branch `main` |
| machine name | asked only when the machine file names none; the short host name |
| id prefix | from the project name: the first four characters, or the initials of its words |
| base branch | the default branch of the remote |
| gate | `<pm> test` when `package.json` has a `test` script that is not the npm placeholder; `none` |
| precheck | `<pm> run lint` when there is a `lint` script; `none` |
| lane setup | `<pm> install` when there is a `package.json`; `none` |
| tasks at once | one per 4 cores and per 8 GB of memory, from 1 to 8 |

`<pm>` is `pnpm`, `yarn` or `bun` when its lockfile exists, else `npm`.

It then clones the remote to `<workspace>/code` unless that checkout exists, writes
the workspace file `<workspace>/lanekit.json`, runs the `store init` logic, writes `config/project.json` and
`config/machines/<machine>.json` (key `lanes`) in one store commit, sets `machine` in the
machine file when it names none, records the workspace with the path `<workspace>/code` (10.1),
and creates the lane `a` at `<workspace>/lanes/a` unless the project has a lane `a`. It
refuses (exit 2) when the workspace file or the old one exists, when the project name is registered, and
when the store already exists; a failure before the store commit removes the workspace
file again.

`--machine` joins a store that exists: it refuses (exit 2) a store without
`config/project.json`, asks nothing about the project settings, writes the machine's
profile only when the store holds none for it, and does the rest as above.

A store on a branch shares the remote with the project: lk clones and fetches only the
store's branch, and a store branch that does not exist yet starts with a history of its own.

### 10.4 Runner priority

With a cap (`maxActiveLanes`) and a registered project, `active` is the machine's claims
across all registered projects. When `active >= cap` the tick waits. When `active + 1 >=
cap`, the tick yields (status `yielded`, log "yielding to <project>") if a project with a
strictly smaller priority number has an eligible task the runner could take and a free
server lane; ties go to the name. Otherwise it starts. A project whose store cannot be read
is neither counted nor yielded to. The decision is a pure function (`decideStart`).

### 10.5 `lk demo`

`lk demo [<dir>] [--remove]` (default `<dir>`: `lanekit-demo` in the current folder) makes a
workspace to try lanekit on. It refuses (exit 2) when `<dir>` is not empty or when the
project `demo` is registered on this machine. It runs the logic of `lk init --yes` (10.3) for
a sample repository, then adds the lane `b`, applies the sample plan `greeter` (11) and puts
its items in the states of a plan in flight (landed, dropped, review, claimed, needs-input,
open, and an open question), with times relative to now.

- `<dir>/.demo/sample.git` is the remote of the sample repository, `<dir>/.demo/store.git` the
  store (branch `main`), `<dir>/code` the checkout and `<dir>/lanes/a` and `<dir>/lanes/b` the
  lanes. The project is named `demo`, with the id prefix `DEMO`.
- The profile of the machine in the demo store gets `lanes: 2`, whatever `lk init` chose for
  the machine: lane `a` holds a task, and `lk start` in lane `b` must still take one.
- It records the workspace (10.1), its lanes being folders of it (6.1), and writes the store checkout
  under the lanekit home, like `lk init`; `lk demo --remove [<dir>]` deletes `<dir>` (which
  must hold `.demo/`; default: the folder of the registered demo), the store checkout, and
  the lanes and project it registered.

`npm run docs:samples` runs `lk demo` in a temporary folder, with its own machine file named
`laptop`, and rewrites each block between `<!-- sample:<name> -->` and `<!-- /sample -->` in
`README.md` and `docs/*.md` with the output of the sample's command (`overview`: `lk`, `next`:
`lk next`, `plans`: `lk plans`, `inbox`: `lk inbox`), with the clock and the sync age
normalised. `test/docs.test.mjs` fails when a block differs from a fresh run.

`npm run docs:commands` writes `docs/commands.md` from the `usage` and `summary` of every
command (5), in fixed groups; a command no group names is listed under "More commands".
`test/docs.test.mjs` fails when the file differs from a fresh run, when a relative link or
heading anchor of a page under `docs/` leads nowhere, when a page names an `lk` command that
does not exist, when `docs/index.md` does not link a page, and when the pages hold more than
five Mermaid diagrams. `test/readme.test.mjs` checks the links and command names of
`README.md` the same way, that it links `docs/index.md` and `docs/commands.md`, holds the
`overview` sample and stays under 10 KB.

### 10.6 Portfolio repository

A portfolio is a git repository of its own, private to one owner or organisation, holding
one file, `portfolio.json`. It names repositories, stores and hosts and holds no item text
(10.1). A machine uses the portfolio its machine file names (1.4) and keeps a checkout in
`<home>/portfolio`, which is never edited by hand: a read puts it at the remote branch, a
change is one pushed commit, retried three times on a race.

```json
{
  "projects": [
    { "name": "demo", "repository": "<remote>", "store": { "remote": "<remote>", "branch": "main" }, "priority": 10, "group": "web" }
  ],
  "hosts": {
    "laptop": { "projects": { "demo": { "lanes": 2, "kind": "dev", "priority": 5 } }, "paused": { "until": null, "reason": "away" } }
  }
}
```

| Key | Rule |
| --- | --- |
| `projects[].name`, `.repository` | required; the name is unique and a plain file name |
| `projects[].store` | `{ remote?, branch? }`. Without `remote`: the repository, branch `lanekit/store`; with it, branch default `main` |
| `projects[].priority`, `.group` | as in 10.1; one order for the whole portfolio |
| `hosts.<name>` | a machine name (1.4); `projects` maps each project the host works to its settings |
| `hosts.<name>.projects.<p>.lanes` | positive integer, default 1: the lanes `lk machine sync` keeps for the project, and the most tasks the host's worker holds claimed in it at once |
| `hosts.<name>.projects.<p>.kind` | `dev` (default) or `server`: the kind of a lane that is created |
| `hosts.<name>.projects.<p>.priority` | the host's own priority for the project; replaces the portfolio's on that host |
| `hosts.<name>.projects.<p>.paused` | `{ until: <ISO> or null, reason }`: the host leaves that project alone while it is in force; the host's other projects are not touched; absent when not paused |
| `hosts.<name>.paused` | `{ until: <ISO> or null, reason }`; absent when not paused (8.7) |

An unknown key, a host project that `projects` does not list and a value of the wrong type
are usage errors, also when a change is written.

**A host works a project only when both sides agree**: the portfolio assigns the host to it,
and the project's store has a profile for the host (1.4). On a machine with a portfolio the
worker (`lk run`) fetches the portfolio at every check and, with no `lk machine sync` in
between: rests while the host is paused; leaves a project with the note `<project>: the
portfolio does not assign <project> to <machine>`, `<project>: the store of <project> has
no profile for <machine>` or, while the host's own pause of the project is in force,
`<project>: <project> is paused on <machine>: <reason>`; orders projects by the priority the portfolio gives this host; and
takes no new task in a project while the host holds `lanes` claims there. When the fetch
fails the last checkout applies. A portfolio that cannot be read, or that does not name the
host, stops every project with that note. A machine without a portfolio works as before.

`lk machine sync [--portfolio <remote>] [--branch <branch>] [--root <dir>] [--name <machine>]`
needs no project. The first run needs `--portfolio`; the machine file then holds it. `--name`
names a machine that has no name yet (default the short host name); a machine keeps its name
(exit 2). A host the portfolio does not name exits 2 and writes nothing. For each project the
portfolio assigns to the host, in the host's priority order, it

1. uses the workspace the host knows already (10.1), or makes `<root>/<name>` with a
   clone of the repository as `code/` and the workspace file `lanekit.json` naming the
   store (unless that folder has a workspace file, old or new);
2. syncs the store, and skips the project when the store holds no settings or no profile for
   this host, saying which command adds it;
3. records the project's workspace (10.1): name, path, the host's priority, group, also
   replacing the entry of a machine file that still lists the project;
4. creates lanes (`a`, `b`, ...) of the given kind until the project has `lanes` of them, as
   `lk lane create` does. It never removes a lane.

Of the portfolio's projects the host then keeps the ready ones and no other; a
project the portfolio does not name stays as it is, and a workspace that is no longer
assigned stays on disk. It prints one line per project and exits 2 when a project was
skipped. JSON: `{ machine, portfolio, root, projects: [{ name, path, lanes, created }],
skipped: [{ name, why }], left }`. Running it again changes nothing.

### 10.7 Fleet view

The hosts of a project are the hosts its portfolio assigns to it (10.6) or, on a machine
without a portfolio, every host its store has a profile for (`config/machines/<host>.json`,
1.4). Each gets one row from the store: the claims whose actor starts with `<host>:` and the
heartbeat records `activity/<host>/*.json` (8.10).

| State | When, first match |
| --- | --- |
| `no profile` | the portfolio assigns the host and the store has no profile for it |
| `paused` | the portfolio pauses the host or the host in this project (10.6), else its `control/<host>.json` pauses it (8.7) |
| `no heartbeat` | the host has heartbeat records and the newest is older than 20 minutes |
| `working` | the host holds a claim, or a fresh record names a phase other than `idle` and `paused` |
| `idle` | otherwise, also for a host that never wrote a record |

A row line is `<host>  <state>  <detail>  <heartbeat>`: `working` names the task and its age
(`+n` for further claims) or the phase; `idle` the time since the host's last review or
landing (`for 5h`), when known, also one of an actor without a row (9.6); `paused` the reason; the heartbeat reads `heartbeat 2m ago`,
`no heartbeat since <UTC time>` or `no heartbeat`. JSON per host: `{ host, state, current,
claims, activity, heartbeat, heartbeatAgeMs, idleSince, idleMs, paused }`.

`lk portfolio` prints the rows under their project, in the order of the projects, and a hint
`<n> eligible tasks no assigned host may take: <id> (<why>), ...` (the first three, then `and
<n> more`) for the eligible tasks (3) that every assigned host refuses: its profile does not
take the task's tier or role, does not provide a need (`needs <word>`, 3), or the host has no
profile (`no profile for <host>`). A portfolio that assigns the project to no host gives
`no host assigned`; a project without a portfolio and without profiles gives no hint. JSON
per project: `hosts` and `stuck: [{ id, title, why: [{ host, why }] }]`. The dashboard (9.4)
and the console Overview list every host the store has a profile for under **Hosts**. The
portfolio checkout is read as it is on the dashboard and fetched by `lk portfolio` unless
`--offline`.

### 10.8 Hosts from the command line and the console

Every command below needs a machine file that names a portfolio (exit 1 otherwise), needs
no project, and changes the portfolio in one commit made by `openPortfolio(...).write` (10.6):
it fetches, changes `portfolio.json`, checks it, commits and pushes, retried three times. A
change that leaves the file as it is makes no commit. What the portfolio refuses exits 2.

| Command | Does | Commit |
| --- | --- | --- |
| `lk host list [--project <p>]` | One row per host of the portfolio: `<host>  <state>  <detail>  <heartbeat>` as in 10.7, with its projects under it in the order the host works them: `<project>  priority <n>  <k> lane(s)  <kind>` and the host's state in that project. `*` after the priority marks the host's own (10.6). `--project` keeps the hosts that work that project. Fetches the portfolio and the stores unless `--offline`. JSON `{ hosts: [{ host, state, current, claims, activity, heartbeat, heartbeatAgeMs, idleMs, paused, projects: [{ project, priority, ownPriority, portfolioPriority, lanes, kind, state, paused }] }] }` | none |
| `lk host pause <host> [--until <ISO>] [--reason <text>]`, `lk host resume <host>` | The same function as `lk pause --machine <host>` and `lk resume --machine <host>` (8.7): the host for all its projects | `pause(<host>): <reason>`, `resume(<host>)` |
| `lk host pause <host> --project <p> [--until <ISO>] [--reason <text>]`, `lk host resume <host> --project <p>` | Sets or removes `hosts.<host>.projects.<p>.paused`; the host must work the project. Here `--project` is a project name of the portfolio, not a directory | `pause(<host>/<p>): <reason>`, `resume(<host>/<p>)` |
| `lk host assign <host> --project <p> [--lanes <n>] [--kind dev\|server]` | Adds `<p>` to the host's projects (`lanes` default 1). The host and the project must exist and the host must not work it already | `assign(<host>): <p>` |
| `lk host unassign <host> --project <p>` | Removes it, with its own priority, pause and lanes | `unassign(<host>): <p>` |
| `lk host lanes <host> <n> --project <p>` | Sets `lanes` (a whole number of 1 or more). It may not be more than the lanes the host is known to have for the project: for this machine the worker lanes of its machine file; for another host the lanes it keeps a heartbeat record for (8.10) in the project's store, when this machine has that store. Where nothing tells, the value is taken | `lanes(<host>/<p>): <n>` |
| `lk project priority <project> <n> [--host <host>]` | Sets the project's `priority`, or with `--host` that host's own priority for it (`none` removes it; the host must work the project) | `priority(<project>): <n>`, `priority(<host>/<project>): <n>` |

A host's state in `lk host list` is the first match of: `paused` when the portfolio pauses
the host, or pauses it in every project it works; `working` when it is working in a project
this machine has a store for; `no heartbeat` when such a project shows a heartbeat that went
quiet and none is fresh; `no profile` when the host has no profile in any of those; `unknown`
when this machine has no store of the host's projects; else `idle`.

The Hosts tab lists the hosts alphabetically and under each its projects, as `lk host list`
prints them, with the host's own priority marked `*` and a line saying so below the rows.
The mark rests on a host or a project; `enter` shows its detail. The keys act on the marked
row and on the open detail, each through the function of the command above, with its commit
subject and its refusals:

| Key | Does |
| --- | --- |
| `p` | host row: `lk host pause <host>`; project row: `lk host pause <host> --project <p>`; the prompt takes the reason, which may be empty |
| `c` | host row: `lk host resume <host>`; project row: `lk host resume <host> --project <p>` |
| `u`, `d` | project row: moves it one row up or down in the host's order by setting the host's own priority: `lk project priority <p> <n> --host <host>`, with `n` the least change that puts it one row beyond its neighbour (the neighbour's priority one less or one more, else equal when the project name decides). When no `n` does it, the message says so and nothing is written |
| `n` | project row: `lk host lanes <host> <n> --project <p>`; the prompt takes the number |
| `a` | host or project row: `lk host assign <host> --project <p> [--lanes <n>]`; the prompt takes `<project> [lanes]` |
| `x` | project row: `lk host unassign <host> --project <p>`, after `y` and `enter` at the prompt |

The tab reads the local checkouts of the portfolio and the stores every 5 s; the background
sync of 9.8 runs `lk host list` after `lk sync` when a portfolio is configured, so that both
are fetched. `lk ui --tab hosts` prints the rows without a terminal and needs a portfolio
(exit 1 without one). A portfolio that cannot be read shows its reason as the only row.

## 11. Plan documents

A plan document is an ordinary Markdown file, kept anywhere (usually in the project repo),
that describes one plan and its work breakdown. `lk plan apply` turns it into the plan file
and item files of the store (see 1.1, 2.2). Plan commands read and write only the store and
the document.

### 11.1 Document

The file starts with a frontmatter block (2.1) whose keys are:

| Key | Rule |
| --- | --- |
| `key` | required; a lowercase slug; the plan id |
| `title` | required, non-empty |
| `summary`, `priority`, `exit`, `internal` | optional single values, as in 2.2 |
| `phases` | optional list; a bare scalar is a list of one |

Any other key is an error. The body is Markdown. It holds exactly one block whose opening
line is the three characters `` ``` `` followed by `lanekit`, and which ends at the next
line made only of three or more backticks. A fence with another info string, or with more
than three backticks, is skipped as a unit: a `lanekit` line inside it is text. Zero blocks,
two blocks and a block that is not closed are errors. The body without the block is the
plan's prose: the block and one blank line directly before it are removed.

### 11.2 Block grammar

The block is lines. A line that is empty or holds only whitespace ends a stanza; further
blank lines are ignored. A stanza is:

```
<kind>: <handle>[ = <id>]
<field>: <value>
...
```

- `kind` is `task` or `question`. `handle` matches `[a-z0-9]+(-[a-z0-9]+)*` and is unique
  in the document. `id` is the item id, `<idPrefix>-<4+ digits>`; lanekit writes it (11.4).
- Each further line is `field: value`, parsed by the item frontmatter grammar (2.1): a
  bare scalar, a quoted string or an inline list. A field appears at most once.
- Fields of a `task`: `title`, `phase`, `depends`, `waits_on`, `lane`, `stamp`, `paths`,
  `needs`, `closes`, `exit`, `estimate`, `priority`, `summary`, `internal`. Fields of a `question`:
  `title`, `phase`, `depends`, `waits_on`, `options`, `recommended`, `summary`, `internal`.
  `depends`, `paths`, `needs`, `closes` and `options` are lists (a bare scalar is a list of one);
  every other field is a single value. `options` and `recommended` follow 2.6; a defect in
  them is reported on their line.
  `depends` becomes `depends_on` and names handles of this document or existing item or gap
  ids.
- An unknown field, a field that does not belong to the kind, a duplicate field, a line
  that is not `key: value`, an unterminated quote or list, and a stanza that does not
  start with `task:` or `question:` are errors.

Every grammar error is reported as `<file>:<line>: <message>`, all of them in one run.

### 11.3 Checks

`lk plan check <file>` and `lk plan apply <file>` run the same checks against the store
state; check writes nothing. Only when the grammar is clean do the checks below run. The
first group are errors and stop the later ones; messages are `<file>:<line>: <message>`.

1. A handle used twice; an id that is badly formed, used twice, not in the store, of
   another kind than its stanza, or whose item belongs to another plan.
2. A `depends` entry that is neither a handle of the document nor an existing item or gap
   id. A `title` that is empty or missing.
3. A task without `exit`. This is an error for a task without an id and for a task whose
   stored item has an `exit`; for an existing item that has none it is a warning, so a plan
   exported from the store (11.5) stays valid.
4. A `phase` that is not in `phases`, when `phases` is not empty.
5. When `gaps` is configured: a `closes` entry that names no gap, or a gap already closed.

Then every defect `lk check` (2.5) finds in the plan and in the items that apply would
create or change, with ids written as handles. A dependency cycle is named, for example
`dependency cycle: reader-csv -> report-page -> reader-csv`. Defects of items the document
does not change are not reported.

When `serialPaths` is set, two tasks of the document on one serial path (3) that are not
connected by a chain of `depends` in either direction are an error: `tasks <a> and <b> are
both on the serial path <path> and have no dependency between them`.

Warnings, which keep exit code 0: two tasks whose `paths` overlap and that are not connected
by a chain of `depends` in either direction (`they cannot run in parallel`); an existing task
without `exit` (item 3); a `needs` word that no machine profile of the store provides
(`<handle> needs <word>, which no machine profile provides`). A `needs` word that is not a
lowercase word is an error.

Exit code 1 when there is an error, else 0. Without an error, the output then has the waves
of the document (11.6), labelled by handle. The JSON is `{ ok, errors, warnings, waves }`,
`waves` being `null` when there is an error.

### 11.4 Apply

`lk plan apply <file> [--dry-run] [--drop-dependency <id>]...` checks, then changes the store in one commit.

- **Identity.** An entry with an id is matched to that item. An entry without one is new:
  ids are allocated from `counters.json` in document order, bumped in the same commit.
  A new item records its stanza handle in `handle`. An entry without an id whose handle
  equals the `handle` of an item of the same plan and kind is that item (no duplicate is
  created; the output says `linked <handle> to <id> by its recorded handle`). The document is
  rewritten so that each such header line gets ` = <id>` appended and no other byte changes.
  The rewritten text is first written to `<file>.lanekit-tmp` inside the store write, so a
  failure there changes nothing. After the push it is renamed over the document. If the
  rename fails, apply exits 1, prints `<handle> = <id>` for every new item and the path of the
  rewritten document, and applying again links the items by handle.
- **Dependencies outside the document.** For an existing item, the ids in `depends_on` that
  are not the id of an entry of the document and that `depends` does not list are kept, and
  printed as `kept: <id> depends on <dep>, which is not part of the document`. This protects
  questions added with `lk ask --blocks`. `--drop-dependency <id>` (repeatable) removes that
  id from the items that carry it; it is an error when an entry lists the id in `depends`,
  and a warning when no item carries it. A dependency on an entry of the document that the
  entry no longer lists is removed, as before. JSON gains `relinked` and `kept`.
- **Plan.** A new plan has state `proposed` and `created` today. The plan's `title`,
  `summary`, `priority`, `phases`, `exit`, `internal` and body follow the document; its other
  keys (state, `depends_on`, ...) are untouched.
- **Items.** A new item has state `open`, `plan` set to the key and `created` today. For an
  existing item the document owns `title`, `plan`, `phase`, `depends_on`, `waits_on`, `lane`,
  `stamp`, `paths`, `needs`, `closes`, `exit`, `estimate`, `priority`, `summary` and `internal`, and
  for a question also `options` and `recommended`: a field the entry omits is removed. The
  options `lk block` sets on a task are not the document's, and `answer_option` is the
  workflow's. The workflow owns `id`, `kind`, `state`, `claimed_by`,
  `claimed_at`, `landed_at`, `answered_at`, `stacked_on`, `created` and the body; apply never
  writes them for an existing item, and nothing is said when the store differs from what a
  person might expect there. An existing item without a plan is adopted.
- **Output.** One line per change: `<id> <field>: <old> -> <new>` (strings quoted, lists as
  `[a, b]`, an absent value as `(none)`), `<plan> body: changed`, `new <kind> <handle>:
  "<title>"`. Then the removed items, the warnings and a summary line. JSON:
  `{ dryRun, changes, created, removed, warnings }`.
- **No-op.** Only changed records are written. A document equal to the store gives
  `no changes` and no commit. Differences in trailing newlines of the prose are not changes.
- **Removed.** An item of the store with `plan: <key>`, not `dropped`, that no entry names
  is printed as `removed from the plan: <id> "<title>" (<state>)`, with `to drop it run: lk
  set <id> state=dropped` unless it is already landed or answered. Apply never deletes,
  drops or edits such an item.
- **`--dry-run`** prints the same output, ends with `dry run: nothing written`, and changes
  neither the store nor the file. A dry run reads the synced store; `--offline` is refused
  for apply, as for every write.
- The commit message is `plan(<key>): apply <N> new, <M> changed`. If the push is rejected
  the whole computation, ids included, is repeated on the new state.

### 11.5 Show and export

`lk plan show <key> [--format md]` prints the plan with live state: the plan line with state,
bar, percent and forecast; per phase (in `phases` order, then items without a known phase) a
bar, percent and forecast (9.3) and each task and question as `<id> <state> [(<holder>)]
<title> [waits on <unresolved dependencies and waits_on>]`. The holder is `claimed_by` of a
claimed or review task. `--format md` prints the same as a Markdown document: a heading, a
status line, one heading per phase and a list. Both end with the waves (11.6) of the plan's
items, labelled by id; in Markdown a `## Waves` section with one list entry per wave, `Wave
<n> [(gated by <ids>)]: <groups joined by "; ">`. JSON: `{ key, title, state, percent,
forecast, phases: [{ phase, percent, bar, forecast, items }], waves }`.

`lk plan export <key> [--out <file>]` writes a document for a plan of the store to stdout
or to `--out`. Front matter keys appear in the order of 11.1 when set; the prose is the
plan body; the block lists every item of the plan by id number. Handles are
`<kind>-<number>` (`task-42`); a dependency on an item of the plan is written as its handle,
any other as the id. Fields appear in the order of 11.2, only those valid for the stanza's
kind. Applying an exported document
changes nothing.

### 11.6 Waves

The waves say which tasks can run at the same time. They are computed by a pure function
from the items, the view `lk plan check` would apply or the store for `lk plan show`; only
tasks and questions that are neither resolved nor `dropped` take part.

- The level of a task is one more than the highest level among its dependencies; the level
  of a question is the highest level among its dependencies, so a question takes no wave of
  its own. A dependency that is resolved, or not part of the plan, has level 0. Wave `n`
  holds the tasks of the `n`-th smallest level, so wave 1 holds the tasks without an
  unresolved dependency inside the plan.
- Inside a wave, two tasks whose `paths` overlap (3) are connected, also through a third
  task; each connected group of two or more is a chain, in document order (plan check) or
  id order (plan show), that must run one after another. The other tasks are independent.
  A task without `paths` overlaps nothing.
- A wave is gated by the open questions of the plan its tasks depend on directly, and by
  each unresolved dependency outside the plan (an item of another plan, a question added
  with `lk ask --blocks`, an open gap).
- `lk plan check` refuses cycles before this runs. On the store, the tasks of a cycle and
  those that depend on them are not placed and are named instead.

Text: a legend line, then per wave `wave <n>[, gated by <labels>]` and one indented line per
independent task and per chain (`a -> b -> c`); `waves: no task left to run` when there is
none. JSON: `{ waves: [{ wave, independent, chains, gates }], cycle }`; each task or gate is
`{ id, handle, kind, title }`, `id` being `null` for an entry that has no id yet.

## 12. Gaps

A gap is a known shortcoming recorded next to the code it concerns, in the project repo.
These commands work in the checkout (1.3): inside a lane, that lane, with or without a
`lanekit.json`. They read and write its working tree and never commit: the gap file belongs
to the change being made. `new` also writes the store. At a workspace root without a main
checkout, `new` and `close` refuse (exit 1) with `lk gap <verb> runs inside a registered
lane; the free lane is <path>` and `verify` with a usage error, while `list`, `show` and
`check` read the register as 12.5 says.

### 12.1 Configuration

`gaps` in `lanekit.json`:

| Key | Rule |
| --- | --- |
| `dir` | required; where open gap files live, relative to the top of the checkout (1.3). Closed ones are in `<dir>/closed/` |
| `prefix` | required; ids match `^<prefix>-\d+$`, with or without zero padding |
| `severities` | list of distinct lowercase names, the first the most severe; default `["blocking", "deferred", "watch"]` |
| `blocking` | the severities that count as blocking, each in `severities`; default `["blocking"]` when that is a severity, else none |
| `limits` | object: section to maximum characters. Sections: `gap`, `safeToDoAnyway`, `closedBy`, `whatProvedIt`, `detail`. No limit by default |
| `staleDays` | integer >= 1, default 60: an open gap whose `verified` is older is `not re-verified` |
| `tags` | optional list of allowed surface tags; absent: any tag is allowed |
| `surfaceMustExist` | `true` or `false` (default): a surface path of an open gap that does not exist in the working tree is an error instead of a warning |
| `surfaceNotIgnored` | `true` or `false` (default): a surface path of an open gap that git ignores is an error |
| `idMinDigits` | optional integer >= 1: the number in a gap's file name has at least this many digits |
| `closedRequires` | optional list of section names (from 12.2) that a closed gap must have; default none |
| `strictFiles` | `true` or `false` (default): every file in `dir` and `dir/closed` must be a gap file or named in `allow` |
| `allow` | list of file names, only with `strictFiles`; default `["README.md"]`. Matched exactly |

The five rules are off by default; with all of them off the checks are the ones in 12.3.
An unknown key in `gaps` or `gaps.limits` is an error, and so is `allow` without
`strictFiles`. Without `gaps`, no command or view
mentions gaps, and `lk gap ...` fails with a message that says how to configure it.

### 12.2 File format

```
---
id: GAP-0007
sev: deferred
surface: [src/parser/, decision:client, "*.test.js"]
verified: 2026-11-18
---

## Gap
## Safe to do anyway
## Closed by
## Detail
```

The frontmatter follows 2.1. Keys of an open gap: `id` (the file name without `.md`), `sev`
(one of `severities`), `surface` (a non-empty list), `verified` (an ISO date, not in the
future). A closed gap has `id` and `closed` (an ISO date, not in the future); `sev`,
`surface` and `verified` are optional and validated when present. No other key is allowed.

A surface token is a repo-relative path (a file, or a directory with or without a trailing
`/`), a glob in which `*` matches any characters including `/`, or a tag: a token with a
`:` and no `/`, such as `decision:client`. A token has no whitespace; quote a token that
contains `,` or `]`.

Sections are `## Gap`, `## Safe to do anyway`, `## Closed by` (open gaps; required, in this
order or any), `## What proved it` (closed gaps only; optional) and `## Detail` (optional,
always last: everything after it, including further `##` lines, is its text). Text before
the first section must be blank. A section appears once and is not empty. Sections other
than `Detail` are summaries: their lines are joined with spaces before a limit is applied.
The first sentence of `Gap` (up to the first `.`, `!` or `?` followed by white space or the
end) is the gap's one-line description.

The directory is the state. A closed gap needs a `Gap` section; the other sections are
optional there, so gaps closed before the register was split into files are valid with
only `id`, `closed`, `Gap`, `What proved it` and `Detail`.

### 12.3 `lk gap check`

Reads every `<prefix>-<n>.md` in `dir` and `dir/closed`. A `.md` file there that does not
match, other than `README.md`, is an error. Errors, as `<file>:<line>: <message>`: front
matter that does not parse; a missing or unknown key; a list where a single value belongs
and the reverse for `surface`; an `id` that differs from the file name; a severity outside
`severities`; a bad or future date; an empty `surface`; a token with whitespace; a tag
outside `gaps.tags`; a missing, empty, unknown or repeated section; an open gap with a
`closed` key or a `What proved it` section; a closed gap without `closed`; a section over its
`limits` entry; two files with the same number (`GAP-7` and `GAP-0007` collide), reported as
`both open and closed` when one is open and one closed. Warnings, which keep exit code 0: a
surface path that does not exist in the working tree (not for tags, globs or closed gaps); an
open gap not re-verified for more than `staleDays`; a section that starts with `TODO:`, the
placeholder `lk gap new` writes.

The optional rules of 12.1 add errors. `surfaceMustExist`: the missing surface path warning
above becomes an error (tags, globs and closed gaps stay exempt). `surfaceNotIgnored`: each
surface path of an open gap that is not a tag or glob is passed to `git check-ignore` in
the project directory, once for the register; a path it prints is `ignored by git, so CI
cannot see it`. Tracked files are never reported, as `check-ignore` skips them. When
`check-ignore` itself fails, for example outside a git repository, that is one error on
`dir`. `idMinDigits`: a file, open or closed, whose number has fewer digits. `closedRequires`:
a closed gap without one of the named sections (an empty one is already an error).
`strictFiles` replaces the `.md` rule above: any file in `dir` or `dir/closed`, of any
extension, that is not a gap file and not in `allow` is an error, so `readme.md` is one
unless listed. Subdirectories other than `closed` are not read.

Exit code 1 when there is an error. Output ends with
`ok: N open and M closed gaps, W warning(s)` or `checked ...: E error(s), W warning(s)`.
JSON: `{ ok, open, closed, errors, warnings }`, each entry `{ level, file, line, msg }`.

### 12.4 Commands

- `lk gap new --sev <s> --surface a,b --title <text> [--safe <text>] [--closed-by <text>]`.
  Validates the input and the resulting file first, with the rules of 12.3 including the
  optional ones, so a surface path that `surfaceMustExist` or `surfaceNotIgnored` rejects
  reserves no id. Then, in one store commit that is pushed before the gap file exists, sets
  `counters.json[<prefix>]` to the next number: `max(counter, highest id in the register,
  open and closed) + 1`. Two lanes or machines therefore never get the same id. The number
  is padded to the width of the highest existing id (4 for an empty register), and to at
  least `idMinDigits` digits. The file `<dir>/<id>.md` is created, never overwritten, with
  `verified` today; a missing `--safe` or `--closed-by` gets `TODO: ...` placeholder text.
  Prints the path, warnings (such as a surface path that does not exist) and a reminder that
  the file is not committed. A failure after the commit leaves the id unused.
- `lk gap list [<path>...] [--sev <s>] [--all]`. Open gaps whose `surface` overlaps any
  path; with no path, all. A path is relative to the working directory and must be inside
  the checkout (at a workspace root without one, it is a path from the top of the
  repository); a tag is passed as it is. Rules: a path token overlaps a path when they are
  equal or one contains the other on a segment boundary (the rule for item `paths`, 3); a
  glob matches a path it matches whole, or a directory that contains the glob's literal
  directory prefix; a tag token matches a tag query by prefix and no path query. Output is
  sorted by severity rank, then number: `<id>  <sev>  <first sentence>` and below it, dimmed,
  `  safe: <Safe to do anyway>`. `--all` adds closed gaps after the open ones, as `<id>
  closed <date>  <sentence>`. JSON: a list of `{ id, status, sev, surface, verified, gap,
  safe, path }`.
- `lk gap show <id>` prints the file. JSON: `{ id, status, path, fm, sections }`.
- `lk gap verify <id>` sets `verified` to today, editing only that line. Closed gaps are
  refused (exit 2).
- `lk gap close <id> [--note <text>]` writes `<dir>/closed/<id>.md` and removes the open
  file. The text is the old file with `closed: <today>` added as the last key and, when
  `--note` is given, a `## What proved it` section before `## Detail` (or at the end).
  Refused (exit 2) for a gap that is closed or already has closing data. With
  `closedRequires`: a missing `--note` is a usage error (exit 1) when `What proved it` is
  required, and a gap that lacks another required section is refused (exit 2) and left in
  place.

### 12.5 Integration

- **Dashboard, report, portfolio, check, done/land/accept:** see 9.4, 9.5, 10.2, 2.5 and 7.
  The numbers use the open gap files only; a file that does not parse is counted as
  `unreadable` and skipped.
- **Where the register is read.** The dashboard, the reports, the portfolio and `lk gap list`
  read the register from `origin/<landBranch>` as last fetched, with `git ls-tree` and one
  `git cat-file --batch`, never from the working tree: a lane that is behind, on another
  branch or half way through an edit shows the same gaps as every other. Without a
  `landBranch`, or when the checkout has no `origin/<landBranch>`, the working tree is read.
  `lk gap show`, `verify`, `close`, `new` and `check`, `lk brief` and the gap ids that
  `closes` and `depends_on` are checked against keep reading and editing the working tree
  of the checkout. The runner's idle work (8.12) reads `origin/<landBranch>` like the views.
  **Without a checkout** (a workspace root without a main checkout, 1.3) every read uses
  `origin/<landBranch>` in the first lane of the project, in the order of the machine file,
  that has it, and `lk gap check` then tests whether a surface path exists in that tree.
  When no lane has it, `lk gap list`, `show` and `check` are a usage error that says to run
  them inside a lane, and the views show no gaps.
- **Trend.** Opened and closed counts for the last 14 days come from
  `git log --since=<14 days ago> --diff-filter=A --name-only --no-renames --relative -- <dir>`
  run in the checkout the register is read in: a gap file added directly under `dir` is opened, one added
  under `dir/closed` is closed (a moved file is an addition there). Each file counts once.
  There is no stored state. If the directory is not in a git repository, the repository is
  shallow or `git log` fails, the trend is `null` and nothing is printed. Uncommitted gap
  files are not counted. When the register is read from `origin/<landBranch>` the log is of
  that ref, so unpushed commits are not counted either.

## 13. Agents

The agent-facing layer: structured stamps (1.3, 2.2, 8.1), the structured result (13.1),
the brief (13.2) and the agent guide (13.3). Every view is computed from files on disk.

### 13.1 Structured result

`lk done <id> --result-file <path>` (and the runner, when the agent wrote its result file,
8.4) records what an agent did. The file uses the line grammar of 2.1: one `section: value`
per line, a value being a bare scalar, a quoted string or an inline list. Blank lines are
ignored. A section may repeat; each line, or each element of an inline list, is one entry.

| Section | Entry |
| --- | --- |
| `built` | what was built |
| `checks` | `<name>: <passed>/<total>` or `<name>: <passed>/<total>, <n> skipped`; `passed` plus `skipped` may not exceed `total`; without a count nothing was skipped (`, 0 skipped` is read as none) |
| `proven` | `<guard> -> <what was broken and seen red>` (free text) |
| `gaps` | a gap id, filed or closed |
| `questions` | the question text; a `blocks: <id>` and a `waits_on: <name>` line directly after one `questions` line belong to it |
| `attack` | what a reviewer should attack first |
| `unverified` | what was not verified |
| `verdict` | a reviewer's verdict: `pass`, `fix` or `block`; at most once |
| `findings` | a reviewer's finding |

A line outside this grammar (an unknown section, text that is not `key: value`) is kept as a
note, its runs of whitespace made one space: stored as `notes: <text>` under `## Result`, in
order. `lk done` prints `warning: <file>: N line(s) outside the result grammar kept as notes
(lines 2, 5)`: the numbers of those lines (`(line 2)` for one; the first ten and `and M more`
for more), so a near miss such as `check: unit: 1/4` can be found. A `notes: <text>` line is
a note as well, stored without a second prefix and without a warning, so a stored result
given again as a result file is stored the same. It follows the line grammar: an inline list
is one note per element, an empty list adds nothing, a `notes:` line without text is an
error, and a malformed one is a line outside the grammar; only `notes:` in lower case at the
start of the line is one. The notes hold up to
4000 characters in all, counting their text and one line break between two notes; the rest
is cut, in the middle of a line or between two lines, and neither whitespace nor half of a
surrogate pair is left at the end. `lk done` then also prints `warning: <file>: the notes are
cut to 4000 characters (M given), K of N stored`: K notes are stored, the cut one included,
of the N given in M characters. The warnings are in the JSON `warnings`. A file of notes
alone is valid, and so is a file of `verdict` alone.

A line whose first word is the name of a section, `verdict`, `blocks` or `waits_on`, with a
colon after it and no letter or digit between the two, is never a note: whatever the case of
the name, whatever stands before it that is not a letter of the English alphabet
(whitespace, a list or quote marker, a number, `**`) or is a ticked box (`- [x]`), and
whatever stands between it and the colon. Such a line is an
error unless it starts with the name in lower case and the colon: `  checks: unit: 1/4`,
`Checks: unit: 1/4`, `- checks: unit: 1/4`, `> checks: unit: 1/4`, `checks : unit: 1/4` and
`**Verdict:** block` are errors, reported as `the checks line must start with "checks: " in
lower case, got "- checks: unit: 1/4"` with the line as given (a tab or a character that
cannot be seen is escaped). It is an error too when it is malformed (no space after the
colon, an unterminated list or quote, a bad escape). Only the first word counts:
`The checks: none were run` and `- fixed the parser` are notes. A `checks` entry that does
not parse, a `verdict` that is not one of the three, is a list or is given twice, an empty
entry, a modifier that does not follow a single `questions` line (a note between the two
separates them), an unknown or self-referencing `blocks` target and an empty file are errors
too. An error is reported as `<file>:<line>: <message>`; nothing is written.

The result is stored under `## Result` in the item body (before `## Runs`), in the same line
grammar, in this order: `verdict`, then the sections of the table above without `verdict`,
then `notes`. A later result replaces the section. Each question
becomes an open question item in the same store commit as the state change; `waits_on`
defaults to the machine `user`, and with `blocks` the target item gets the question in
`depends_on`. The stored line is `questions: <id> <text>`. An entry that repeats a question
files nothing and stores the line with the id of the question already in the store (`lk done`
prints `question <id> reused`; JSON `reused`): an entry that starts with the ids of one or more
question items reuses the first open one among them and keeps the rest of the text (the
question's title when nothing is left). When none is open, it reuses the first one only when
the rest adds no new text: it is empty, or equals that question's title or its text in the
task's stored result; otherwise the entry files a new open question with the whole text, ids
included, so a follow-up to an answer reaches the owner. An entry without
leading ids whose text equals that of an open question in the task's stored result reuses that
question. `blocks` adds the reused id to the target. `lk show --json` gains `result`
(`null` without a section; in it `verdict` is `null` and `findings` and `notes` are empty
when the stored result has none). The run line (2.4) gets
`result=<N> built, checks <p>/<t>[ (<n> skipped)]` unless `--result <text>` is given, which
wins; `--result` alone keeps working.

A check is red when `passed + skipped < total`; a skipped test counts as not failed. A `checks` entry that is red sets `result_red: true` on the item; a result without
one removes the key; `reject` removes it. `lk done --landed`, `lk land` and `lk accept`
refuse an item with `result_red` (exit 2, `DEMO-0001 has a red result (failing checks: unit
3/5)`; a check with skips names them: `unit 3/5 (1 skipped)`) unless `--force` is given. `lk land` and `lk accept` refuse before anything is pushed.

Readers: the dashboard **Now** row of a `review` task shows `red`, the number of open
questions and `unverified` when the `unverified` section is not empty; the team report adds
`built` and `checks` to each delivered item; the client report shows nothing from results.
`lk brief` shows the verdict, the findings and the notes (13.2); `lk results` shows the
verdict (13.4).

### 13.2 `lk brief`

`lk brief <id> [--budget <chars>] [--format md|json]` is a read command (it works with
`--offline`) that prints one document for one task. The id must be a task. Sections, in this
order; an empty section is left out:

1. **Task**: `# <id>: <title>`, the state, lane, priority and estimate, `Exit criterion:`,
   the stamp fields (`role`, `tier`, `effort`, or the legacy stamp), `Paths:` and the item
   body without its `## Runs` and `## Result` sections.
2. **Where to start** (`Where to look` for a `review` task). `Cut from: origin/<landBranch>`
   (`integrationBranch` when no `landBranch`), or `origin/review/<base>` when the task is
   stacked; an open task whose open dependencies are all in review also names the stacked
   base. A review task shows `origin/review/<id>` and the last recorded commit range.
3. **Result of the builder**, only for a `review` task: the stored result (13.1) with
   `Verdict: <verdict>` and `findings` first, then the `attack` entries, then `unverified`,
   `built`, `checks` (failing ones marked `red`), `proven`, `questions` with their current
   state, `gaps`, `notes`. Without a structured result:
   `No structured result. Run line: <result=...>`.
4. **Plan context**: plan id, title, `summary`, `exit`; the task's phase and its position;
   the other tasks of that phase (not dropped, at most 15).
5. **Plan text for this task**: the sections of the plan body whose heading mentions the
   task's `handle`, its id or its phase (a whole word, ignoring case). A section runs to the
   next heading of the same or a higher level. Never the whole body.
6. **Dependencies**: each `depends_on` task with its state and its recorded result line: its
   first three `built` entries, else the `result=` of its last run record, else `no result
   recorded`. A gap id shows its status.
7. **Waiting on this task**: the items that depend on it.
8. **Questions**: the questions in `depends_on`; an open one with its `waits_on`, an answered
   one with its answer.
9. **Gaps**, when `gaps` is configured: the gaps the task `closes`, then the open gaps whose
   `surface` overlaps the task's `paths` (12.4): `<id> [<severity>] <first sentence>` and the
   `Safe to do anyway` line. A task without `paths` overlaps no gap.
10. **Rules for agents**: the content of the file `agent.rules` (1.3), verbatim. A configured
    file that cannot be read is an error.

`--budget` (default 8000) is the most characters the document should have. Over it, whole
sections are dropped in this order until it fits: Plan text, Waiting on this task, Gaps,
Plan context, Dependencies, Questions. The task, the start section, the builder's result and
the rules are never dropped; if they alone exceed the budget the last line says so. When
something was dropped the last line is `Dropped to fit <budget> characters: <sections>. To
see them: lk brief <id> --budget <n>`. `--format json` and `--json` print `{ id, state,
review, budget, chars, task, sections: [{ key, title, text }], dropped, text }`.

### 13.3 `lk agent-guide`

`lk agent-guide [--format md] [--hook]` needs no project. It prints `lanekit <version> agent guide`, a
blank line and the file `docs/agent-guide.md` verbatim (at most 70 lines): the loop, the
result file, what to do when stuck and what never to do. The test suite checks that every
command and flag the guide names exists. A project refers to the command instead of
copying the text. JSON: `{ version, text }`.

With `--hook` it prints instead a Claude Code `SessionStart` hook as JSON, `{ "hooks": {
"SessionStart": [{ "hooks": [{ "type": "command", "command": "lk status --brief --lane
2>/dev/null || true" }] }] } }`, for the user's settings file (not the project's). The
session then starts with the brief status of 9.4 when it starts inside a lane, and with
nothing anywhere else, a failing `lk` included. lanekit prints the hook; it never writes a
settings file.

### 13.4 `lk results`

`lk results [--since <date|duration>] [--all]` is a read command: the digest a lead reads
instead of every result. It lists the tasks that reached `review` or `landed` in the window
(`review_at` or `landed_at` not before its start), by id. The window starts at `--since`
(`YYYY-MM-DD`, an ISO date-time, or a duration `90m`, `6h`, `2d`); without it, at the last
`lk results` run without `--since` on this machine, kept in `$LANEKIT_HOME/results/<project>.json`
(`{ "lastSeen": <ISO> }`, never in the store), or 7 days back when there is none. An
explicit `--since` does not move the mark.

A task **needs attention** when its result is red (`result_red`), has an open question among
its recorded questions, has a non-empty `unverified`, is in `review` without a structured
result (13.1), or is in `review` for more than 48 hours (`review_at`, else `claimed_at`). The reasons are the
codes `red`, `open-questions`, `unverified`, `no-result`, `stale-review`; the dashboard Now
row of a review task uses the same classification (9.4). A landed task without a structured
result does not need attention: what landed is no longer waiting for a reader.

The output is a line `since <UTC date time>` and one line per task that needs attention: `<id>
<state> <title> checks <passed>/<total>[ (<n> skipped)] questions <n> gaps <n> unverified <n> needs: <reasons>`
(`checks -` without checks; the skips of all checks are summed in `(<n> skipped)`, and JSON `checks` gains `skipped` when it is above 0; skipped tests are never a reason in `needs`), then `N more finished cleanly`, followed by `(no result
recorded)` when none of them has a structured result or `(M with no result recorded)` when
some do not. `--all` lists the clean tasks as well, a clean one without a result ending in
`(no result recorded)`, and leaves out the last line. JSON: `{ since, needsAttention, clean,
cleanWithoutResult, tasks }`, `tasks` being the printed rows with `needs` as codes and
`noResult` true for a task without a structured result. The line of a task whose result has
a verdict (13.1) holds `verdict <verdict>` before `checks`; each JSON row holds `verdict`,
`null` without one.

### 13.5 `lk exclusive` and heavy commands

Heavy commands (a full test run, a gate) should not run in two lanes of one machine at once.
`lk exclusive [--name <lock>] [--wait <seconds>] -- <command...>` runs the command (an argument
vector, no shell) while it holds the machine-wide lock `$LANEKIT_HOME/locks/<name>` (default
name `heavy`; lowercase letters, digits, `.`, `_`, `-`). The lock file holds the pid of the
`lk` process and a JSON line `{ actor, command, since, boot, start }` (4.4). While another live process holds
the lock, `lk exclusive` writes one line to standard error, `waiting for <actor> (<command>)
since <time>`, and polls every 250 ms. The default wait is without end; with `--wait` it
gives up after that many seconds (exit 2, `gave up after Ns waiting for ...`). A stale lock (4.4)
is taken over, so a killed holder never blocks anybody (a command it had
started may keep running). The command's standard streams are inherited and its exit code is
the exit code of `lk exclusive` (127 when it cannot start; 128 plus the signal number when
killed). The lock is released when the command ends or `lk exclusive` dies. `lk exclusive`
passes the held lock names to the command in `LANEKIT_EXCLUSIVE_HELD`, and a nested `lk
exclusive` with a name in that list runs its command without waiting for itself.

Machine file key `runner.heavy` (8.1) lists command prefixes. A `gate` command of `lk land` and
`lk accept`, a `precheck` command (13.6), and the same commands in the runner, that start with
one of the prefixes (after the `{lane}` and `{base}` expansion and leading white space) run
under the lock `heavy` automatically, with the same waiting line. With `heavySlots` N in the
machine profile (1.4) they take the first free of the locks `heavy`, `heavy-2` to
`heavy-N`, and wait when all are held. When the lock `heavy` is
already held by an ancestor (`LANEKIT_EXCLUSIVE_HELD`), no second lock is taken.

The runner starts an agent with a PATH shim, so a heavy command the agent runs itself takes
the slot too. Before each agent run it writes the directory
`$LANEKIT_HOME/runs/<project>/<lane>.shim` with one executable per first word of the heavy
prefixes (a word of letters, digits, `.`, `_`, `+`, `-`; for `pnpm test` and `npx vitest`
the files `pnpm` and `npx`), removes the other files there, and puts the directory first on
the agent's `PATH`; the heavy settings go in `LANEKIT_HEAVY_SHIM` (JSON `{ home, actor,
prefixes, slots }`), and `heavy` is removed from the `LANEKIT_EXCLUSIVE_HELD` the agent
inherits. A shim file runs the real command, the first one of that name on `PATH` outside the
shim directory (127 and `<name>: command not found` without one). When the command line,
the name and its arguments joined by spaces, starts with a heavy prefix and `heavy` is not in
`LANEKIT_EXCLUSIVE_HELD`, it first takes a heavy slot as above, with the waiting line on
standard error, and passes `heavy` in `LANEKIT_EXCLUSIVE_HELD` to the command; otherwise it
runs the command at once. Streams, exit code and signals are those of `lk exclusive`. So
`lk precheck`, a gate or `lk exclusive` run by the agent take the slot once, and the heavy
commands they start go through the shim without waiting for themselves. Without heavy
prefixes there is no shim. For Claude Code the runner also writes `<lane>.shim.sh` and sets
`CLAUDE_ENV_FILE` to it: it sources the agent's own `CLAUDE_ENV_FILE`, if one was set, and
puts the shim directory first on `PATH` again, since Claude Code sources it before each Bash
command, after the shell profile, which may reorder `PATH`. A shell builtin, or a command run
by its full path, does not go through the shim.

### 13.6 `lk precheck`

Project key `precheck` is a list of commands with the placeholders and the `sh -c` rules of
`gate` (1.3). `lk precheck [<id>]` runs inside a lane, or with an id in the lane that holds
that task's claim (6.5), and runs them in order in the lane directory,
standard error merged into standard output. It stops at the first failure and exits 2 with
`precheck failed: <command>` and the last 40 lines of that command's output; nothing else is
printed. On success it prints `precheck passed at <short commit>` and, when the lane holds a
claimed task, writes `precheck: passed <ISO time> <HEAD commit>` on it (one store commit,
`precheck(<id>): passed <short commit>`); without a claimed task it says `no claimed task,
nothing recorded`. A `precheck` key without that form is a `check` error.

`lk done <id>` (to review, not with `--landed`) adds `warning: <id> has no passing precheck for
HEAD <short commit>; run lk precheck` when the project has a `precheck` and the item's record
does not name the current HEAD of the lane (or of the project directory outside a lane); the
JSON holds `warnings`. The state change still happens.

The runner runs the `precheck` commands itself in the `gate` phase, after the rebase and before
the `gate` commands, and records the pass on the item. A failing command is first run again
alone and then, after the precheck commands before it, on the base (8.4); a failure that
passes alone or also fails on the base is noted on the task and passed. A failure that remains the task's is fed back like a review
finding: the phase returns to `implement` with `precheck failed: <command>` and the last 40
lines as the finding. At most 2 such rounds are made (the count is separate from
`run.reviewRounds` and kept in the journal); a third failure moves the item to `needs-input`
with the command and its output as the question, and parks the work. Commands matching
`runner.heavy` take the machine-wide lock (13.5).

### 13.7 Cost of a run

When the runner publishes a task for review it adds to the item `agent_runs` (+1), `agent_turns`
(+ the turns of the agent runs of that round), `agent_cost` (+ their cost) and `agent_cost_unit`
(the adapter's `costUnit`; `mixed` when it differs from the recorded one), and sets `agent_tier`
to the task's `tier` when it has one. `agent_cost` and the unit are written only when at least
one agent run reported a cost (`costReported` in `docs/agents.md`); an adapter that reports none
leaves them absent. The unit is never assumed. `agent_runs` and `agent_turns` are non-negative
integers (`agent_runs` positive), `agent_cost` a non-negative number, the others one word.
`lk show --json` adds `usage: { runs, turns, cost, costUnit, tier }` (`null` without
`agent_runs`; `cost` and `costUnit` `null` when not reported).

The team report has a **Cost of delivered work** section when a task landed since `--since`
has `agent_runs`: two tables, per `tier` and per `role` (`(none)` for a task without one, last),
with the number of items, the median turns and the median cost with its unit, or `not
reported by the agent` when no item of the row has a cost. It says that cost is what the agent
reported and may be absent. The client report never shows it.

