# lanekit

lanekit coordinates work on a project across lanes (persistent clones) and machines. It keeps a planning store in its own git repository: tasks, questions and plans as small Markdown files. Every command syncs the store first, and every write is one commit pushed at once. It also manages lanes, the project services and landing on the integration branch.

## Install

Node 22 or newer. There are no dependencies.

```
npm link
```

Or link the entry file yourself:

```
ln -s "$PWD/bin/lk.mjs" ~/bin/lk
```

## Configuration

**`lanekit.json`** sits in the project repo. lanekit finds it by walking up from the working directory. `--project <dir>` starts the walk in another directory.

```json
{
  "project": "demo",
  "idPrefix": "DEMO",
  "store": { "remote": "git@example.com:me/demo-planning.git", "branch": "main" },
  "gaps": { "dir": "docs/gaps", "prefix": "GAP" },
  "integrationBranch": "main",
  "landBranch": "land",
  "lane": { "setup": ["npm ci"], "copy": [".env"] },
  "gate": ["npm test"],
  "services": { "up": ["docker compose up -d"], "down": ["docker compose stop"] }
}
```

`project`, `idPrefix` and `store.remote` are required. `store.branch` defaults to `main`. `gaps` is optional. Any other top-level key is an error. `stamps` is accepted and ignored.

The other keys are optional until a command needs them. A missing key then gives a usage error that names it:

- `integrationBranch`: the branch that `landBranch` is merged into. It is the default for `landBranch`.
- `landBranch`: the branch all landing goes through (default: `integrationBranch`). `lk start` cuts lanes from it, `lk land` and `lk accept` push to it. When it differs from `integrationBranch`, nothing in lanekit pushes to `integrationBranch`; a human merges `landBranch` into it by merge request. Bare `lk` shows how far `landBranch` is ahead.
- `run`: the runner settings (see Unattended runner).
- `lane.setup`: commands that `lk lane create` runs in the new clone.
- `lane.copy`: files that `lk lane create` copies from the project directory, if they exist there.
- `gate`: commands that `lk land` runs before it pushes. The first failure stops the landing.
- `services.up`, `services.down`: commands for `lk up` and `lk down`.

Every command string runs through `sh -c` with the lane directory as the working directory. Output goes to your terminal. `{lane}` is replaced by the lane name. In `gate` commands `{base}` is replaced by `origin/<landBranch>`.

**`~/.config/lanekit/machine.json`** is optional. Set `LANEKIT_MACHINE` to use another path. lanekit rewrites this file when you add or remove a lane. It keeps unknown keys.

```json
{ "machine": "laptop", "actor": "laptop", "user": "user", "maxActiveLanes": 2,
  "projects": [ { "name": "demo", "path": "~/dev/demo" } ],
  "lanes": [ { "project": "demo", "name": "a", "path": "~/dev/demo-lane-a", "kind": "dev" } ] }
```

- `machine`: the machine name. The default is the host name. The actor of a lane is `<machine>:<lane>`.
- `actor`: the default for `--as`, outside a lane. The default is the host name.
- `user`: the name whose inbox the bare `lk` shows. The default is `user`.
- `maxActiveLanes`: the most tasks that `<machine>:*` may hold claimed at once. No limit if absent.
- `projects`: the projects on this machine, `{ "name", "path", "priority"?, "group"? }`. `priority` is an integer, lower is more important (default 100). `group` is a free label such as an organisation. `lk up`, `lk portfolio` and the runner use the list. Names must be unique.
- `runner`: settings of the unattended runner (see Unattended runner).
- `lanes`: the registered lanes. `kind` is `dev` or `server`. A lane name matches `^[a-z0-9]+$`.

The current lane is the registered lane of the project whose path equals or contains the working directory. Inside a lane, the actor is `<machine>:<lane>` and replaces the default for `--as`.

`$LANEKIT_HOME/state.json` records which project has its services up on this machine.

The store is checked out in `$LANEKIT_HOME/stores/<project>`. `LANEKIT_HOME` defaults to `~/.local/share/lanekit`.

Gaps live in the project repo. `<gaps.dir>/<id>.md` is an open gap. `<gaps.dir>/closed/<id>.md` is a closed one. lanekit only reads their ids.

