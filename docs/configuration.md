# Configuration

Every setting, where it lives and its default. [SPEC.md](../SPEC.md) sections 1.3, 1.4 and 8.1 hold the exact rules.

| Where | What | Changed with |
| --- | --- | --- |
| the store, `config/project.json` | the project settings: gate, branches, agents, the worker | `lk config set <key> <value>` |
| the store, `config/machines/<machine>.json` | one profile per machine | `lk config set --machine <m> <key> <value>` |
| the store, `config/agents/` | the guide and the prompts for agents | edit, then `lk workspace sync` |
| `<workspace>/lanekit.json` | which project and which store this folder is, and the lanes that are not plain dev lanes | `lk init` writes it |
| `~/.config/lanekit/machine.json`, optional | this machine: its name, its portfolio, the runner | lk writes it; `lk config` does not |
| `~/.local/share/lanekit/state.json` | the workspaces of this machine | lk records each workspace it runs in |
| a portfolio repository | which host works which project | `lk host ...`, `lk project priority` |

## Settings in the store

`lk init` puts the project settings in the store, so the project repository holds no lanekit file and every machine reads the same settings.

```
lk config get                  # everything
lk config get gate
lk config set gate '["npm test"]'
lk config set branches.work lanekit/next
```

Each change is one store commit that names the key and the actor. A value is JSON when it parses as JSON, else a string. For a day after the gate or the precheck changed, the dashboard shows a hint, and `lk check` warns when `config/project.json` was last changed by hand.

Keep the gate itself in a script of the repository (`"gate": ["scripts/gate.sh"]`), so that a branch can change what its gate runs and such a change goes through review.

**The guide for agent sessions** is `config/agents/AGENTS.md` in the store. `lk workspace sync` writes it to `AGENTS.md` at the workspace root and the same text to `CLAUDE.md`, and `lk sync` keeps both current. Neither overwrites a file that lk did not write, unless you pass `--force`.

## Project settings

