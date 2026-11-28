# Getting started

You need git and Node 22 or newer. lanekit has no dependencies and nothing to build.

## Install

```
git clone <the lanekit repository> lanekit
cd lanekit
npm link
```

`npm link` puts `lk` on your `PATH`. Without npm, link the entry file yourself: `ln -s "$PWD/bin/lk.mjs" ~/bin/lk`. Check it with `lk --version`. To update, `git pull` in that checkout.

## Try it in a minute

`lk demo` makes a throwaway workspace: a tiny sample repository, two lanes, and a plan of a dozen tasks in every state.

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

That is the dashboard: who holds what, how far each plan is, what waits on you and what may start next. In a bar `█` is landed work, `▓` is work in flight and `░` is the rest.

Things to try there:

- `lk ui` opens the same picture as a console you move through, and answers the two questions with a number key. See [The console](console.md).
- `lk plan show greeter` prints the plan with every task, a forecast and the waves the remaining tasks can run in.
- `cd lanes/b && lk start` takes the next task; `lk brief <id>` prints all there is to know about it.

The demo registers a project `demo` in your machine file. `lk demo --remove ~/lanekit-demo` deletes the folder and that entry.

## Set up your own project

Run `lk init` in a checkout of the project. The project needs a remote named `origin`, because lanes are clones of it.

```
cd ~/dev/demo
lk init
```

It reads the checkout and the machine and asks for each value, with what it found as the default. `lk init --yes` takes every default, and a flag answers its question.

| It asks for | Default |
| --- | --- |
| workspace folder | `<checkout>-workspace` next to the checkout |
| project name | the name of the checkout |
| store | `branch`: a branch `lanekit/store` of the project's remote, with a history of its own. Or name a remote or a path for a repository of its own |
| machine name | the short host name, asked once per machine |
| id prefix | from the project name; ids look like `DEMO-0001` |
| base branch | the default branch of the remote |
| gate | `<package manager> test` when `package.json` has a `test` script |
| precheck | `<package manager> run lint` when there is a `lint` script |
| lane setup | `<package manager> install` when there is a `package.json` |
| tasks at once | one per 4 cores and per 8 GB of memory, from 1 to 8 |

```
$ lk init --yes
initialised demo: workspace ~/dev/demo-workspace, store at ~/dev/demo-origin.git (lanekit/store), machine laptop
lane a at ~/dev/demo-workspace/lanes/a: cd there, then lk new task --title "<what>" and lk start
```

What you have now:

```
~/dev/demo-workspace/
  .lanekit/workspace.json   names the project and the store; lk finds it by walking up
  code/                     the project's main checkout
  lanes/a                   the first lane, a clone you work in
```

The settings (gate, precheck, branches) and this machine's profile are in the store, not in the project repository. Nothing was written to the project's own branches. Add a lane with `lk lane create b`.

On a second machine, clone the project and run `lk init --machine` in it. It joins the store that exists and adds a profile for that machine.

## A first plan

A plan is a Markdown file you keep anywhere, usually in the project repository or in a `plans/` folder of the workspace. The front matter describes the plan; one fenced block with the info string `lanekit` lists its tasks and questions, each with a short handle.

````
---
key: launch
title: Launch the demo
phases: [build, ship]
---

Why we do this, in your own words. The store keeps this text as the plan body.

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

`paths` are the files a task owns: two tasks whose paths overlap never run at the same time. `exit` says when the task is done. `depends` names handles of this plan or ids of existing items.

```mermaid
flowchart LR
  doc["plan.md<br>tasks and questions"] -->|lk plan check| checks["checks and waves<br>nothing written"]
  doc -->|lk plan apply| store["store<br>one commit, ids written back"]
  store --> w1["wave 1<br>no open dependency"]
  w1 --> w2["wave 2<br>depends on wave 1"]
  w2 --> w3["wave 3"]
```

Check the file, then apply it:

```
$ lk plan check plan.md
ok: 3 entries, 0 warning(s)
waves: the tasks of one wave can run in parallel; a -> b share paths and run one after another
wave 1
  reader-csv
wave 2
  report-page
$ lk plan apply plan.md
new plan launch: "Launch the demo"
new task reader-csv: "Read CSV"
new task report-page: "Add the report page"
new question vendor: "Which vendor do we pick?"
applied in one commit; wrote 3 id(s) into plan.md
```

A wave holds the tasks that can run side by side; that is how many lanes the plan can use at once. The apply writes each id back into the file (`task: reader-csv = DEMO-0001`), so the file stays the source: edit it and apply again, and only what you changed is updated. State, claims and landing times belong to the workflow and are never touched. Applying an unchanged file prints `no changes`.

A plan starts as `proposed`, and people may take its tasks. The [worker](worker.md) takes only tasks of an `active` plan: `lk set launch state=active` gives it the green light.

For one task without a plan document: `lk new task --title "Write the parser" --paths src/parser/`.

## A first task

Work happens in a lane.

```
$ cd ~/dev/demo-workspace/lanes/a
$ lk next
DEMO-0001  p50  stamp=-  paths=src/reader/  Read CSV
$ lk start
```

`lk start` claims the first task that may start (or the id you name), puts the lane on a branch `lane/a` cut from the work branch, and prints the task. `lk brief DEMO-0001` prints the task with its plan context, its exit criterion and what its dependencies delivered.

Do the work and commit it as usual. Then:

```
$ lk land
landed ccadc1e..79fab2f on main
```

`lk land` rebases onto the work branch, runs the gate, pushes without force and marks the task landed. A red gate pushes nothing.

When a decision belongs to a person, ask it:

```
$ lk ask --title "Which export format?" --who sam --blocks DEMO-0002 --option csv=CSV --option json=JSON --default csv
DEMO-0004
```

The task waits until someone runs `lk answer DEMO-0004 csv`, or presses a number in `lk ui`.

## Where next

- [Working through an agent](with-an-agent.md): let an agent run these commands for you.
- [The daily loop](daily-loop.md): the same flow day by day, with review and bundles.
- [Concepts](concepts.md): the words used above, each in a paragraph.