## Store layout

```
items/DEMO-0001.md   tasks and questions
plans/<key>.md       plans
counters.json        last number allocated per prefix
archive/             ignored by lanekit
```

## Item format

A file has a frontmatter block between `---` lines, then a free body. The frontmatter is not YAML. Each line is `key: value`. A value is a bare scalar, a double-quoted string, or an inline list such as `[a, "b, c", d]`.

```
---
id: DEMO-0003
kind: task
title: Add the parser
state: open
plan: demo-plan
phase: build
depends_on: [DEMO-0001, GAP-0004]
lane: dev
paths: [src/parser/]
priority: 20
created: 2026-01-15
---

Free text.
```

Keys: `id`, `kind` (`task`, `question`, `plan`), `title`, `state`, `plan`, `phase`, `phases` (plans), `depends_on`, `waits_on`, `lane` (`dev`, `server`, `any`), `stamp`, `paths`, `closes`, `exit`, `priority` (lower runs first, default 50; on a plan it orders plans in views), `estimate` (positive number, optional), `summary` (one plain sentence for reports, no ids), `internal` (`true` hides the item or plan from client reports), `claimed_by`, `claimed_at`, `landed_at` and `answered_at` (stamped by lanekit when a task lands or a question is answered), `stacked_on` (set by `lk claim --stacked`), `created`. Unknown keys are errors in `lk check`.

States: task `open claimed needs-input review landed dropped`; question `open answered dropped`; plan `proposed active waiting done dropped`.

An id is resolved when its task is `landed`, its question `answered`, its plan `done`, or its gap closed. `dropped` is not resolved.

## Commands

All commands accept `--json` and `--project <dir>`. Read commands also accept `--offline`, which skips the sync. Exit codes: 0 ok, 1 usage or validation error, 2 operation refused.

| Command | Does |
| --- | --- |
| `lk store init` | Create the layout in an empty remote. Refuses if `items/` exists. |
| `lk sync` | Run sync only. |
| `lk status [--plan <key>]` | Per plan and phase: counts by state and every open item. |
| `lk next [--lane dev\|server] [-n N]` | The first N eligible tasks (default 5). |
| `lk inbox [--who <name>]` | Open questions and `needs-input` tasks, most-blocking first. |
| `lk graph [--plan <key>]` | Mermaid flowchart of items and dependencies. |
| `lk show <id>` | Print the file. |
| `lk new <task\|question\|plan> --title ...` | Create an item. Flags: `--id` (plans), `--plan`, `--phase`, `--phases`, `--depends a,b`, `--waits-on`, `--lane`, `--stamp`, `--paths a,b`, `--closes a,b`, `--exit`, `--priority`, `--estimate`, `--summary`, `--internal`, `--body`. |
| `lk new --batch <file.json>` | Create many items in one commit. `depends_on` and `plan` may name another entry's `ref`. |
| `lk id <PREFIX> [-n N]` | Allocate N ids for a prefix (used for gap ids). |
| `lk claim <id> [--as <actor>] [--stacked]` | Claim an eligible task. `--stacked` also accepts a task whose open dependencies are all tasks in `review`. |
| `lk release <id>` | Give a claimed task back. |
| `lk done <id> [--landed] [--commits <range>] [--result <text>] [--note <text>]` | Move to `review`, or to `landed` with `--landed`. Appends a run record. |
| `lk block <id> --question <text> [--who <name>]` | Move a claimed task to `needs-input`. |
| `lk ask --title ... --who <name> [--blocks a,b] [--body ...]` | Create a question and make the listed items depend on it. |
| `lk answer <id> <text>` | Answer a question, or a `needs-input` task. |
| `lk set <id> <key>=<value>...` | Edit frontmatter keys. An empty value removes the key. |
| `lk check` | Validate everything. Exit 1 if any defect. Also prints warnings (exit code unaffected): claims older than 24 h, reviews older than 48 h, tasks with all dependencies resolved that still carry `waits_on`, stacked items whose base was rejected or dropped. |
| `lk` | The dashboard: who holds what, plan progress, what needs you, what is next (see Dashboard). |
| `lk report [--audience team\|client] [--format md\|html] [--out <file>] [--since <YYYY-MM-DD>] [--plan <key>]` | Progress report for colleagues or a client (see Reports). |
| `lk portfolio [--group <g>]` | All projects of this machine by priority. Works from any directory. |
| `lk init --project <name> --prefix <PFX> --store <remote or path> [--integration <branch>] [--priority <n>] [--group <g>]` | In a repo without `lanekit.json`: write it, initialise the store, register the project. |
| `lk lane add <name> [--path <dir>] [--kind dev\|server]` | Register an existing checkout (default: the project directory) as a lane. |
| `lk lane create <name> [--kind ...] [--path <dir>]` | Clone `origin` to `<project dir>-lane-<name>`, copy `lane.copy` files, run `lane.setup`, register the lane. A failed setup leaves the clone unregistered. |
| `lk lane list` | Lanes of this project: name, kind, path, branch, claimed item. |
| `lk lane remove <name>` | Unregister a lane. Refused while it has a claimed task. Never deletes the directory. |
| `lk up`, `lk down` | Run `services.up` or `services.down`. `up` first stops another active project, unless that project has a task claimed from this machine. |
| `lk start [<id>] [--stacked]` | Inside a lane: pick a task, run `lk up`, reset `lane/<name>` to `origin/<landBranch>`, then claim the task and print it. The claim comes last, so a failing `up` leaves nothing claimed. |
| `lk land [--no-item] [--to <branch>]` | Inside a lane: rebase, run the gate, push without force, mark the task landed. |
| `lk run [--once] [--lane <name>]` | The unattended runner for a server lane. |
| `lk pause [--machine <m>] [--until <ISO>] [--reason <text>]`, `lk resume [--machine <m>]` | Pause or resume the runner of a machine. |
| `lk accept <id>` | Inside a dev lane: land the work the runner published for review. |
| `lk reject <id> --note <text>` | Send a task in review back to open. |
| `lk help`, `lk <command> --help` | Print usage. |

