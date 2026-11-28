# lanekit

lanekit plans and coordinates work on a software project that is worked in several places at once. The places are persistent clones of the repository, called lanes, on one machine or on several. People and coding agents use the same commands.

The plan lives in a plain git repository, the store. It holds tasks, questions and plans as small Markdown files. There is no server and no database. Every command syncs the store first. Every change is one commit, pushed at once.

lanekit is a command line tool, `lk`. It needs Node 22 or newer and has no dependencies.

The documentation is in [docs/](docs/index.md): getting started, working through an agent, concepts, the daily loop, the worker, the console and configuration, one page each, and [every command](docs/commands.md).

## The problem

Say you work on one project in three clones at the same time, and some of them are on another machine. Or some of the work is done by coding agents. Then you need answers to simple questions:

- What is each clone working on right now?
- What may be started next, given what depends on what?
- Which two tasks would edit the same files?
- What is waiting for a decision from a person?
- How far along is the project, and when will it be done?

A plain task list does not answer these, and a hosted tracker needs an account and a network for every small change. lanekit keeps the answers in git, next to your code, and works offline for reading.

## Install

Clone this repository and link the entry file:

```
git clone <this repository> lanekit
cd lanekit
npm link
```

Or link it by hand:

```
ln -s "$PWD/bin/lk.mjs" ~/bin/lk
```

Check it with `lk help`.

## Try it

`lk demo` makes a throwaway workspace with a sample plan, so `lk`, `lk ui` and `lk plan show greeter` have something real to show in a minute:

```
lk demo ~/lanekit-demo
cd ~/lanekit-demo
lk
```

<!-- sample:overview -->
```text
$ lk
demo  ·  laptop  ·  2026-01-15 09:30 UTC  ·  synced 0m ago
hint: 2 questions wait on you: lk ui

Now
laptop:a  DEMO-0006  Greet in the language of the machine  1h
laptop:b  1 in review, oldest 8h, 1 needs a look: lk results

Plans
greeter  █████▓▓▓▓▓▓░░░░░░░░░   27%  3/11  3 in flight  waiting on user (2)  Greeter 1.0
overall  █████▓▓▓▓▓▓░░░░░░░░░   27%  landed in 7 days: 3

Needs you (2)
Colour the greeting                                                                        DEMO-0007
Which licence does the greeter carry?                                                      DEMO-0013

Next up
Print usage with --help                                                                    DEMO-0008
Read defaults from a config file                                                           DEMO-0009

Hosts
laptop  working  DEMO-0006 1h  no heartbeat

Lanes and hosts
laptop      1 working  7d 3  14d 3  claim to review n/a  claim to landed 6h  share 100%
  laptop:a  DEMO-0006 1h  no history yet
  laptop:b  idle since 2026-01-14 21:30  no history yet
```
<!-- /sample -->

`lk next` lists what may be started:

<!-- sample:next -->
```text
$ lk next
DEMO-0008  p50  stamp=-  paths=src/help.mjs  Print usage with --help
DEMO-0009  p50  stamp=-  paths=src/config.mjs  Read defaults from a config file
```
<!-- /sample -->

The demo holds a plan of a dozen tasks in every state, a local store and the lanes `a` and `b` of a tiny sample repository, all under the folder you name. It registers the project `demo` and its lanes in your machine file. `lk demo --remove ~/lanekit-demo` deletes the folder and those entries.

## Quick start

This takes about five minutes. It uses a demo project and a local bare repository as the store, so nothing needs hosting. The outputs below are real; ids and times differ on your machine.

Create a demo project with a remote for the code. The remote is needed because lanes clone from `origin`:

```
mkdir -p ~/dev && cd ~/dev
mkdir demo && cd demo
git init -b main && echo hi > README.md && git add . && git commit -m init
git init --bare ../demo-origin.git
git remote add origin ../demo-origin.git && git push origin main
```

Tell lanekit the name of this machine and who you are. This step is optional. Without it, lanekit uses the host name and the user name `user`:

```
mkdir -p ~/.config/lanekit
echo '{ "machine": "laptop", "user": "sam" }' > ~/.config/lanekit/machine.json
```

Set the project up. `lk init` reads the checkout and the machine, and asks for each value with what it found as the default: the workspace folder, the project name, the store, the id prefix, the base branch, the gate (the `test` script), the precheck (the `lint` script), the lane setup (`<package manager> install`) and how many tasks this machine works at once (from its cores and memory). `--yes` takes every default, and a flag answers its question:

```
$ lk init --yes
initialised demo: workspace ~/dev/demo-workspace, store at ~/dev/demo-origin.git (lanekit/store), machine laptop
lane a at ~/dev/demo-workspace/lanes/a: cd there, then lk new task --title "<what>" and lk start
```

It made the workspace `~/dev/demo-workspace` with a clone of the project in `code/` and the first lane in `lanes/a`, the store on the branch `lanekit/store` of the project's remote (a branch with a history of its own; `--store <remote or path>` puts the store in a repository of its own, created as a bare repository when the path is missing), the project settings and this machine's profile in the store, and it registered the project and the lane in the machine file. Nothing is written to the project's branches. On another machine, `lk init --machine` in a checkout of the project (or `lk init --machine --repo <remote>` in an empty folder) joins the store that exists and adds that machine's profile.

Work in the lane:

```
cd ~/dev/demo-workspace/lanes/a
```

Make a plan with two phases, two tasks and a question that blocks the second task:

```
$ lk new plan --id launch --title "Launch the demo" --phases build,ship
launch
$ lk new task --title "Write the parser" --plan launch --phase build --estimate 3 --summary "Read instrument files"
DEMO-0001
$ lk new task --title "Add the report page" --plan launch --phase ship --depends DEMO-0001
DEMO-0002
$ lk ask --title "Which vendor do we pick?" --who sam --blocks DEMO-0002
DEMO-0003
```

See what may be started:

```
$ lk next
DEMO-0001  p50  stamp=-  paths=-  Write the parser
```

Start it. `lk start` claims the task, puts the lane on a branch `lane/a` cut from the land branch and prints the task:

```
$ lk start
---
id: DEMO-0001
kind: task
title: Write the parser
state: claimed
plan: launch
phase: build
estimate: 3
summary: Read instrument files
created: 2026-11-18
claimed_by: laptop:a
claimed_at: 2026-11-18T01:49:51.181Z
---
```

Do the work and commit it. Then land it. `lk land` rebases onto the land branch, runs the gate commands (none here), pushes without force and marks the task landed:

```
$ echo parser > parser.txt && git add . && git commit -m "feat: parser"
$ lk land
landed ccadc1e191d4cb99ad35cebac5ba790e9ed97a4c..79fab2fce18251aa1529eb13562af8ac5cc58abd on main
```

Look at the plan:

```
$ lk plans
plan launch [proposed] Launch the demo  ████████░░ 75%
  build: landed 1  ██████████ 100%
  ship: open 1  ░░░░░░░░░░ 0%
    DEMO-0002 open Add the report page  needs=DEMO-0003
(no plan)  ░░░░░░░░░░ nothing planned
  (no phase): open 1  ░░░░░░░░░░ nothing planned
    DEMO-0003 open Which vendor do we pick?  waits_on=sam
```

The second task is blocked by the open question. Answer it with `lk answer DEMO-0003 "Vendor A"` and the task becomes eligible. Run `lk` with no arguments to see the dashboard.

## Concepts

**Store.** A git repository that holds the plan. It has `items/`, `plans/` and `counters.json`. The checkout lives under `~/.local/share/lanekit/stores/<project>` (set `LANEKIT_HOME` to move it). You can edit the files by hand; the next command commits manual changes as `edit: manual changes`. `lk check` validates everything.

**Items, questions and plans.** An item is a Markdown file with a frontmatter block. There are three kinds. A *task* is work to do. A *question* is something a person must decide; a question can block tasks. A *plan* groups tasks and questions and may split them into ordered *phases*. Ids look like `DEMO-0003` and stay unique across machines. Tasks, questions and plans can depend on each other with `depends_on`. A task is *eligible* when it is `open`, all its dependencies are resolved, it waits on nobody, it fits the lane kind and it does not touch the same `paths` as a task that is claimed or in review.

**Task states.** `open`, `claimed`, `needs-input`, `review`, `landed`, `dropped`. A question is `open`, `answered` or `dropped`. A plan is `draft`, `proposed`, `active`, `paused`, `done` or `dropped`; the workers take no task of a draft, paused, done or dropped plan. A plan can be sequenced after another plan, a phase of one, or an item with `lk plan after <key> add <ref>`: its tasks wait until that is over. This is the owner's order and does not touch `depends_on`.

**Lanes.** A lane is a persistent clone of the project with a name, a kind (`dev` or `server`) and an actor name, `<machine>:<lane>`. A lane works on one task at a time. Machines know their lanes from `machine.json`.