| Key | Default | Meaning |
| --- | --- | --- |
| `project` | required | the project name |
| `idPrefix` | required | uppercase letters and digits; ids are `<idPrefix>-<number>` |
| `branches.base` | the remote's default branch | the project's own branch |
| `branches.work` | `branches.base` | the branch lanekit lands on. When it differs from the base branch, nothing in lanekit pushes to the base branch |
| `branches.deleteMerged` | `false` | `lk reconcile --apply` deletes the remote branch `review/<id>` of a landed task once the base branch holds it |
| `branches.archiveTags` | `false` | push a tag `archive/<id>` at the tip of each branch before it is deleted |
| `gate` | none | commands that must pass before a landing is pushed. The first failure stops it |
| `precheck` | none | cheap commands for `lk precheck`; the worker runs them before it publishes |
| `sets` | none | named lighter check sets, `{ "<name>": { "gate": [...], "precheck": [...] } }`; a machine profile picks one with `set` |
| `serialPaths` | none | paths where two branches cannot both add a file; see [The daily loop](daily-loop.md#serial-paths) |
| `bundle` | none | `{ "min": 3, "maxGates": 4, "maxWaitHours": 24, "incomingGate": [], "maxPushRetries": 3, "maxStack": 0 }`. With this block the worker bundles review work by itself. `maxGates` is the most gate runs one bundle spends on finding a red task; `maxWaitHours` is how long the oldest ready task waits before a bundle is due with fewer than `min` ready. `incomingGate` and `maxPushRetries` are for a work branch that moves while the gate runs; see [When the work branch moves under a bundle](#when-the-work-branch-moves-under-a-bundle). `maxStack` is on how many tasks in review an idle lane of the worker may build a task, `0` for never; see [Work on top of reviewed tasks](#work-on-top-of-reviewed-tasks) |
| `migrations` | none | the migration chains; see [The migrations block](#the-migrations-block) |
| `lane.setup` | none | commands that `lk lane create` runs in the new clone |
| `lane.copy` | none | files that `lk lane create` copies from the main checkout (from a lane when there is none), if they exist |
| `lane.pathTemplate` | `<workspace>/lanes/<name>` in a workspace | where `lk lane create` puts the clone, with `{parent}`, `{dir}`, `{project}` and `{lane}`. Without a workspace the default is `{parent}/{dir}-lane-{lane}` |
| `services.up`, `services.down` | none | commands for `lk up` and `lk down` |
| `agent` | see below | tiers, efforts, models and rules for agents |
| `run` | none | the worker; see [The run block](#the-run-block) |
| `gaps` | none | the gap register; see [Gaps](gaps.md) |
| `minVersion` | none | `major.minor.patch`. A command that writes to the store, run by an older lk, is refused; reads still work |

The older names `integrationBranch` (for `branches.base`) and `landBranch` (for `branches.work`) still work. Any other top-level key is an error.

Every command string runs through `sh -c` in the lane's folder. `{lane}` is replaced by the lane name, and in gate commands `{base}` by `origin/<work branch>`.

### Work on top of reviewed tasks

A task whose paths overlap a task in review is held until that task lands, and with a long bundle gate that can be hours in which lanes stand idle. When `bundle.maxStack` is set above 0, a lane of the worker that has nothing else to take builds such a task on top of the reviewed work; [The worker](worker.md#on-top-of-reviewed-work) says when and how.

| Key | Default | Meaning |
| --- | --- | --- |
| `maxStack` | 0 | on how many tasks in review, that have not landed, one task may be built: the tasks its paths overlap and the ones those were built on. `0` is never: the worker then takes only eligible tasks, as it did before this key. `2` is a good first value. `lk start --stacked` by hand does not read it |

An lk older than this key refuses a project that sets it, as it refuses any key it does not know. Set it only when every machine that reads the project runs an lk that has it; that is why it is off until you set it.

In a project without a `bundle` block, `lk config set bundle.maxStack 2` creates the block, as setting any of its keys does, and says only `set bundle.maxStack`. From then on the worker also bundles by itself, and `run.gate` is off unless you set it. Stacked tasks land through a bundle, so the two belong together; look at the other `bundle` keys before you set this one in such a project.

### When the work branch moves under a bundle

A bundle gate can run for hours. When someone pushes to the work branch meanwhile, lk does not throw the gated bundle away: it merges the gated tasks into the new tip as the `bundle: <ids>` commit, gates that and pushes. The work branch then shows the new commits with one bundle commit on top, as if the bundle had started after them. Two keys of the `bundle` block say how.

| Key | Default | Meaning |
| --- | --- | --- |
| `incomingGate` | none | commands that gate the bundle on the new tip, in place of the full `gate`. Without them the full gate runs again |
| `maxPushRetries` | 3 | how often one bundle is built again on a moved work branch and gated. Each time costs a gate run, so the number is small; `0` is never. Past it the bundle stops with nothing pushed |

An lk older than these two keys refuses a project that sets them, as it refuses any key it does not know. Set them only when every machine that reads the project runs an lk that has them.

The commands of that gate run, `incomingGate` or the full gate, find the path of a file in `LANEKIT_INCOMING_FILES`. It lists the files the new commits changed, one path per line, relative to the repository root. A renamed file is there with both of its paths. Nothing is quoted, so a path that contains a newline takes two lines. The file lies outside the checkout and is gone when the commands end. A gate script can use it to run only what those files need:

```
"bundle": { "incomingGate": ["scripts/gate.sh --only-for \"$LANEKIT_INCOMING_FILES\""] }
```

The variable is set only for these runs, whatever the environment lk was started in, so a full gate script can also test for it and narrow itself. These runs do not count against `maxGates`.

From the end of the gate until the tasks are marked landed, the gated commit is on the origin as `refs/wip/<machine>/<lane>/bundle-<short sha>`. When the tasks conflict with the new commits, the incoming gate is red, the retries are used up or the push fails for another reason, nothing is pushed, no task is sent back, and the message says where the gated commit is. The same holds for a work branch that was rewritten, by a forced push that took commits out: lk does not merge into it. `lk bundle` again starts from the tasks; to land the kept commit by hand instead, merge it into the work branch, gate that, push it and run `lk reconcile`. Delete a ref you no longer need with `git push origin :<ref>`.

### The agent block

| Key | Default | Meaning |
| --- | --- | --- |
| `agent.tiers` | `["fast", "standard", "deep"]` | the tiers, weakest first |
| `agent.efforts` | `["low", "medium", "high"]` | the efforts a task may name |
| `agent.models` | none | a model name per tier. The worker starts a task with the model of its tier, and does not start a task whose tier has no model |
| `agent.rules` | none | a file of standing rules that `lk brief` adds to every brief |

### The run block

The worker serves a project only when it has a `run` block; `lk config set run '{}'` is enough.

| Key | Default | Meaning |
| --- | --- | --- |
| `maxTurns` | 250 | the turn limit of one agent run |
| `attempts` | 3 | failed runs before a task is parked as `needs-input` |
| `implementPrompt` | built in | a prompt file for the build step |
| `reviewPrompt` | none | a prompt file for the review step. Without it there is no review step |
| `reviewModel` | none | the model of the review step |
| `reviewRounds` | 2 | fix rounds after a review or a red gate before the task is parked |
| `pollSec` | 120 | how long an idle worker waits before it looks at the stores again |
| `reconcile` | `false` | each tick first lands the review tasks that git shows as merged |
| `gate` | `true`, `false` with a `bundle` block | the worker runs the `gate` before it publishes a task for review. Off, a green `precheck` is enough and the bundle gate is the one full gate |
| `maxTasksPerDay` | none | the most tasks a lane starts in one day |
| `stopAfterFailures` | none | pause the machine after this many tasks in a row ended in `needs-input` |
| `unansweredPolicy` | `next` | `next`: go on with the next task while one waits for an answer. `wait`: start nothing until it is answered |
| `whenIdle.gaps` | none | `{ "max", "severity", "paths", "tier" }`: with nothing eligible, make one task that closes up to `max` open gaps. A machine profile's `whenIdle.gaps` replaces it on that machine; `max` 0 there turns it off |
| `models` | `{}` | older form, for tasks without a tier. Prefer `agent.models` |

In prompt files `{id}`, `{item}`, `{lane}`, `{target}`, `{outcome}`, `{result}` and `{findings}` are replaced.

### The migrations block

Tell lanekit where the migrations are, so that parallel lanes can add them without fighting
over numbers. Without this block lanekit treats migration files as any other file.

```json
"migrations": {
  "chains": [
    { "name": "core", "dir": "db/core/migrations", "ledgers": ["meta/_journal.json"] },
    { "name": "{1}", "dir": "modules/*/migrations", "ledgers": ["meta/_journal.json"] }
  ],
  "units": "(?:^|/)(\\d{4})_[^/]*$"
}
```

A **chain** is a folder of migrations that apply in order; a `*` in `dir` gives one chain per
matching folder, named by `{1}`. A **unit** is one migration: the files whose path from `dir`
matches `units`, whose capture group is the key (`0028_x.sql` and `meta/0028_snapshot.json`
are one unit). A **ledger** is a file the tool keeps about the whole chain, such as a journal,
a lock file or `../schema.rb`. Units order by key: numbers, dotted versions (`1.10` after
`1.9`) and timestamps all sort the way the tool applies them.

| Key | Default | Meaning |
| --- | --- | --- |
| `chains` | required, or `chainsCommand` | `{ name, dir, group?, units?, ledgers? }` in apply order |
| `chainsCommand` | none | a command that prints the chains as JSON, for chains found at run time |
| `units` | `^(\d+)_` | the regex of a unit's path from `dir`; its one capture group is the key |
| `keyFormat` | `%0Nd` | how a new key looks: `%04d`, or `utc:%Y%m%d%H%M%S` for timestamps |
| `keep` | marker `lanekit:keep` | a unit with the marker in its first 20 lines, or whose path matches `keep.paths`, is never squashed with others |
| `adapter` | `command` | `command` runs `commands.*`; `numbered` is built in for plain SQL files |
| `fold`, `squash` | `off` | when units are renumbered onto the tip of another branch, and when they are squashed |
| `workDatabases` | none | `lanes` or `shared`: which databases apply the units of the work branch |
| `commands` | none | `fold`, `squash`, `verify`, and the lists `rebaseline`, `rebaselineShared` |
| `protect` | `[]` | refs whose units are never touched besides the base branch: `release/*`, `tag:v*` |
| `archiveTags` | `true` | tag a branch before its units are rewritten |
| `squashName` | `bundle_{short}` with `squash: bundle`, else `pack_{date}` | the name of a squashed unit, with `{date}`, `{short}`, `{n}` |

lk checks the block whenever it reads the settings: a squash mode needs a `verify` command,
`squash: bundle` needs a `fold`, `squash: pack` and `manual` need `fold: always`,
`workDatabases`, `branches.base` set explicitly and a work branch of their own that
`protect` does not hold, and `workDatabases: shared` needs `commands.rebaselineShared`. A key
set to `null` is the same as absent. SPEC.md section 7.4 lists every rule.

`lk migrations list` shows what lanekit sees in the checkout: each chain, its ledgers, and the
units that are new, kept or colliding; `--all` shows every unit. A unit on the base branch (or
a ref of `protect`), as last fetched, is protected; the others are new. When the checkout adds
a migration under a key the base branch already uses (another lane landed the same number
first), the unit is protected and `collides`; the list shows it with its new files, so you can
renumber yours.

## Machine profiles

One file per machine in the store: which tiers and roles the machine takes, what it provides, how many tasks it holds, and its check set. The keys and their defaults are in [The worker](worker.md#machine-profiles).

## The workspace file

`lanekit.json` at the root of the workspace names the project and the store, and optionally `checkout`, the folder of the main checkout (`code` by default), and `lanes`, the lanes that differ from a plain dev lane. lk finds it by walking up from the folder you are in. It is local to this folder on this host and belongs in no repository.

```json
{
  "project": "demo",
  "store": { "remote": "git@example.com:demo/demo.git", "branch": "lanekit/store" },
  "lanes": { "s": { "kind": "server" }, "main": { "own": true, "worker": true } }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `project` | required | the project name; the store's settings must name the same |
| `store.remote`, `store.branch` | required, `main` | where the store is |
| `checkout` | `code` | the folder of the main checkout |
| `lanes.<name>.kind` | `dev` | `server` for a lane that runs the project's services |
| `lanes.<name>.own` | `false` | the lane is the project's own checkout, on the work branch |
| `lanes.<name>.worker` | `false` | the worker may work in that own checkout |
| `lanes.<name>.path` | `lanes/<name>` | a lane elsewhere, relative to the workspace or absolute |
| `lanes.<name>.ignored` | `false` | the checkout under `lanes/` is not a lane |

**Lanes are folders.** Every git checkout under `lanes/` is a lane, a dev lane unless `lanes` says otherwise; clone one there and it is a lane. `lk lane create`, `lk lane add` and `lk lane remove` write only the exceptions: a server lane, the project's own checkout, a lane outside `lanes/`, a folder that is not a lane. The machine file's `lanes` list is still read; `lk check` warns about it and `lk workspace sync` moves it into `lanekit.json`.

lk 0.10 and earlier wrote `.lanekit/workspace.json` instead. It is still read; `lk check` warns about it and `lk workspace sync` converts it to `lanekit.json`.

The main checkout is optional. Inside a lane, lk works on that lane's files, such as the gap register, so lanes need no `lanekit.json`. Without a main checkout, `lk lane create` clones from a lane, `bundle.after` is skipped with a warning, and commands that write files in the repository ask you to run them inside a lane.

A project set up before the store held its settings keeps them in a `lanekit.json` in the repository or at the workspace root, with the same keys plus `store.remote` and `store.branch` (default `main`). lk tells it from a workspace file by its keys: a `lanekit.json` with any key other than `project`, `store`, `checkout` and `lanes` holds settings, and settings always name `idPrefix`. `lk config migrate --workspace <dir>` moves them to the store and writes the workspace file; one at the workspace root is rewritten in place to hold the project and the store only. From then on the store's settings win.

## The machine file

`~/.config/lanekit/machine.json` is optional; you never need to edit it. Without it the machine is named after the host. `lk init` and `lk machine sync` write the machine name and the portfolio into it, and lk writes a lane there only outside a workspace with a `lanekit.json`. It keeps keys it does not know.

```json
{ "machine": "laptop", "user": "sam" }
```

**The workspaces of the machine** are lk's own state, `workspaces` in `state.json` of the lanekit home. lk records a workspace the first time it runs in it, and `lk init` and `lk machine sync` record theirs with a priority and a group. The worker and `lk portfolio` serve every workspace in that list. The `projects` of an older machine file are still read and copied into the list; `lk check` then says the key is no longer needed.

| Key | Default | Meaning |
| --- | --- | --- |
| `machine` | the host name | the machine name. The actor of a lane is `<machine>:<lane>` |
| `actor` | the host name | who a command acts as outside a lane |
| `user` | `user` | the name whose questions the dashboard shows under "Needs you" |
| `projects` | none | no longer needed: copied into the workspaces of the machine. `name`, `path`, `priority` (lower is more important, default 100) and `group` (a free label) |
| `lanes` | none | lanes outside a workspace with a `lanekit.json`: `project`, `name`, `path`, `kind` (`dev` or `server`). A lane name is lowercase letters and digits |
| `portfolio` | none | `remote`, `branch` (default `main`) and `root`, where `lk machine sync` makes workspaces (default `~/lanekit`) |
| `runner` | see below | the worker on this machine |

### The runner block

| Key | Default | Meaning |
| --- | --- | --- |
| `agent` | `claude-code` | the [adapter](agents.md) |
| `bin` | `claude` | the agent's executable |
| `wrap` | none | a prefix for every agent and gate command line, for example a sandbox |
| `minFreeMemMb` | 1500 | the worker takes no task with less free memory. A profile's value replaces it |
| `minFreeDiskGb` | 5 | nor with less free disk |
| `idleSleepSec` | 300 | the pause after a tick that found nothing |
| `limitSleepSec` | 1800 | the pause after a usage limit without a reset time |
| `heavy` | `[]` | heavy command prefixes. A profile's value replaces it |
| `heartbeatSec` | 600 | the longest the worker leaves its heartbeat unwritten, from 60 to 600 |

## A portfolio for several hosts

With more than one host, keep the list of projects and who works what in one place: a private git repository with a single file, `portfolio.json`. It names repositories, stores and hosts and holds no task text, so the stores stay separate.

```json
{
  "projects": [
    { "name": "demo", "repository": "git@example.com:team/demo.git", "priority": 10, "group": "web" },
    { "name": "docs", "repository": "git@example.com:team/docs.git", "store": { "remote": "git@example.com:team/docs-planning.git" }, "priority": 20 }
  ],
  "hosts": {
    "laptop": { "projects": { "demo": { "lanes": 2 }, "docs": { "lanes": 1 } } },
    "server": { "projects": { "demo": { "lanes": 3, "kind": "server", "priority": 5 } } }
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `projects[].name`, `.repository` | required | the name is unique |
| `projects[].store` | the `lanekit/store` branch of the repository | `{ remote, branch }`; with a `remote`, the branch defaults to `main` |
| `projects[].priority`, `.group` | 100, none | one order for the whole portfolio |
| `hosts.<name>.projects.<p>.lanes` | 1 | the lanes the host keeps for the project, and the most tasks its worker holds there at once |
| `hosts.<name>.projects.<p>.kind` | `dev` | the kind of a lane that is created |
| `hosts.<name>.projects.<p>.priority` | the project's | the host's own priority for the project |
| `hosts.<name>.paused` | absent | `{ until, reason }`, written by `lk pause` |

On a new host, one command sets everything up:

```
lk machine sync --portfolio git@example.com:team/portfolio.git --root ~/work --name server
```

It clones each assigned project into `<root>/<name>` as a workspace, creates the lanes and records the workspaces of the machine. A project the machine already knows keeps its place. Later runs need no flags and change only what the portfolio changed.

A host works a project only when both sides agree: the portfolio assigns it there, and the project's store has a profile for the host (`lk config set --machine server lanes 3`, run in that project). `lk machine sync` says which project waits for a profile. The worker reads the portfolio at every check, so a project taken off a host, a new priority or a lower `lanes` applies without logging in to the host.

With a portfolio, `lk pause --machine server` pauses that host for all its projects in one commit, from any machine that uses the same portfolio. `lk pause --project <dir>` pauses one project only, through its store.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `LANEKIT_HOME` | `~/.local/share/lanekit` | store checkouts, locks, run journals, logs |
| `LANEKIT_MACHINE` | `~/.config/lanekit/machine.json` | the path of the machine file |
| `LANEKIT_FRESH_SEC` | 30 | a read command skips the fetch when the last sync is younger; 0 always fetches |
| `LANEKIT_SLOW_SYNC_SEC` | 5 | a slower sync prints which git step was slowest |
| `LANEKIT_GIT_TIMEOUT_SEC` | 120 | a fetch, push, pull or ls-remote that runs longer, a transfer still running included, fails with one line naming the remote, without the user and password of its URL; a clone gets ten times the limit, and a first store clone that runs out of time leaves no store directory, so the next sync clones again; raise it for a large transfer over a slow link; 0 turns the limit off, while a positive value under a millisecond counts as one millisecond and never turns it off; anything but a number of seconds, 0 or more, is refused |
| `LANEKIT_STORE_WAIT_SEC` | 300 | how long `lk bundle` waits for the store lock while the worker that started it writes a heartbeat (see [the worker](worker.md)); past it the bundle stops and says what is left to do. A number of seconds above 0, decimals allowed; another value stops `lk bundle` before it does anything |
| `NO_COLOR` | unset | turns colour off |