## Estimates, progress and forecast

The weight of a task is its `estimate` when it has one. Without one, lanekit derives the weight from the history in the store, with no network and no model call, and writes nothing back:

1. If at least 3 landed tasks share the task's size class (its `stamp`, or `none`) and have both `claimed_at` and `landed_at`, the weight is the median working time of that class in hours (each time capped at 48 h, so parked items do not count), divided by the median of all such landed tasks. The project-wide median task weighs 1.
2. Otherwise the weight is 1.

A group (a plan, a phase, a project) reports `done` (landed), `inFlight` (claimed, review, needs-input), `todo` and `blocked` (open, with an unresolved dependency or a `waits_on`), by weight and by count, with how many weights are explicit, calibrated or default. Dropped items and questions are not counted. Open questions that block a group appear as "waiting on <who>". The percent is rounded down, so 100% means everything has landed. When more than half of the weights are default, the dashboard and the reports say "estimates are rough".

The forecast uses the landed weight of the last 14 days (by `landed_at`) divided by 14 as the speed. The date range for the remaining weight runs from speed x 1.3 to speed x 0.7. With fewer than 3 dated landings in that window, or a speed of 0, lanekit prints "no forecast yet". The weight that waits on answers is shown next to the date, because the date assumes those answers arrive.

## Dashboard

Bare `lk` prints the dashboard. It uses colour only on a terminal with `NO_COLOR` unset, fits the terminal width and truncates titles with `…`. Plans that are done are left out; plans with nothing eligible and everything waiting go under "Waiting".

```
demo  ·  12 commits waiting to be merged into main

Now
box:a  DEMO-0004  Parse the instrument file and report every row that fails the checksum  3h
box:a  DEMO-0010  task 10  review 5h
box:b  DEMO-0005  task 5  stacked on DEMO-0010  30h  stale?

Plans
alpha    ███████▓▓▓▓▓░░░░░░░░   33%  5/15 pts  2 in flight  ETA 2026-07-07 to 2026-07-25
         waiting on user (1); 1 of the remaining 10 wait on answers
gamma    ▓▓▓▓▓▓▓▓▓▓░░░░░░░░░░    0%  0/2  1 in flight  ETA 2026-06-19 to 2026-06-23

Waiting
  beta     0%  waiting on client (1), user (1)
overall  █████▓▓▓▓▓▓░░░░░░░░░   26%  ETA 2026-07-15 to 2026-08-10
         3 of the remaining 14 wait on answers
estimates are rough: 7 of 11 items have no size yet

Needs you (1)
Which vendor do we pick?                                                         DEMO-0020  blocks 2

Next up
task 6                                                                                     DEMO-0006
task 11                                                                                    DEMO-0011
```