**Claim and land.** `lk claim` marks a task as yours; two machines that claim the same task cannot both win, because the store is a git remote and the second push is rejected. `lk start` claims for the current lane and prepares the branch. `lk land` integrates the work and marks the task landed. A *gate* is a list of commands, such as `npm test`, that must pass before anything is pushed. A task may also go to `review` first with `lk done`, and be landed later.

**Land branch.** All landing goes through one branch, `landBranch`. By default it is `integrationBranch`. If you set it to a different branch, lanekit never pushes to `integrationBranch`; a person merges `landBranch` into it.

**Stacking.** Task B depends on task A, and A is in `review`, not yet landed. `lk claim B --stacked` lets work on B start anyway. B records `stacked_on: [A]`, and `lk start B --stacked` cuts the lane from A's review branch. `lk check` warns if A is later rejected.

**Questions and the inbox.** `lk ask` creates a question and makes tasks depend on it. `lk block` moves a claimed task to `needs-input` with a question. `lk inbox` lists what is waiting, most-blocking first. `lk answer` resolves it.

**Questions with options.** A question a person can answer in one word carries its options and a recommendation:

```
$ lk ask --title "Which parser should the importer use?" --who sam --blocks DEMO-0001,DEMO-0002 \
    --option "A=Keep the current parser" --option "B=Rewrite it, with tests" --default A
DEMO-0003
$ lk inbox --who sam --format md
1 open question, most blocking first.

1. Which parser should the importer use?
   - Blocks 2: Import CSV files; Import JSON files
   - A) Keep the current parser
   - B) Rewrite it, with tests
   - Recommended: A

Reply with the question number and an option, for example "1 A", or answer in your own words.
$ lk answer DEMO-0003 B
DEMO-0003 -> answered: B) Rewrite it, with tests
```

The digest has no ids (add `--ids` for them) and no actor or machine names, so it can be pasted into a message. `lk answer` with a bare option key records the key in `answer_option` and the option's text as the answer; anything else is free text. `lk block` takes the same `--option` and `--default`, and a plan document takes `options` and `recommended` on a `question:` stanza.

**Dashboard.** `lk` with no arguments shows who holds what, plan progress, what needs you and what is next. See the samples below.

**Progress and forecast.** Every task has a weight: its `estimate`, or a weight derived from how long similar landed tasks took, or 1. Plans report percent done by weight. The forecast divides the remaining weight by the speed of the last 14 days and shows a range of dates. With fewer than 3 landings in that window it says "no forecast yet". Nothing is written back to the store.

**Reports.** `lk report` writes a progress report as Markdown or as one HTML file, for the team or for a client. The client version has no ids, no names of people or machines, and hides internal work.

**Portfolio and priority.** A machine can host several projects. `machine.json` lists them with an integer `priority` (lower is more important) and an optional `group` label. `lk portfolio` shows all of them by priority, each with its hosts. The unattended runner yields to a project with a smaller priority number when the machine is at its lane limit.

**Isolation rule.** One store per project, each with its own remote. lanekit never copies item text from one store to another. Cross-project views are computed and printed locally; `lk portfolio` only reads.

**The unattended runner.** `lk run` works `server` lanes, and `dev` lanes no session is in, without a person, for every project of the machine: it takes a task, runs an agent to implement it, optionally runs a review agent, runs the gate and publishes the commits for a person to accept. See Unattended runner.

## Sample output

All samples come from a demo project with invented data. Colour is used only on a terminal; these are plain.

`lk` (the same as `lk status`), the dashboard. Lane `laptop:a` holds a task, `laptop:b` has one in review and a second stacked on it:

```
demo  ·  laptop  ·  2026-11-18 09:30 UTC  ·  synced 0m ago
hint: 1 question waits on you: lk ui

Now
laptop:a  DEMO-0004  Add the summary table  0m
laptop:b  DEMO-0008  Collect feedback  stacked on DEMO-0007  0m
laptop:b  1 in review, oldest 0m

Plans
alpha    ████████████▓▓▓░░░░░   61%  8/13 pts  1 in flight  waiting on client (1)  Alpha release
beta     ▓▓▓▓▓▓▓▓▓▓▓▓▓░░░░░░░    0%  0/3  2 in flight  waiting on sam (1)  Beta programme
overall  ██████████▓▓▓▓▓░░░░░   50%  landed in 7 days: 3
plans not listed: 1 done (lk plans)

Needs you (1)
Which vendor do we pick for the audit?                                           DEMO-0011  blocks 1
waiting on others: client 1 (blocks 2)

Gaps
4 open: 1 blocking, 2 deferred, 1 watch  ·  1 not re-verified
last 14 days: 2 opened, 1 closed
  GAP-0003  The summary table rounds half values down.

Next up
no eligible tasks
```

`█` is landed work, `▓` is work in flight and `░` is the rest. The header names the machine, the time and how long ago the store was synced. "Now" has one row per claimed task, with how long it has been held and a `stale?` mark after 24 hours, and one line per lane for its tasks in review: how many, how old the oldest is and how many need a look. Landed work is never listed. "Plans" has one line per plan with work left, the first six; finished, dropped, complete and empty plans fold into one line (`lk plans` has every plan). There is no forecast here: `lk plan show` and `lk report` have it. Up to three `hint:` lines name a command worth running: review work that is already merged (`lk reconcile --apply`), questions that wait on you (`lk ui`), a configured branch that origin does not have, and work that only a stronger session may take. "Waiting on others" groups open questions and needs-input tasks that wait on someone other than you, with the number of items they block. "Gaps" appears when the project has a gap register.

