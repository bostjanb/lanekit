# The daily loop

What you run each day, where the work goes, and how review work lands.

## Look

```
lk            # the dashboard: who holds what, plans, what needs you, what is next
lk ui         # the same as a console; answer questions and steer plans with keys
lk results    # what reached review or landed since you last looked
lk inbox      # what waits on a person, most blocking first
```

All of them work anywhere inside the workspace. Up to three `hint:` lines on the dashboard name a command worth running, for example `lk ui` when questions wait on you.

`lk plans` lists every plan with its phases and open items:

<!-- sample:plans -->
```text
$ lk plans
plan greeter [active] Greeter 1.0  ███▓▓░░░░░ 27%
  build: landed 3, dropped 1, review 1  ████████▓▓ 75%
    DEMO-0004 dropped Keep the first draft of the interface
    DEMO-0005 review Add --shout for capital letters
  polish: claimed 1, needs-input 1, open 3  ▓▓▓▓░░░░░░ 0%
    DEMO-0006 claimed Greet in the language of the machine
    DEMO-0007 needs-input Colour the greeting  waits_on=user
    DEMO-0008 open Print usage with --help
    DEMO-0009 open Read defaults from a config file
    DEMO-0010 open Run the tool end to end  needs=DEMO-0005
  ship: open 3  ░░░░░░░░░░ 0%
    DEMO-0011 open Package the tool for release  needs=DEMO-0005,DEMO-0006
    DEMO-0012 open Write the release notes  needs=DEMO-0011
    DEMO-0013 open Which licence does the greeter carry?  waits_on=user
```
<!-- /sample -->

## Work one task

Inside a lane:

1. **Pick.** `lk next` lists what may start; the sample below shows it.
2. **Start.** `lk start` takes the first of them, `lk start DEMO-0009` that one. It claims the task and puts the lane on `lane/<name>`, cut fresh from the work branch. It refuses when the lane already holds a task, when the tree is dirty, or when the lane branch has commits the work branch lacks. At the workspace root, `lk start` does this in the first free lane and prints its path, so `cd "$(lk start)"` takes you there.
3. **Read.** `lk brief <id>` is the whole task in one document.
4. **Work and commit.** Keep to the task's `paths`. `lk note <id> "reader done, tests next"` leaves a dated line on the task for whoever looks next. `lk precheck` runs the project's cheap checks and prints only the first failure.
5. **Ask, do not guess.** `lk block <id> --question "Is the limit 5 or 10?" --option A=5 --option B=10 --default A` parks the task until a person answers. `lk ask` creates a question that blocks other tasks while you go on.
6. **Finish.** Either land it yourself or hand it to review; the next section says which.

<!-- sample:next -->
```text
$ lk next
DEMO-0008  p50  stamp=-  paths=src/help.mjs  Print usage with --help
DEMO-0009  p50  stamp=-  paths=src/config.mjs  Read defaults from a config file

held: 3
DEMO-0010  p50  depends on unresolved DEMO-0005  Run the tool end to end
DEMO-0011  p50  depends on unresolved DEMO-0005; depends on unresolved DEMO-0006  Package the tool for release
DEMO-0012  p50  depends on unresolved DEMO-0011  Write the release notes
```
<!-- /sample -->

Below the tasks a lane can take, `lk next` names the first five that are held and why.

To give a task back, `lk release <id>`; with work worth keeping, `lk park <id> --note "<where the work is>"`.

## Where the work goes

```mermaid
flowchart LR
  work["work branch"] -->|lk start| lane["lane/a"]
  lane -->|"lk land: rebase, gate, push"| work
  lane -->|"lk done, or the worker"| review["review/DEMO-0005"]
  review -->|"lk accept: one task, gated"| work
  review -->|"lk bundle: all ready tasks, one gate"| work
  review -.->|lk reject| lane
  work -.->|"a person merges, when the two differ"| base["base branch"]
```

There are two ways from a lane to the work branch.

**Land it yourself: `lk land`.** It takes the landing lock of the project, fetches, rebases onto the work branch (on a conflict it stops and names the files), runs every gate command and pushes without force. When the branch moved meanwhile it starts again, at most three rounds, and the gate runs again each round. Then it marks the task landed with the range of commits. A red gate pushes nothing.