## Reports

`lk report` prints a report to stdout, or to `--out <file>`. `--since` (default: 7 days ago) sets the "delivered" window by `landed_at`. `--plan` limits it to one plan.

- `team` (default): item ids, actors, blockers, stale claims (24 h) and stale reviews (48 h).
- `client`: no ids, no lane, machine or actor names, no stamps, no paths. It uses `summary` and falls back to the title. Plans with `internal: true` are left out. Internal items of a visible plan count in the progress but are not listed. "Waiting on" lists only `waits_on` values other than `user`, as "Waiting on <who>: <title>".
- `--format html` is one self-contained file with CSS bars, light and dark colours, an A4 print layout and escaped text.

## Several projects on one machine

Each project has its own store with its own remote. `lk init` sets a project up; a local bare repository path works as the store, so a private project needs no hosting. `lk portfolio` loads every project in `machine.json` from its own path, reads its own store checkout and prints the projects by priority with progress, in-flight count, items waiting on you and the next task. A store that cannot be read is listed with the reason.

**Isolation rule.** One store per project, each with its own remote. lanekit never copies item text from one store to another. Cross-project views are computed locally and printed locally; `lk portfolio` only reads.

The unattended runner respects the priority. A tick that would take the machine to `maxActiveLanes` (counting claims in all registered projects) yields, with the log line "yielding to <project>", when a registered project with a smaller priority number has an eligible task the runner could take and a free server lane. When the cap is already reached, the tick waits. A project whose store cannot be read is neither counted nor yielded to.

## Stacked claims

A task whose open dependencies are all tasks in `review` can be claimed with `lk claim <id> --stacked`. lanekit records `stacked_on: [ids]`. The paths rule does not block a stacked claim on its own base. `lk start <id> --stacked` cuts the lane from `origin/review/<base>` (one base only). `lk check` warns when the base was rejected, released or dropped.

## Lane setup

A lane is a persistent clone of the project. Each lane works on one task at a time.

1. Add `integrationBranch`, `lane` and `gate` to `lanekit.json`, and commit it, so every clone has it.
2. Create a lane: `lk lane create a`. To use a checkout you already have, run `lk lane add a --path <dir>` instead.
3. List the lanes with `lk lane list`. Remove one with `lk lane remove a`. The directory stays.

## Daily flow

Run these inside a lane.

1. `lk` shows the lane, the plans and your inbox.
2. `lk start` claims the next eligible task for the lane kind (or the id you give) and puts `lane/<name>` on the land branch (`landBranch`, default `integrationBranch`). It refuses when the lane already has a task, when `maxActiveLanes` is reached, when the working tree is dirty, or when the lane branch holds commits that are not in `origin/<landBranch>`.
3. Work and commit in the lane. When you need a decision, run `lk ask --title ... --who user --blocks <id>`.
4. `lk land` runs under a machine-wide lock. It fetches, rebases onto `origin/<target>` (it aborts and names the files on a conflict), runs each `gate` command, and pushes with no force. If the target moved, it starts again, at most 3 rounds in all, and the gate runs again each round. Then it marks the task `landed` with the range of commits. When no task of this machine is claimed any more, it runs `lk down`.

`lk land --to <branch>` pushes to another branch. `lk land --no-item` lands without a task.

## Unattended runner

`lk run` works a `server` lane without a person. One tick takes the next eligible task, runs the agent (`claude -p`) to implement it, optionally runs a review agent, runs the `gate`, and publishes the commits to `refs/heads/review/<id>` with the item in state `review`. It never pushes to `landBranch` or `integrationBranch`. A person lands the work with `lk accept <id>` in a dev lane, or sends it back with `lk reject <id> --note ...`. A rejected review branch is kept under `refs/wip/rejected/<id>`.