`lk ui` is the same dashboard as a console you move through: four tabs (Overview, Plans, Inbox, Lanes) and a fifth, Hosts, when the machine names a portfolio, arrows or `j`/`k` to mark a row, `enter` for the item, plan or lane behind it, a number key to answer a question in the Inbox, `?` for every key and `q` to quit. On the Plans tab you steer the plans without an agent: `u` and `d` move a plan up and down, `p` pauses it, `c` resumes it, `x` drops it, `o` reopens it, `w` sends it back to draft with a note, `a` edits what it comes after and `n` starts a draft; in the detail of an item `p` sets its priority and `t` its tier. Each is the same store commit as the command. With a portfolio there is a fifth tab, Hosts: every host with its state, its task and heartbeat age, and its projects in the order it works them (a `*` marks the host's own priority); `p` and `c` pause and resume the host or the marked project on it, `u` and `d` move a project up and down, `n` sets its lanes, `a` assigns a project and `x` removes one, each the same portfolio commit as `lk host` and `lk project priority`. It redraws from the local checkout every 5 seconds and syncs in the background every 30.

`lk plans`:

```
plan alpha [proposed] Alpha release  ██████▓▓░░ 61%
  build: landed 3, claimed 1  ████████▓▓ 80%
    DEMO-0004 claimed Add the summary table
  ship: open 2  ░░░░░░░░░░ 0%
    DEMO-0005 open Export results to CSV  needs=DEMO-0010
    DEMO-0006 open Write the user guide  needs=DEMO-0005
plan beta [proposed] Beta programme  ▓▓▓▓▓▓▓░░░ 0%
  (no phase): review 1, claimed 1, open 1  ▓▓▓▓▓▓▓░░░ 0%
    DEMO-0007 review Invite the first testers
    DEMO-0008 claimed Collect feedback  needs=DEMO-0007
    DEMO-0009 open Plan the licence audit  needs=DEMO-0011
(no plan)  ░░░░░░░░░░ nothing planned
  (no phase): open 2  ░░░░░░░░░░ nothing planned
    DEMO-0010 open Which export format does the client want?  waits_on=client
    DEMO-0011 open Which vendor do we pick for the audit?  waits_on=sam
```

`lk portfolio`, with two projects on the machine:

```
demo       ██████████▓▓▓▓▓░░░░░   50%  3 in flight  1 item waiting on you
           next: nothing eligible
site  web  ░░░░░░░░░░░░░░░░░░░░  nothing planned  0 in flight  0 items waiting on you
           next: Draft the landing page
```

When the projects have hosts, each project lists them under its `next:` line, one per host, idle ones too:

```
demo  ░░░░░░░░░░░░░░░░░░░░  nothing planned  0 in flight  0 items waiting on you
      next: Print usage with --help
      laptop  working  DEMO-0006 1h  heartbeat 2m ago
      server  idle  for 5h  heartbeat 4m ago
      hint: 1 eligible task no assigned host may take: DEMO-0012 (needs gpu)
```

The hosts of a project are the ones the portfolio assigns to it, or, without a portfolio, the ones its store has a profile for. A host is `working`, `idle`, `paused`, `no heartbeat` (its worker's heartbeat is older than 20 minutes) or `no profile` (assigned, but the store has none). The hint names eligible tasks that every assigned host refuses, with the reason: `tier <t>`, `role <r>`, `needs <word>` or `no profile for <host>`. The dashboard and the console Overview list every host the store has a profile for under **Hosts**.

`lk report --audience client`:

```
# demo progress report

Generated 2026-11-18. Changes since 2026-11-11.

## Overall

`██████████▓▓▓▓▓░░░░░` 50% (3 of 9 items)

Forecast: expected 2026-11-28 to 2026-12-08 (4 of the remaining 8 wait on answers)

## Alpha release

`████████████▓▓▓░░░░░` 61% (3 of 6 items)

Forecast: expected 2026-11-24 to 2026-11-30 (3 of the remaining 5 wait on answers)

**Delivered since 2026-11-11**

- Automated builds
- Read instrument files
- Show bad rows

**In progress**

- Summary table

**Waiting on**

- Waiting on client: Which export format does the client want?

## Beta programme

`▓▓▓▓▓▓▓▓▓▓▓▓▓░░░░░░░` 0% (0 of 3 items)

Forecast: expected 2026-11-22 to 2026-11-25 (1 of the remaining 3 wait on answers)

**In progress**

- Tester onboarding
- Feedback form

**Waiting on**

- Waiting on sam: Which vendor do we pick for the audit?

---

The forecast divides the remaining work by the average work landed per day over the last 14 days and shows a range from 1.3 times to 0.7 times that speed; with fewer than three recent landings no date is shown.
```

The `team` report adds item ids, actors, blockers and stale claims, for example `Read the instrument file format (DEMO-0002, laptop:a)`.

## Command reference

Every command accepts `--json` for machine-readable output and `--project <dir>` to start the search for `lanekit.json` in another directory (`lk init` and `lk run` read `--project` as a project name). Read commands also accept `--offline`, which skips the sync. Exit codes: 0 ok, 1 usage or validation error, 2 operation refused (for example a lost claim race). `lk <command> --help` prints the usage of one command. `lk --version` prints the version of the lk you run.

This table is generated from the `meta` block of each command.

**Store and items**

| Command | What it does |
| --- | --- |
| `lk store init` | Create the store layout in an empty remote |
| `lk sync` | Sync the store checkout with its remote; rewrite the workspace guide when it changed |
| `lk config get [--machine <name>] [<key>]` | Print the project settings, or with --machine that machine's profile, or one key of them, and where they are read from |
| `lk config set [--machine <name>] <key> <value> \| lk config set [--machine <name>] <key> --unset` | Change one project setting in the store by dotted key, or with --machine one key of that machine's profile; the value is JSON, or a plain string |
| `lk config migrate [--workspace <dir>]` | Move the settings of lanekit.json into the store; write the workspace file that finds the store |
| `lk workspace sync [--force]` | Write the workspace AGENTS.md from the store's guide, and a CLAUDE.md that imports it |
| `lk new <task\|question\|plan> --title <text> [--id <slug>] [--plan <key>] [--phase <p>] [--phases a,b] [--depends a,b] [--waits-on <who>] [--lane dev\|server\|any] [--stamp <s>] [--role <word>] [--tier <t>] [--effort <e>] [--paths a,b] [--needs a,b] [--closes a,b] [--exit <s>] [--priority <n>] [--estimate <points>] [--summary <text>] [--internal] [--body <text>]`<br>`lk new --batch <file.json>` | Create an item, or many with --batch |
| `lk id <PREFIX> [-n N]` | Allocate N ids for a prefix |
| `lk show <id>` | Print an item file |
| `lk set <id> <key>=<value>...` | Edit frontmatter keys; an empty value removes the key |
| `lk check` | Validate the whole store; warn about stale claims and reviews |

**Plans and gaps**

| Command | What it does |
| --- | --- |
| `lk plan check <file>` | Validate a plan document against the store without writing, then print the waves its tasks can run in |
| `lk plan apply <file> [--dry-run] [--drop-dependency <id>]...` | Create or update the plan and its items from a plan document in one commit |
| `lk plan show <key> [--format md]` | A plan with live state: per phase a bar, percent, forecast and each item, then the waves of what is left |
| `lk plan export <key> [--out <file>]` | Write a plan document from a plan in the store |
| `lk plan pause\|resume\|drop\|reopen\|done\|rework <key> [--note <text>]` | Move a plan between draft, proposed, active, paused, done and dropped, or start a draft plan |
| `lk plan after <key> [add\|rm <ref>]` | The owner's sequencing: the plan's tasks wait until each <plan>, <plan>:<phase> or <id> it is after is over; without add or rm, list the entries |
| `lk plan new --draft <title> [--body <text> \| --edit]` | Move a plan between draft, proposed, active, paused, done and dropped, or start a draft plan |
| `lk gap new --sev <s> --surface a,b --title <text> [--safe <text>] [--closed-by <text>]` | Allocate a gap id in the store and write the gap file in the working tree |
| `lk gap list [<path>...] [--sev <s>] [--all]` | Open gaps whose surface overlaps the paths, most severe first |
| `lk gap show <id>` | Print a gap file, open or closed |
| `lk gap close <id> [--note <text>]` | Move an open gap to closed/, stamp closed, record what proved it |
| `lk gap verify <id>` | Set verified to today: you confirmed the gap against the code |
| `lk gap check` | Validate every gap file of the project register |

**Finding and doing work**

| Command | What it does |
| --- | --- |
| `lk next [--lane dev\|server] [-n N]` | The first N eligible tasks, or claim the first one with --take |
| `lk next --take --max-tier <t> [--as <actor>] [--lane dev\|server] [--skip <ids>] [--allow-held]` | The first N eligible tasks, or claim the first one with --take |
| `lk claim <id> [--as <actor>] [--stacked] [--tier <t>]` | Claim an eligible task |
| `lk release <id>` | Give a claimed task back |
| `lk note <id> <text>` | Append a dated line under ## Log of an item |
| `lk park <id> --note <text> [--patch <file>]` | Give a claimed task back with a note that says where its work is |
| `lk done <id> [--landed] [--commits <range>] [--result <text>] [--result-file <path>] [--note <text>] [--nothing-to-merge] [--force]` | Move a task to review, or to landed with --landed |
| `lk block <id> --question <text> [--who <name>] [--option <key>=<text>]... [--default <key>]` | Move a claimed task to needs-input |
| `lk ask --title <text> --who <name> [--blocks a,b] [--body <text>] [--option <key>=<text>]... [--default <key>]` | Create a question and make the listed items depend on it |
| `lk answer <id> <key or text> [--note <text>]` | Answer a question or a needs-input task; an option key selects that option |
| `lk inbox [--who <name>] [--format md] [--ids]` | Open questions and needs-input tasks, most-blocking first; --format md is a digest to send to a person |
| `lk ui [--tab overview\|plans\|inbox\|lanes\|hosts] [--who <name>]` | The console: the dashboard, the plans, your inbox, the lanes and, with a portfolio, the hosts in tabs, with the detail of each row; without a terminal, print one tab (the inbox unless --tab names another) |

**Seeing progress**

| Command | What it does |
| --- | --- |
| `lk` | Dashboard: who is working on what, plan progress, what needs you, what is next |
| `lk status [--brief [--lane]]` | The dashboard of bare lk; --brief is a few lines for an agent, and with --lane nothing outside a lane |
| `lk plans [--plan <key>]` | Per plan and phase: counts by state and every open item |
| `lk graph [--plan <key>]` | Mermaid flowchart of items and dependencies |
| `lk report [--audience team\|client] [--format md\|html] [--out <file>] [--since <YYYY-MM-DD>] [--plan <key>]` | Progress report for colleagues or a client, as Markdown or one HTML file |
| `lk status-page [--out <path in store>]` | Write the dashboard, results and inbox digest as a Markdown page into the store |
| `lk portfolio [--group <g>]` | Every registered project on this machine by priority: progress, what waits on you, what is next, and its hosts with what each is doing |
| `lk machine sync [--portfolio <remote>] [--branch <branch>] [--root <dir>] [--name <machine>]` | Set this machine up from the portfolio: a workspace and lanes for each project it assigns here, and the machine file written from it |

**Setup, lanes and services**

| Command | What it does |
| --- | --- |
| `lk demo [<dir>] [--remove]` | Make a throwaway workspace with a local store, a sample plan of a dozen tasks in every state and two lanes of a sample repository; --remove deletes it |
| `lk init [--yes] [--machine] [--repo <remote>] [--workspace <dir>] [--project <name>] [--prefix <PFX>] [--store branch\|<remote or path>] [--base <branch>] [--priority <n>] [--group <label>]` | Set a project up: detect its settings and ask for each, make the workspace, the store and its settings, register this machine and create the first lane; --machine joins a store that exists |
| `lk lane add <name> [--path <dir>] [--kind dev\|server] [--own [--worker]]` | Register an existing checkout as a lane; --own for the project's own checkout, --worker to let lk run work in it |
| `lk lane create <name> [--kind dev\|server] [--path <dir>]` | Clone the project, run lane setup, register the lane |
| `lk lane list` | List the lanes of this project |
| `lk lane free` | Print the first free lane: no claim, a clean tree, no unpushed commits |
| `lk lane remove <name>` | Unregister a lane (the directory stays) |
| `lk up` | Run services.up and record the active project |
| `lk down` | Run services.down and clear the active project |

**Starting and landing**

| Command | What it does |
| --- | --- |
| `lk start [<id>] [--stacked] [--tier <t>]` | Claim a task and reset the lane branch; at the workspace root, in the first free lane |
| `lk land [--no-item] [--to <branch>] [--force]` | Inside a lane: rebase, gate, push, mark the task landed |
| `lk reconcile [--into <branch>]... [--apply] [--accept <ids>]` | Land the tasks in review whose work git shows as merged; a dry run without --apply |

**Agents**

| Command | What it does |
| --- | --- |
| `lk brief <id> [--budget <chars>] [--format md\|json]` | One document with everything needed to do one task, or to review it |
| `lk agent-guide [--format md] [--hook]` | Print the guide for an agent working in a lane; --hook prints the session hook that shows an agent the status |
| `lk precheck` | Inside a lane: run the project's precheck commands and record the pass on the claimed task |
| `lk exclusive [--name <lock>] [--wait <seconds>] -- <command...>` | Run a command while holding a machine-wide lock; wait for the other lane's turn |
| `lk results [--since <date\|duration>] [--all]` | Tasks that reached review or landed since you last looked, those needing attention in full |

**Unattended runner**

| Command | What it does |
| --- | --- |
| `lk run [--once] [--until-empty] [--lane <name>] [--project <name>]... [--plan <id>]... [--tasks <n>] [--for <duration>] [--until <time>]` | The worker of this machine: for every project registered here it fills the free lanes by priority and takes each task through implement, review, gate and publish for review; --lane or a lane's folder narrows it to one lane, --project and --plan to some projects or plans, --tasks, --for and --until bound the run |
| `lk worker install\|uninstall\|start\|stop\|status\|logs [--now] [--dry-run] [--lines <n>] [--no-follow]` | Run the worker as a service of this account, a systemd user service or a launchd agent: install, uninstall, start, status, logs; stop lets the running tasks finish, stop --now parks them with their work |
| `lk pause [--machine <name>] [--until <ISO time>] [--reason <text>]` | Pause the worker of a machine (default: this one) until resumed or the given time: for all its projects through the portfolio, without one in this project |
| `lk resume [--machine <name>]` | Resume the worker of a machine (default: this one) |
| `lk host list [--project <p>]` | The hosts of the portfolio: list them with their state and projects, pause or resume a host or one project on it, assign a project to a host or take it off, set the lanes a host works a project with; each change is one portfolio commit |
| `lk host pause\|resume <host> [--project <p>] [--until <ISO time>] [--reason <text>]` | The hosts of the portfolio: list them with their state and projects, pause or resume a host or one project on it, assign a project to a host or take it off, set the lanes a host works a project with; each change is one portfolio commit |
| `lk host assign\|unassign <host> --project <p> [--lanes <n>] [--kind dev\|server]` | The hosts of the portfolio: list them with their state and projects, pause or resume a host or one project on it, assign a project to a host or take it off, set the lanes a host works a project with; each change is one portfolio commit |
| `lk host lanes <host> <n> --project <p>` | The hosts of the portfolio: list them with their state and projects, pause or resume a host or one project on it, assign a project to a host or take it off, set the lanes a host works a project with; each change is one portfolio commit |
| `lk project priority <project> <n\|none> [--host <host>]` | Set a project's priority in the portfolio, or with --host that host's own priority for it (none removes it); lower is more important |
| `lk bundle [--plan <key>] [--dry-run]` | Inside a free dev lane: merge every ready task in review into the work branch as one gated bundle commit |
| `lk accept <id> [--force]` | Inside a dev lane: land the work the runner published for review |
| `lk reject <id> --note <text>` | Send a task in review back to open with a note |


Notes on a few commands:

- `lk new --batch <file.json>` reads a JSON array of entries with the same keys as the item file. An entry may have a `ref`; `depends_on` and `plan` in other entries may name it, and lanekit replaces it with the allocated id. It prints the `ref -> id` map.
- `lk set <id> <key>=<value>...` validates like `lk check`. An empty value removes the key. `id` and `kind` cannot be changed.
- `lk claim <id> --stacked` also accepts a task whose open dependencies are all tasks in `review`.
- `lk done <id>` moves a claimed task to `review`. With `--landed` it moves to `landed` and records the commit range. Inside a lane, when the lane has no commit past `origin/<landBranch>` and `origin/review/<id>` does not exist, there is nothing to merge: a task that declares no `paths` lands at once, with a run record that says so (read-only reviews, dry runs, notes); a task that declares `paths` is refused with a hint, and `--nothing-to-merge` lands it anyway. `--commits`, or running outside a lane, skips the check.
- `lk land --to <branch>` pushes to another branch. `lk land --no-item` lands without a task.
- `lk reconcile` is for work that was merged outside lanekit, for example by hand on the git host. It fetches, then compares every task in `review` with `origin/<landBranch>`, `origin/<integrationBranch>` and each `--into <branch>`, and prints a table: `merged` (the review branch, or the commit recorded by `lk done` when the branch is gone, is in the target), `partly merged` (the branch moved on after a merge), `candidate` (only a commit subject or a renamed branch names the task) and `no evidence`. It writes nothing until you pass `--apply`, which marks the `merged` tasks landed in one store commit, with the time of the merge as `landed_at`. A candidate lands only when you name it: `--apply --accept DEMO-0007,DEMO-0009`. A partly merged task is never landed. It deletes no branch, and a second run prints `nothing to reconcile`.
- `lk bundle` lands review work in bulk. It takes each task in `review` that has a pushed branch, no red result and a passing precheck for that tip, merges them into a scratch copy of the work branch (with the base branch merged in first), runs the gate once, and pushes one `bundle: <ids>` merge commit, so a bundle can be reverted alone. A task whose merge conflicts, or that changes a serial path the work branch also changed, goes back to `open` as `lk reject` does. On a red gate the bundle is split in order until the red task is found and sent back; after `bundle.maxGates` gate runs the rest stays in review. `lk bundle --dry-run` shows what it would take and why the other tasks wait.
- `lk up` first stops another active project on this machine, unless that project has a task claimed from this machine.

## Item format

An item is a file with a frontmatter block between `---` lines, then a free body. The frontmatter is not YAML. Each line is `key: value`. A value is a bare scalar, a double-quoted string, or an inline list such as `[a, "b, c", d]`.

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

Keys: `id`, `kind`, `title`, `handle`, `state`, `plan`, `phase`, `phases` (plans), `depends_on`, `waits_on`, `lane` (`dev`, `server`, `any`), `stamp`, `role`, `tier`, `effort`, `paths`, `needs` (what the host must provide, such as `docker`; a machine takes the task only when its profile `provides` it), `closes`, `exit`, `priority` (lower runs first, default 50; on a plan it orders plans in views), `estimate` (a positive number), `summary` (one plain sentence for reports, no ids), `internal` (`true` hides the item or plan from client reports), `options` and `recommended` (questions and tasks: a list of `<key>=<text>` and one of its keys) and `created`. lanekit sets `claimed_by`, `claimed_at`, `review_at`, `landed_at`, `answered_at`, `answer_option`, `stacked_on`, `result_red`, `precheck` and the `agent_*` usage keys. An unknown key is an error in `lk check`. SPEC.md has the full rules.

An id is resolved when its task is `landed`, its question `answered`, its plan `done`, or its gap closed. `dropped` is not resolved.

A *gap* is a known shortcoming recorded as a file in the project repo. Tasks can depend on a gap id or list it in `closes`. See Gaps below.

## Plans

A plan is a Markdown file you write anywhere, usually in the project repo. The front matter holds the plan. One fenced block with the info string `lanekit` holds its work breakdown: the tasks and questions, each with a local handle. `lk plan apply` turns the file into a plan and items in the store, in one commit.

````
---
key: launch
title: Launch the demo
summary: First release
priority: 10
phases: [build, ship]
---

Free prose here. The store keeps it as the plan body.

```lanekit
task: reader-csv
title: Read CSV
phase: build
paths: [src/reader/]
exit: the reader tests pass

task: report-page
title: Add the report page
phase: ship
depends: [reader-csv]
paths: [src/report/]
exit: the page renders

question: vendor
title: Which vendor do we pick?
phase: ship
waits_on: sam
```
````

Each stanza is a block of `key: value` lines, separated from the next by a blank line. It starts with `task:` or `question:` and a handle. Values use the same grammar as item files: a bare scalar, a quoted string or an inline list. `depends` names handles of this plan or existing item ids.

Check the file against the store. Nothing is written:

```
$ lk plan check plan.md
ok: 3 entries, 0 warning(s)
waves: the tasks of one wave can run in parallel; a -> b share paths and run one after another
wave 1
  reader-csv
wave 2
  report-page
```

After the checks come the waves, which is what a lead fans work out by: wave 1 holds the tasks with no unresolved dependency, wave 2 those that depend only on wave 1, and so on. Inside a wave, tasks whose `paths` overlap are printed as a chain `a -> b` that must run one after another. A question does not take a wave; a wave whose tasks depend on an open question, or on an unresolved item outside the plan, says `gated by` it. `--json` carries the same structure.

Apply it. `--dry-run` prints the same list and writes nothing:

```
$ lk plan apply plan.md
new plan launch: "Launch the demo"
new task reader-csv: "Read CSV"
new task report-page: "Add the report page"
new question vendor: "Which vendor do we pick?"
applied in one commit; wrote 3 id(s) into plan.md
```

The first apply allocates an id for every handle and writes it back into the file, so the file stays the single source. Only the header lines change:

```
task: reader-csv = DEMO-0001
task: report-page = DEMO-0002
question: vendor = DEMO-0003
```

Edit the file and apply again. The document wins for the fields it holds, and each change is printed. State, claims and landing times belong to the workflow and are never touched. A new handle gets a new id. An item you delete from the file is reported, not deleted:

```
$ lk plan apply plan.md
DEMO-0001 title: "Read CSV" -> "Read CSVs"
removed from the plan: DEMO-0003 "Which vendor do we pick?" (open); to drop it run: lk set DEMO-0003 state=dropped
applied in one commit
```

Applying a file that has not changed prints `no changes` and makes no commit. `lk plan show launch` prints the plan with live state, and `--format md` prints a document you can paste into a status update:

```
$ lk plan show launch
plan launch [proposed] Launch the demo  ▓▓▓▓▓░░░░░ 0%  no forecast yet
  build  ▓▓▓▓▓▓▓▓▓▓ 0%  no forecast yet
    DEMO-0001 claimed (laptop:a)  Read CSVs
  ship  ░░░░░░░░░░ 0%  no forecast yet
    DEMO-0002 open  Add the report page  waits on DEMO-0001
    DEMO-0003 open  Which vendor do we pick?  waits on sam
waves: the tasks of one wave can run in parallel; a -> b share paths and run one after another
wave 1
  DEMO-0001
wave 2
  DEMO-0002
```

A plan that was made with `lk new` can move to this format. `lk plan export launch --out plan.md` writes the document, with handles such as `task-1`, and applying it is a no-op. SPEC.md has the exact grammar and every check.

## Gaps

A gap is a known shortcoming recorded next to the code it concerns. Gaps live in the project repo, not in the store, one file per gap: `<gaps.dir>/<id>.md` while open and `<gaps.dir>/closed/<id>.md` once closed. Turn them on in `lanekit.json`:

```json
{ "gaps": { "dir": "docs/gaps", "prefix": "GAP" } }
```

A gap file:

```
---
id: GAP-0001
sev: deferred
surface: [src/parser/]
verified: 2026-11-18
---

## Gap

The parser skips rows that have a trailing comma.

## Safe to do anyway

Read files without trailing commas.

## Closed by

A parser test with a trailing comma passes.
```

`sev` is `blocking`, `deferred` or `watch` (configurable; the first is the most severe). `surface` lists the paths or directories the gap concerns. `verified` is the date you last confirmed the gap against the code. The three sections are short summaries; an optional `## Detail` section at the end holds anything else.

The commands work inside the project repo. They change the working tree and never commit: the gap file belongs to the change you are making. `lk gap new` is the exception that talks to the store, because it must hand out an id that no other lane or machine gets:

The dashboard, the reports, the portfolio and `lk gap list` read the register from `origin/<landBranch>` (as last fetched), not from the working tree, so every lane shows the same gaps; without a `landBranch` they read the working tree. `lk check` refuses a task whose `paths` cover the whole gaps directory (`docs/gaps/`, `docs/` or `.`): name the gap files the task changes instead.

```
$ lk gap new --sev deferred --surface src/parser/ --title "The parser skips rows that have a trailing comma." --safe "Read files without trailing commas." --closed-by "A parser test with a trailing comma passes."
docs/gaps/GAP-0001.md
GAP-0001 created; lk does not commit it: add it to the change it belongs to
$ lk gap list src/parser/read.js
GAP-0001  deferred  The parser skips rows that have a trailing comma.
  safe: Read files without trailing commas.
$ lk gap check
ok: 1 open and 0 closed gaps, 0 warning(s)
```

When the work is done, `lk gap close GAP-0001 --note "tests/parser.test.js reads a row with a trailing comma."` moves the file to `closed/`, adds `closed: <date>` and a `## What proved it` section. `lk gap verify GAP-0001` sets `verified` to today.

A project that wants a stricter register turns on any of five rules in `gaps`: `surfaceMustExist` (a surface path missing from the working tree is an error, not a warning), `surfaceNotIgnored` (a surface path that git ignores is an error, since CI cannot see it), `idMinDigits` (the number in an id has at least that many digits; `lk gap new` pads to it), `closedRequires` (sections a closed gap must have, such as `["What proved it"]`; `lk gap close` then needs `--note`) and `strictFiles` (any other file in the gaps directories is an error, except the names in `allow`, default `["README.md"]`). Without them the register behaves as described above.

The dashboard shows a Gaps section: open gaps by severity, the blocking ones by name, how many were not re-verified, and how many were opened and closed in the last 14 days. The trend comes from the git history of the gaps directory, so it is left out when no history is available. `lk report` adds the gap counts and blocking gaps, `lk portfolio` the number of blocking gaps per project, and `lk check` warns when a landed task `closes` a gap that is still open. `lk done --landed`, `lk land` and `lk accept` remind you of every gap the task closes that is still open. A project without a `gaps` block sees none of this.

## Agents

The commands below let a coding agent, or a person, pick up one task with one command, work at the model strength the task needs, and hand back a result that a lead reads in ten lines. Everything is computed from files, with no network beyond the store sync and no model calls.

**The status comes to the agent.** `lk agent-guide --hook` prints a Claude Code `SessionStart` hook. Merge it into your user settings (`~/.claude/settings.json`), not the project's: a session that starts inside a lane then begins with `lk status --brief` (the header, the lane's claimed task, the counts, the next tasks and the hints, under 2 KB), and a session anywhere else gets nothing.

**One task, one document.** `lk brief <id>` prints the task, its exit criterion, where to start, the plan context (only the task's phase, and only the plan text whose heading names the task), what its dependencies delivered, who waits on it, open questions with their answers, the open gaps that touch its paths and the project's standing rules. It stays within `--budget` characters (default 8000) by dropping whole sections in a fixed order and says what it dropped. For a task in `review` it is the review brief: the commit range and the builder's result, attack list first. `lk agent-guide` prints a short guide for the agent: the loop, the result file, how to ask instead of guess, what never to do. A project refers to it instead of copying it. The text is [docs/agent-guide.md](docs/agent-guide.md).

**Tiers.** A task may carry `role` (a free word), `tier` and `effort`. The tiers are an ordered list in the project file, weakest first, and each can name a model:

```json
{
  "agent": {
    "tiers": ["fast", "standard", "deep"],
    "efforts": ["low", "medium", "high"],
    "models": { "fast": "haiku", "standard": "sonnet", "deep": "opus" },
    "rules": "docs/agent-rules.md"
  }
}
```

The runner starts a task with the model of its tier. A task whose tier has no model is not started; the runner logs why and the dashboard shows it. `lk claim <id> --tier standard` and `lk start --tier standard` say what tier the session is, and refuse a task that needs a stronger one. The old free-text `stamp` such as `[assay @ high]` still works; `lk check` suggests `role` and `effort` for it, and `lk plan check` warns about a task without a `tier` once the project has an `agent` block.

**Results.** `lk done <id> --result-file result.txt` records what was built, which checks ran (`name: passed/total`), which guards were proven by breaking them, what a reviewer should attack first and what was not verified. Questions in the file become open question items in the same commit. A failing check marks the result red, and `lk done --landed`, `lk land` and `lk accept` then refuse the task unless you pass `--force`. `lk results` is the lead's digest: it prints in full only the tasks that need attention (red, open questions, unverified, a review without a structured result, stale review) and folds the rest into one line; a landed task without a result is counted there with `(no result recorded)`. The team report adds what was built and which checks ran; the client report shows nothing from results.

**Before and while working.** `lk precheck` runs the project's cheap `precheck` commands in the lane, stops at the first failure and prints only that command and the last 40 lines of its output; `lk done` warns when the last passing precheck is not for HEAD. `lk exclusive -- <command>` runs a command while holding a machine-wide lock, so two lanes take turns with a heavy command; the machine file key `runner.heavy` makes matching gate and precheck commands take the lock by themselves.

**Lanes, hosts and cost.** The dashboard and the team report show for each lane and machine what it holds, what it landed in 7 and 14 days, its median times and its share of the landed weight, and say "no history yet" below three landed tasks. The runner records turns and, when the agent reports one, the cost of each task; the team report shows medians per tier and per role. Cost is what the adapter reports and may be absent.

## Configuration

### `lanekit.json`

This file sits in the project repo. lanekit finds it by walking up from the working directory.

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
  "services": { "up": ["docker compose up -d"], "down": ["docker compose stop"] },
  "run": { "models": { "default": "sonnet" } }
}
```

| Key | Meaning |
| --- | --- |
| `project` | Required. The project name. |
| `idPrefix` | Required. Uppercase letters and digits. Ids are `<idPrefix>-<number>`. |
| `store.remote` | Required. Git URL or path of the store. |
| `store.branch` | Store branch. Default `main`. |
| `gaps` | Optional. `dir` and `prefix` of the gap files, and optionally `severities`, `blocking`, `limits`, `staleDays`, `tags` and the rules `surfaceMustExist`, `surfaceNotIgnored`, `idMinDigits`, `closedRequires`, `strictFiles` and `allow`. See Gaps and SPEC.md 12. |
| `minVersion` | Optional, `major.minor.patch`. A command that writes to the store, run by an older `lk`, is refused (exit 2); reads still work. Set it when you start using a store key that older versions would drop. |
| `branches.base` | The project's own branch (`main`, `dev`). Default: the default branch of the remote. `integrationBranch` is its old name and still works. |
| `branches.work` | The branch lanekit lands work on. Default `branches.base`. `landBranch` is its old name and still works; the rows below use the old names. |
| `branches.deleteMerged` | Optional, default `false`. `lk reconcile --apply` deletes the remote branch `review/<id>` of a landed task once `branches.base` holds it. Needs `branches.base` set under that name. |
| `branches.archiveTags` | Optional, default `false`. Push a tag `archive/<id>` at the tip of each branch before it is deleted. |
| `integrationBranch` | The branch that `landBranch` is merged into. Default for `landBranch`. |
| `landBranch` | The branch all landing goes through. Default `integrationBranch`. `lk start` cuts lanes from it; `lk land` and `lk accept` push to it. When it differs from `integrationBranch`, nothing in lanekit pushes to `integrationBranch`. Bare `lk` shows how far `landBranch` is ahead: in bundles and tasks, with the age of the oldest, once `lk bundle` has landed some. |
| `lane.setup` | Commands that `lk lane create` runs in the new clone. |
| `lane.copy` | Files that `lk lane create` copies from the project directory, if they exist. |
| `lane.pathTemplate` | Where `lk lane create` puts the clone. Default `{parent}/{dir}-lane-{lane}`, which is `<project dir>-lane-<name>`. `{parent}` is the directory above the project directory, `{dir}` its name, `{project}` the project key and `{lane}` the lane name. A project kept as `~/dev/demo/main` with lanes in `~/dev/demo/lane-a` says `{parent}/lane-{lane}`. A path inside or around another lane is refused. |
| `gate` | Commands that `lk land` runs before it pushes. The first failure stops the landing. |
| `precheck` | Cheap commands that `lk precheck` runs in a lane, with the same placeholders as `gate`. The runner runs them before it publishes for review. |
| `sets` | Named lighter check sets, `{ "<name>": { "gate": [...], "precheck": [...] } }`. A machine profile picks one with `set`. See "Machine profiles". |
| `serialPaths` | Paths where two branches cannot both add a file, such as a migration chain whose snapshots link to the one before. A task whose paths overlap one is not eligible while another task on that path is claimed or in review, and a stacked claim does not skip this. `lk plan check` reports two tasks on one serial path with no dependency between them as an error. |
| `bundle` | `{ "min": 3, "maxGates": 4 }`. With this block the worker runs `lk bundle` by itself on a machine with the full check set, when `min` tasks are ready or when nothing else is left to do. `maxGates` is the most gate runs one bundle spends on splitting a red bundle. Without the block only you run `lk bundle`. |
| `services.up`, `services.down` | Commands for `lk up` and `lk down`. |
| `run` | Settings of the unattended runner. See below. |
| `agent` | Optional. `tiers`, `efforts`, `models` and `rules` for agents. See Agents. |
| `stamps` | Accepted and ignored. |

Any other top-level key is an error. A missing optional key gives a usage error that names the key only when a command needs it. Every command string runs through `sh -c` with the lane directory as the working directory. `{lane}` is replaced by the lane name. In `gate` commands `{base}` is replaced by `origin/<landBranch>`.

### Settings in the store

The settings can live in the store instead of the project repository, so that the repository holds no lanekit file and every machine reads the same settings. Move them once:

```
lk config migrate --workspace ~/dev/demo-workspace
```

This writes `config/project.json` in the store (the content of `lanekit.json` without `store`) and copies the files named by `agent.rules`, `run.implementPrompt` and `run.reviewPrompt` to `config/agents/`. It also writes `~/dev/demo-workspace/.lanekit/workspace.json`, which names the project and the store. lk finds that file by walking up, so the main checkout (`code/` by default, or the folder named by `checkout` in the workspace file) and the lanes go below the workspace folder. From then on the store's settings win, also in a checkout that still has `lanekit.json`; remove that file in a commit when every machine runs an lk that reads the store.

Change a setting with `lk config set gate '["npm test"]'` or `lk config set branches.work lanekit/next`, and read one with `lk config get gate`. Each change is one store commit that names the key and the actor. For a day after the gate or the precheck changed, the dashboard shows a hint, and `lk check` warns when `config/project.json` was last changed by hand. Keep the gate itself in a script of the repository (`"gate": ["scripts/gate.sh"]`), so that a branch can change what its gate runs and a change of it goes through review.

Write the guide for agent sessions at the workspace root in `config/agents/AGENTS.md` of the store. `lk workspace sync` writes it to `AGENTS.md` in the workspace with a `CLAUDE.md` that imports it; `lk sync` keeps both current. Neither overwrites a file that lk did not write, unless you pass `--force`.

`lk check` also warns when a configured branch is not on the remote, and when two configured branch names cannot both exist (git cannot hold `lanekit` beside `lanekit/next`).

### Machine profiles

What a machine takes and how hard it may work is kept in the store, one file per machine: `config/machines/<machine>.json`. You change it from any machine, and the machine reads it at its next sync.

```
lk config set --machine server tiers '["fast","standard"]'
lk config set --machine server lanes 4
lk config set --machine server heavySlots 2
lk config set --machine server env.NODE_OPTIONS --max-old-space-size=4096
lk config set sets.light '{"gate":["npm run test:unit"]}'
lk config set --machine server set light
lk config get --machine server
```

| Key | Meaning |
| --- | --- |
| `tiers` | The tiers that `lk next --take` and the runner take on this machine. Default: all. A task without a tier counts as the strongest. |
| `roles` | The roles they take. A task without a role is always taken. Default: all. |
| `provides` | What the machine offers, as words such as `docker` or `macos`. A task with `needs: [docker]` is taken only by a machine that provides `docker`. Default: nothing. |
| `lanes` | The most tasks the machine holds claimed at once. Replaces `maxActiveLanes` of the machine file. |
| `heavy` | Command prefixes that are heavy. Replaces `runner.heavy` of the machine file. |
| `heavySlots` | How many heavy commands run at once. Default 1. |
| `minFreeMemMb` | The memory floor of the runner. Replaces `runner.minFreeMemMb`. |
| `env` | Environment variables for every command that `lk` runs on this machine. |
| `set` | `full` (the default) or the name of a set under `sets` in the project settings. |
| `bundle.after` | Commands that run on this machine after each bundle, for example a pull in a try-out checkout. |

A set gives a lighter `gate`, a lighter `precheck` or both, for a machine that cannot run the full ones. A machine on a lighter set does not land: `lk land` refuses there, and its work goes to review with `lk done`, to be gated in full on a machine that runs the `full` set. With a profile, the machine file needs only the machine's name, its lanes and its projects. Claiming a task by id with `lk claim` or `lk start` is not narrowed by `tiers` and `roles`, but a task whose `needs` the machine does not provide is refused there too; `lk plan check` warns about a need that no profile of the store provides.

### `machine.json`

The machine file is `~/.config/lanekit/machine.json`. Set `LANEKIT_MACHINE` to use another path. It is optional. lanekit rewrites it when you add or remove a lane or a project, and keeps unknown keys.

```json
{ "machine": "laptop", "actor": "laptop", "user": "sam", "maxActiveLanes": 2,
  "projects": [ { "name": "demo", "path": "~/dev/demo", "priority": 10, "group": "web" } ],
  "lanes": [ { "project": "demo", "name": "a", "path": "~/dev/demo-lane-a", "kind": "dev" } ] }
```

| Key | Meaning |
| --- | --- |
| `machine` | The machine name. Default: the host name. The actor of a lane is `<machine>:<lane>`. |
| `actor` | The default for `--as` outside a lane. Default: the host name. |
| `user` | The name whose inbox the bare `lk` shows as "Needs you". Default `user`. |
| `maxActiveLanes` | The most tasks that `<machine>:*` may hold claimed at once. No limit if absent. |
| `projects` | The projects on this machine: `name`, `path`, optional `priority` (an integer, lower is more important, default 100) and optional `group` (a free label). Names must be unique. `lk up`, `lk portfolio` and the runner use the list. |
| `portfolio` | The portfolio repository of this machine: `remote`, `branch` (default `main`) and `root`, the folder where `lk machine sync` makes workspaces (default `~/lanekit`). `lk machine sync` writes it. See "A portfolio for several hosts". |
| `runner` | Settings of the unattended runner. See below. |
| `lanes` | The registered lanes: `project`, `name`, `path`, `kind` (`dev` or `server`). A lane name matches `^[a-z0-9]+$`. |

The current lane is the registered lane of the project whose path equals or contains the working directory. Inside a lane, the actor is `<machine>:<lane>` and replaces the default for `--as`.

### A portfolio for several hosts

With more than one host, keep the list of projects and who works what in one place: a private git repository with a single file, `portfolio.json`. It names repositories, stores and hosts and holds no item text, so the stores stay separate.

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

A project's `store` defaults to the `lanekit/store` branch of its repository. For a host, `lanes` is how many lanes it keeps for the project and the most tasks its worker holds there at once, `kind` is the kind of a new lane (`dev` by default), and `priority` is the host's own priority for the project, which replaces the portfolio's on that host.

On a new host, one command sets everything up:

```
lk machine sync --portfolio git@example.com:team/portfolio.git --root ~/work --name server
```

It clones each assigned project into `<root>/<name>` as a workspace, creates the lanes and writes `machine.json`; a project the machine already registers keeps its place. Later runs need no flags and change only what the portfolio changed.

A host works a project only when both sides agree: the portfolio assigns it there, and the project's store has a profile for the host (`lk config set --machine server lanes 3`, run in that project). `lk machine sync` says which project waits for a profile. The worker reads the portfolio at every check, so a project taken off a host, a new priority or a lower `lanes` applies without logging in to the host.

With a portfolio, `lk pause --machine server` pauses that host for all its projects in one commit to the portfolio, from any machine that uses the same portfolio and from any folder; `lk resume --machine server` lifts it. `lk pause --project <dir>` still pauses one project only, through its store.

The same portfolio is steered from any machine without editing the file. `lk host list` shows every host with its state, task and heartbeat age and the projects it works in order (`priority 5*` is the host's own). `lk host pause server --project demo --reason "build broken"` stops that host working one project and leaves its others alone; `lk host resume server --project demo` lifts it. `lk host assign server --project docs --lanes 2` and `lk host unassign server --project docs` change who works what, and `lk host lanes server 3 --project demo` changes the lanes a host works a project with, up to the lanes it has when this machine can tell. `lk project priority demo 5` changes the portfolio's priority and `lk project priority demo 1 --host server` the host's own (`none` removes it). Each is one commit to the portfolio, and the Hosts tab of `lk ui` makes the same ones from the keyboard.

### Environment

| Variable | Meaning |
| --- | --- |
| `LANEKIT_HOME` | Where lanekit keeps store checkouts, locks, run journals and `state.json`. Default `~/.local/share/lanekit`. |
| `LANEKIT_MACHINE` | Path of the machine file. Default `~/.config/lanekit/machine.json`. |
| `LANEKIT_FRESH_SEC` | A read command skips the fetch when the last sync is younger than this many seconds. Default 30; 0 always fetches. |
| `LANEKIT_SLOW_SYNC_SEC` | A sync slower than this prints which git step was slowest, on stderr. Default 5. |
| `NO_COLOR` | Turns colour off in the dashboard. |

## Lane setup and daily flow

Add `integrationBranch`, `lane` and `gate` to `lanekit.json` and commit it. Create a lane with `lk lane create a`: it clones `origin` to `<project dir>-lane-a` (or where `lane.pathTemplate` says; in a workspace without that setting, to `<workspace>/lanes/a`), copies the `lane.copy` files, runs `lane.setup` and registers the lane. To use a checkout you already have, run `lk lane add a --path <dir>`. `lk lane list` shows the lanes. `lk lane remove a` unregisters one, from any lane of the project, and leaves the directory.

Run these inside a lane:

1. `lk` shows the lane, the plans and your inbox.
2. `lk start` claims the next eligible task for the lane kind (or the id you give) and puts `lane/<name>` on the land branch. It refuses when the lane already has a task, when `maxActiveLanes` is reached, when the working tree is dirty, or when the lane branch holds commits that are not in `origin/<landBranch>`. The claim comes last, so a failing `lk up` leaves nothing claimed. A lane may be the project's own checkout (`lk lane add a --own`): it works on the land branch itself, with no `lane/<name>` branch, and `lk start` and `lk land` refuse while the tree holds changes outside the task's `paths`. Outside any lane, at the workspace root, `lk start [<id>]` does the same in the first free lane (no claim, a clean tree, no commit that origin lacks), and prints that lane's path, so `cd "$(lk start)"` goes there; `lk lane free` prints the lane without claiming. `lk land`, `lk accept` and `lk precheck` at the root name the free lane instead.
3. Work and commit. When you need a decision, run `lk ask --title ... --who <name> --blocks <id>`.
4. `lk land` runs under a machine-wide lock. It fetches, rebases onto `origin/<target>` (on a conflict it aborts and names the files), runs each `gate` command and pushes without force. If the target moved, it starts again, at most 3 rounds in all, and the gate runs again each round. Then it marks the task `landed` with the range of commits. When no task of this machine is claimed any more, it runs `lk down`.

## Unattended runner

`lk run` is the worker of a machine. Started at a workspace root it serves every project the machine file lists under `projects`, first priority first, and fills the free lanes up to the profile's `maxActiveLanes`: every `server` lane, and a `dev` lane only when no session is in it (no claim, a clean tree, nothing unpushed). It takes tasks of `active` plans and tasks without a plan, by priority, and within a priority the task that unblocks the most others. `lk run --until-empty` stops when nothing is left, `lk run --lane <name>` works one lane. A task whose agent stops at the turn limit is resumed once; a task that keeps failing becomes `needs-input`, its work is parked, and the worker goes on.

A run can be bounded: `--project <name>` and `--plan <id>` (each may repeat) take only those projects and plans, `--tasks <n>` stops after that many tasks, `--for 2h` and `--until 18:30` stop starting tasks at that time, and Ctrl-C once lets the running tasks end and takes no more, twice parks them with their work. `lk run --plan launch --tasks 3` is a few queued tasks on the dev machine. The worker never works in a lane that is the project's own checkout, because it resets and cleans the lane it works in, unless that lane was registered with `lk lane add <name> --own --worker`; even then it takes the lane only with no claim, a clean tree and nothing unpushed. See [docs/worker.md](docs/worker.md).

One tick takes the next eligible task, runs the agent command to implement it, optionally runs a review agent, runs the `gate`, and publishes the commits to `refs/heads/review/<id>` with the item in state `review`. It never pushes to `landBranch` or `integrationBranch`. A person lands the work with `lk accept <id>` in a dev lane, or sends it back with `lk reject <id> --note ...`. A rejected review branch is kept under `refs/wip/rejected/<id>`.

The runner drives a coding agent through an adapter. The only adapter is `claude-code` (the Claude Code CLI); it is the default and the only one that has been tested. Choose it with `runner.agent` and name the executable with `runner.bin`. See [docs/agents.md](docs/agents.md) for the adapter contract.

Project file, `run` block (every key optional):

```json
{
  "run": {
    "models": { "default": "sonnet", "deep": "opus" },
    "maxTurns": 250,
    "implementPrompt": ".lanekit/implement.md",
    "reviewPrompt": ".lanekit/review.md",
    "reviewModel": "opus",
    "reviewRounds": 2,
    "attempts": 3,
    "maxTasksPerDay": 6,
    "stopAfterFailures": 3,
    "unansweredPolicy": "next",
    "whenIdle": { "gaps": { "max": 3, "severity": ["blocking", "deferred"], "paths": ["src"], "tier": "standard" } }
  }
}
```

`models` is the older way to choose a model, for tasks without a `tier`: it maps the `role` (or the first word of the `stamp`; `[deep @ high]` gives `deep`) to a model name. A task with no match uses `default`; with no `default` the runner does not take it. Prefer `agent.models` (see Agents). `implementPrompt` and `reviewPrompt` are files read from the lane. They may use `{id}`, `{item}`, `{lane}`, `{target}`, `{outcome}`, `{result}` and `{findings}`. Without `reviewPrompt` the review step is skipped. `reviewRounds` bounds the review loop; `attempts` bounds failed runs of one task before it is blocked with a question.

Three keys keep a machine that works alone for days in bounds; each is off when absent. `maxTasksPerDay` caps the tasks the lane starts per calendar day (local time); at the cap the runner idles until the next day and its activity on the status page says so. `stopAfterFailures` pauses the machine, as `lk pause` would, after that many tasks in a row ended waiting for input; `lk resume` lifts it. `unansweredPolicy` says what happens when a task waits for an answer, whether the agent wrote a `blocked` outcome or ran `lk block` itself: `next` (the default) parks the work and goes on with the next eligible task; `wait` starts nothing in the lane until the question is answered.

`whenIdle.gaps` gives an idle lane something useful to do. When no task is eligible, the runner makes one ordinary task, `Close up to 3 gaps`, at the given tier, claims it and runs it like any other. Its text states the rule and lists the gaps it picked: open gaps of the given severities whose surface lies under `paths` and touches no path of a claimed or review task. The task `closes` those gaps and holds their paths, so no other lane collides with it. A lane has at most one such task until it is landed or dropped, none is made while a real task is eligible, and it counts in `maxTasksPerDay`. Off when absent.

Machine file, `runner` block (every key optional):

```json
{
  "machine": "server",
  "runner": { "agent": "claude-code", "bin": "claude", "wrap": "systemd-run --user --scope -q -p MemoryMax=3500M --", "minFreeMemMb": 1500, "minFreeDiskGb": 5, "idleSleepSec": 300, "limitSleepSec": 1800, "heartbeatSec": 600, "heavy": ["pnpm run test"] },
  "lanes": [ { "project": "demo", "name": "s", "path": "~/dev/demo-lane-s", "kind": "server" } ]
}
```

`agent` is the adapter name. `bin` is the agent executable; the adapter supplies the default (`claude` for `claude-code`). `claude` is a deprecated alias of `bin`; giving both with different values is an error. `wrap` is put in front of every agent and gate command line, split on spaces, with no shell; use it to limit memory. `minFreeMemMb` and `minFreeDiskGb` stop the runner from taking work when the machine is short. `idleSleepSec` is the wait after a tick that did nothing. `limitSleepSec` is the pause after a usage limit when the error gives no reset time. `heavy` lists command prefixes (here a full test run) whose gate and precheck commands take a machine-wide lock, so two lanes never run them at once; see `lk exclusive`. `heartbeatSec` (at least 60) is how often a working runner refreshes its lane's activity record.

A lane's row in "Lanes and hosts" comes from its claims in the store: the task it holds and for how long, or `idle since <time>`. The runner, and only the runner, also keeps a heartbeat record in the store, `activity/<machine>/<lane>.json`: its phase (`building DEMO-0042`, `review of DEMO-0042`, `gate DEMO-0042`, `idle`, `paused: limit`), since when, and a heartbeat. It is written when the phase changes and otherwise at most every `heartbeatSec` (default 600, at most 600). The dashboard shows it on every machine, for example `server:s  review of DEMO-0042 for 1h, heartbeat 2m ago`. When the heartbeat is older than 20 minutes the row shows the claim and `no heartbeat since 2026-11-18 09:12` instead: the runner died or lost the network. There is no progress percentage.

Register the lane with `lk lane create s --kind server`. Run the worker under a supervisor. `lk worker install` does it for this account: a systemd user service on Linux (with lingering, or the one command that turns it on), a launchd agent on macOS, restarted on failure. See [docs/worker.md](docs/worker.md). By hand, a systemd user service, `~/.config/systemd/user/lanekit-runner.service`:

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

Lingering keeps the user service running after logout and starts it at boot. `Restart=always` restarts it after a crash. When systemd stops the service, the whole process tree is killed. A runner killed by SIGKILL outside a supervisor leaves its agent child running, so always use one.

`lk pause [--until <ISO>] [--reason ...]` stops the runner from starting work on this machine; `--machine <name>` pauses another machine. `lk resume` lifts it. A usage limit pauses the machine by itself until the reset time the error names, or `limitSleepSec` later. A pause does not interrupt the running agent; it takes effect at the next tick. It is a file in the store, so `lk pause --machine <name>` from any machine reaches a host that is not reachable too: the host stops taking work at its next poll. `lk worker stop` is local to the host: once lets the running tasks finish, `lk worker stop --now` parks them with their work (see [docs/worker.md](docs/worker.md)).

### Checking progress from a phone

`lk status-page` writes `STATUS.md` at the root of the store: the dashboard (pauses, who holds what, plans with text bars, next up, lanes and hosts with their activity), the results of the last 7 days that need attention, and the open questions for the machine's `user` with their options. It is plain Markdown with headings and short lists, so the store's page on the git host reads well in a phone browser. `--out <path>` puts it elsewhere in the store. Times are absolute; the page is committed only when something other than its `Generated` line changed. The runner writes it at the end of every tick, so an owner who is away checks progress by opening the store repository on the phone: no machine to log in to, no agent, no tokens. Answer a question from any machine with `lk answer`.

Recovery after a power cut: every claim and item state is a pushed commit in the store. The runner writes a journal (`$LANEKIT_HOME/runs/<project>/<lane>.json`) atomically before each step and pushes the lane head to `refs/wip/<machine>/<lane>/<id>` after every agent run. After a reboot the next tick finds the journal and the claimed task and continues at the recorded phase with the same agent session. A journal written by another agent is refused, not resumed. It never claims a second task. At most the last agent run is lost, and only if the disk is lost too. If a task is re-planned meanwhile, the work is parked on its `wip` ref and the lane is reset.

## Sync and claim rules

Every command that reads a store starts with a sync:

1. If the checkout is dirty, commit everything as `edit: manual changes`.
2. Fetch and rebase on the remote. On a conflict, abort the rebase and fail, naming the files.
3. Push if ahead.

Every write is one commit, pushed at once. If the push is rejected, lanekit resets to the remote branch, reads the store again, checks the operation again and retries, at most 3 times. An operation that is no longer valid fails with exit code 2. Ids come from `counters.json`, which is bumped in the same commit as the new files, so ids stay unique across machines. `lk claim` on a task that another actor claimed first fails with `lost race: <id> is claimed by <actor>`.

Eligible tasks are ordered by `priority`, then plan phase order, then id number. Paths overlap when they are equal or one is a directory prefix of the other on a path segment boundary: `src/a/` overlaps `src/a/b.ts`, but `src/a` does not overlap `src/ab`.

## Estimates and progress

The weight of a task is its `estimate` when it has one. Without one, lanekit derives it from the history in the store, with no network and no model call: if at least 3 landed tasks share the task's size class (its `stamp`, or `none`) and have both `claimed_at` and `landed_at`, the weight is the median working time of that class in hours (each time capped at 48 h), divided by the median of all such tasks. Otherwise it is 1. When more than half of the weights are defaults, the dashboard and the reports say "estimates are rough".

The percent is rounded down, so 100% means everything has landed. Dropped items and questions are not counted. The forecast range for the remaining weight runs from speed x 1.3 to speed x 0.7, where speed is the weight landed in the last 14 days divided by 14.

## Status

lanekit is pre-1.0. Command names, flags, configuration keys and file formats may change between minor versions, and `CHANGELOG.md` will say when they do. Treat the store format as stable only within one minor version.

Parts that are least proven:

- The unattended runner and the recovery rules around it have unit tests, including kill-and-resume tests with a fake agent, but little use in real projects.
- Cross-project priority (`lk portfolio` and the runner yielding to a higher-priority project) has unit tests and little field use.

CI runs on Linux with Node 22 and 24. Windows is not supported: lane, gate and service commands run through `sh -c`.

## Contributing

Issues are welcome. Please include the output of `lk <command>` and the version from `package.json`. There is no support promise and no fixed response time. See CONTRIBUTING.md for how to run the tests and the code style.

## Tests

```
npm test
```

Tests use temp directories and local bare repositories. They never read your real config or store.

## Licence

MIT. See LICENSE.