**Hand it to review: `lk done <id>`.** The task moves to `review` and somebody else lands it. This is what the worker does with every task, and what a machine on a lighter check set must do, because only the full gate may put work on a branch. With `--result-file` the task carries a structured result for the reviewer; see [Working through an agent](with-an-agent.md#what-comes-back).

Work in review lands in one of three ways:

| Command | When |
| --- | --- |
| `lk accept <id>` | one task: check out its review branch in a free dev lane, rebase, gate, push, mark landed. A task stacked on one that has not landed is refused, because its branch holds that task's work too: accept that one first. `lk reject <id> --note "<why>"` sends it back to `open`; the work is kept under `refs/wip/rejected/<id>` |
| `lk bundle` | every ready task at once, with one gate run |
| `lk reconcile --apply` | the work was merged outside lanekit, for example by a merge request on the git host: mark those tasks landed |

`lk land`, `lk accept` and `lk bundle` hold the landing lock of their project while they work. A second one for the same project stops at once with `another landing is running (pid N)`: run it again when the first has ended. The lock is per project, so a long gate or bundle of one project does not stop another project from landing. `lk accept` takes the lock before it touches the lane.

## Bundles

A full gate can take many minutes. With ten tasks in review, ten gate runs are a morning. `lk bundle` merges every *ready* task into a scratch copy of the work branch, runs the gate once and pushes one merge commit, `bundle: <ids>`, which can be reverted alone.

A task is ready when it is in review with a pushed branch, has no red result (a check is red when passed plus skipped tests are fewer than its total), has a passing precheck for that tip (when the project has prechecks), and everything it depends on is landed or ready too.

```
lk bundle --dry-run     # what it would take, and why each other task waits
lk bundle               # in a free dev lane, on a machine with the full check set
```

What can happen to a task in a bundle:

- Its merge conflicts, or it changes a serial path that the work branch also changed: it is sent back to `open` with the reason, as `lk reject` does.
- The gate is red: the bundle is split in half, in order, and each half gated, until the red task is found and sent back. After `bundle.maxGates` gate runs (4 by default) the undecided tasks stay in review for the next bundle.
- The gate is green: every merged task is marked landed and its review branch deleted.

When someone pushed to the work branch while the gate ran, the gated tasks are not thrown away: lk merges them into the new tip as the bundle commit, gates that with `bundle.incomingGate` (the full gate without it) and pushes. See [When the work branch moves under a bundle](configuration.md#when-the-work-branch-moves-under-a-bundle).

A bundle writes each merge, each gate run's start and end with the step that was red, each split, and after a move of the work branch the commit it built again and that gate run, to the lane's run log, `$LANEKIT_HOME/runs/<project>/<lane>.log`, as it goes, one line each. While it runs, `lk status` shows it under "Now" as `run c: bundle gate 2/4: DEMO-0041, DEMO-0042`, the gate run and the tasks it decides (the first three and `and <k> more` for a larger bundle; the log names all), and in the row of lane `c` where a lane names its task. After the gates it reads `bundle landing <ids>`, and `bundle after: <ids>` while the commands of `bundle.after` run. When the worker runs the bundle, the lane's heartbeat says the same, so `lk worker status` reads `worker: working` with the gate on the lane's line. Only the text of `lk status` reads the bundle's own record: bare `lk`, `lk status --json` and `lk ui` show the worker's heartbeat for the lane. A record left by a bundle that was killed is not read. A log or a record that cannot be written does not stop a bundle: it lands as it would without them and says so in one warning.

With a `bundle` block in the project settings the [worker](worker.md) bundles by itself, when `bundle.min` tasks are ready, when the oldest ready task has waited longer than `bundle.maxWaitHours` (24 by default), or when some are and nothing else is left to do. It looks before it claims: the next free dev lane bundles instead of taking a new task, so a machine whose lanes are always busy still bundles.

## When the work branch is not the base branch

By default lanekit lands on the project's own branch. Set `branches.work` to another branch, for example `lanekit/next`, and lanekit lands only there: nothing in lanekit pushes to the base branch, and a person merges the work branch into it, by a merge request or by hand. The dashboard then shows how far the work branch is ahead, in bundles and tasks, with the age of the oldest. `lk bundle` merges the base branch into the work branch first, so the two do not drift.

```
lk config set branches.work lanekit/next
```

## Serial paths

Some folders cannot take two branches at once, for example a migration chain where each file links to the one before. List them in `serialPaths`. A task on such a path is not eligible while another task on it is claimed or in review, and `lk plan check` reports two tasks on one serial path with no dependency between them.

## Steer

| You want to | Run |
| --- | --- |
| answer a question | `lk answer DEMO-0013 mit`, or a number key in `lk ui` |
| move a task up | `lk set DEMO-0009 priority=10` |
| stop work on a plan | `lk plan pause greeter`, later `lk plan resume greeter` |
| run one plan after another | `lk plan after <key> add <the plan before it>` |
| change a plan | edit the plan document, `lk plan check`, `lk plan apply` |
| drop a task | `lk set DEMO-0004 state=dropped` |
| stop a machine's worker | `lk pause --machine server`, later `lk resume --machine server` |
| check the store | `lk check` validates every file and warns about stale claims and reviews |

The [console](console.md) does most of these with one key.

## Notes on a few commands

- `lk done <id> --landed` marks a task landed without `lk land`, for a task with no commits (a read-only review, a dry run, notes). A task that declares `paths` and has nothing to merge is refused with a hint; `--nothing-to-merge` lands it anyway.
- `lk land --to <branch>` pushes to another branch, and `lk land --no-item` lands without a task.
- `lk reconcile` without `--apply` is a dry run. It prints for each task in review whether git shows it as `merged`, `partly merged`, a `candidate` (only a commit subject or a renamed branch names the task) or `no evidence`. `--apply` lands the merged ones; a candidate lands only when you name it with `--accept <ids>`.
- `lk exclusive -- <command>` runs a command under a machine-wide lock, so two lanes take turns with a heavy test run.
- `lk new --batch <file.json>` creates many items in one commit from a JSON array with the keys of the item file.
- `lk up` and `lk down` run the project's `services.up` and `services.down` commands; `lk start` runs `lk up` for you, and the last landing on a machine runs `lk down`.