Project file:

```json
{
  "integrationBranch": "main",
  "landBranch": "land",
  "gate": ["npm test"],
  "run": {
    "models": { "default": "sonnet", "assay-engineer": "opus" },
    "maxTurns": 250,
    "implementPrompt": ".lanekit/implement.md",
    "reviewPrompt": ".lanekit/review.md",
    "reviewModel": "opus",
    "reviewRounds": 2,
    "attempts": 3
  }
}
```

Machine file (`runner` is optional, every key has a default):

```json
{
  "machine": "server1",
  "runner": { "claude": "claude", "wrap": "systemd-run --user --scope -q -p MemoryMax=3500M --", "minFreeMemMb": 1500, "minFreeDiskGb": 5, "idleSleepSec": 300, "limitSleepSec": 1800 },
  "lanes": [ { "project": "demo", "name": "s", "path": "~/dev/demo-lane-s", "kind": "server" } ]
}
```

Register the lane with `lk lane create s --kind server`. Prompt files are read from the lane and may use `{id}`, `{item}`, `{lane}`, `{target}`, `{outcome}`, `{findings}`. Without `reviewPrompt` the review step is skipped.

Run it as a systemd user service, `~/.config/systemd/user/lanekit-runner.service`:

```
[Unit]
Description=lanekit runner

[Service]
WorkingDirectory=%h/dev/demo-lane-s
ExecStart=/usr/bin/env lk run
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

```
systemctl --user daemon-reload
systemctl --user enable --now lanekit-runner
loginctl enable-linger "$USER"
```

Lingering keeps the user service running after logout and starts it at boot. `Restart=always` restarts it after a crash. When systemd stops the service, the whole process tree is killed; a runner killed by SIGKILL outside systemd leaves its agent child running, so always use the service.

`lk pause [--until <ISO>] [--reason ...]` stops the runner from starting work on this machine; `--machine <name>` pauses another machine. `lk resume` lifts it. A usage limit pauses the machine by itself until the reset time the error names, or `limitSleepSec` later. The running agent is not interrupted by a pause: it takes effect at the next tick.

What survives a power cut: every claim and item state is a pushed commit in the store. The runner writes a journal (`$LANEKIT_HOME/runs/<project>/<lane>.json`) atomically before each step and pushes the lane head to `refs/wip/<machine>/<lane>/<id>` after every agent run. After a reboot the service starts, the next tick finds the journal and the claimed task and continues at the recorded phase with the same agent session. It never claims a second task. At most the last agent run is lost, and only if the disk is lost too. If a task is re-planned meanwhile, the work is parked on its `wip` ref and the lane is reset.

## Sync and claim rules

Every command starts with sync, except `store init`:

1. If the checkout is dirty, commit everything as `edit: manual changes`.
2. Fetch and rebase on the remote. On a conflict, abort the rebase and fail, naming the files.
3. Push if ahead.

Every write is one commit, pushed at once. If the push is rejected, lanekit resets to the remote branch, reads the store again, checks the operation again and retries, at most 3 times. An operation that is no longer valid fails with exit code 2. Ids come from `counters.json`, which is bumped in the same commit as the new files, so ids stay unique across machines.

A task is eligible for a lane when all of these hold:

- its state is `open`;
- every `depends_on` id is resolved;
- `waits_on` is empty;
- its `lane` is `any` or the requested lane;
- its `paths` do not overlap the `paths` of any `claimed` or `review` task.

With `--stacked`, an open dependency that is a task in `review` does not block, and that task is skipped in the paths rule.

Paths overlap when they are equal or one is a directory prefix of the other on a path segment boundary: `src/a/` overlaps `src/a/b.ts`, but `src/a` does not overlap `src/ab`.

Order: `priority`, then plan phase order inside one plan, then id number.

`lk claim` on a task that another actor claimed first fails with `lost race: <id> is claimed by <actor>` and exit code 2.

## Tests

```
npm test
```

Tests use temp directories and local bare repositories. They never read your real config or store.
