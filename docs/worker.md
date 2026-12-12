# The worker

`lk run` is the worker of a machine: one process that takes tasks by itself, starts a coding agent for each, checks the result and publishes it for review. It never pushes to the work branch or the base branch. A person, or a bundle, lands what it made.

This page covers how the worker chooses and works a task, how to run it as a service, how to pause it from anywhere, and the machine profile that says what each machine may take.

## What it needs

- A `run` block in the project settings, even an empty one (`lk config set run '{}'`), and a model for the tasks it should take: `agent.models` maps a tier to a model name.
- A coding agent on the machine. The only adapter is `claude-code`, the Claude Code CLI; see [Agent adapters](agents.md).
- A lane it may use, and a profile for the machine (below).
- Plans in state `active`. The worker takes tasks of active plans and tasks without a plan, nothing else.

```
lk config set agent.models '{"fast":"haiku","standard":"sonnet","deep":"opus"}'
lk config set --machine server lanes 2
lk lane create s --kind server
lk run --once          # one pass, to see it work
```

## Which lanes it uses

A `server` lane is the worker's alone. A `dev` lane is shared with sessions, so the worker uses it only while nothing shows a session there: no task claimed by the lane, a clean working tree and no commit that no remote holds. It never works in the project's own checkout, because it resets and cleans the lane it works in, unless that lane was registered with `lk lane add <name> --own --worker`.

A lane where the worker left a journal is continued first, whatever else waits.

## Which task it takes

For each free lane, the first task that

- is eligible for the lane's kind ([Concepts](concepts.md#eligible));
- belongs to a plan in state `active`, or to no plan;
- has a model, and fits the machine's profile: its tier and role are ones the machine takes, and the machine provides everything the task `needs`.

The order is `priority` (lower first); within one priority the task on which the most open tasks depend, directly or through others; then the plan's phase order and the id.

### On top of reviewed work

A task whose paths overlap a task in review is not eligible until that task lands. A lane that has an eligible task takes it, as above. A lane that has none, in a project that sets [`bundle.maxStack`](configuration.md#work-on-top-of-reviewed-tasks) above 0, takes the first task in the same order that is held only by that: every reason `lk next` gives for it is `paths overlap <id>`, and every such task is in review and passed the worker's review. The lane is cut from the review branch of that task; with two, from the first with the second merged in. The task records them in `stacked_on`, and the bundle lands it with them or after them, never before.

The worker does not do this

- for a task that anything else holds: a dependency that has not landed, `waits_on`, its plan, a task that is claimed, a [serial path](daily-loop.md#serial-paths);
- on a task whose review did not end with a pass by the worker's reviewer, whose result is red, or whose review branch moved after that review, until it is reviewed again;
- on more than `bundle.maxStack` tasks, counting the ones those tasks were built on themselves; `0`, the default, turns it off;
- when two review branches do not merge. The log says so once, `not taking DEMO-0007 stacked on DEMO-0003, DEMO-0004: review/DEMO-0004 does not merge into review/DEMO-0003: conflicts in src/app.mjs`, and the worker goes on to the next such task. A take that is refused for another reason, for example because another lane was first, is logged as `cannot take DEMO-0007: <why>`, and the next one is tried;
- in the project's own checkout.

The log names the take, `claimed DEMO-0007 stacked on DEMO-0003, DEMO-0004`, and so does the tick line: `tick: finished DEMO-0007 (stacked on DEMO-0003, DEMO-0004)`. The agent is told that its lane holds the work of those tasks and which commits are its own, and the worker does not rebase such a lane. `lk start --stacked` by hand follows its own, wider rule ([Concepts](concepts.md#stacking)).

When a task under a stacked one leaves review without landing (it was rejected, sent back by a bundle, released or dropped), the stacked task's branch holds commits that will not land as they are. The worker does not build it again on something else: it parks it. The task goes back to `open` with a note that says why and where the work is kept: under `refs/wip/<machine>/<lane>/<id>` for a task the lane was working on, under `refs/wip/rejected/<id>` for a task that was in review, as `lk reject` keeps it. The log says `parked DEMO-0007, which was in review: stacked on DEMO-0003, which is open`. The worker does this at the start of every pass and tick and after its own bundle, so the task that left review is free to be taken again in the same pass.

A parked task is a task like any other, taken again when it is eligible or when it can be stacked again. It is then built again, from where its lane is cut. The earlier work stays at the ref the note names and is not picked up by itself: fetch that ref when you want it.

The worker parks only what it stacked itself. A task you stacked with `lk start --stacked` and finished with `lk done` stays in review when its base is rejected, and `lk check` warns about it.

A fix round on a reviewed task changes nothing for a task already built on it: the bundle merges the base's new tip and then the stacked branch. Commits added on top of the base merge as they are. A base whose review branch was rewritten after the stack was cut (rebased or amended) still lands its old commits through the stacked branch, as it does for a stack made by hand; when the two do not merge, the bundle sends back the task that does not fit.

The worker serves every workspace of the machine, the ones lk has run in or set up (see [Configuration](configuration.md#the-machine-file)), by their priority on the machine, then by name. The worker starts a task only while the tasks this machine holds claimed, over all its projects, are fewer than the profile's `lanes`. The lanes run side by side in the one process.

## One task, start to finish

```mermaid
flowchart TD
  sync["sync the store"] --> paused{"paused, or short<br>of memory or disk?"}
  paused -->|yes| rest["do nothing this tick"]
  paused -->|no| journal{"journal of an<br>interrupted task?"}
  journal -->|yes| phase
  journal -->|no| take["take the next task:<br>claim it, cut the lane branch,<br>write the journal"]
  take --> phase["implement: run the agent"]
  phase --> rv["review: a second agent,<br>when a review prompt is set"]
  rv -->|findings| phase
  rv -->|pass| gate["precheck and gate<br>(precheck only with run.gate off)"]
  gate -->|red| alone["run the red command again<br>alone, under every heavy slot"]
  alone -->|green: noted| gate
  alone -->|red| onbase["run the list up to it on the base<br>the task was rebased onto"]
  onbase -->|"red there too: noted"| gate
  onbase -->|"green, or the base cannot tell"| phase
  gate -->|green| publish["publish to review/&lt;id&gt;<br>task state: review"]
  phase -->|"blocked, or out of attempts"| park["park the work,<br>task state: needs-input"]
```

The store says what is claimed, a local journal says how far the lane got, and the lane's tree holds the work. Every step is recorded before it starts, so a tick after a crash or a reboot reads all three and continues at the recorded phase with the same agent session. At most the last agent run is lost.

When a task stops:

- The agent stops at the turn limit with changes in the tree: the same session is resumed once. A second stop, or a stop with a clean tree, makes the task `needs-input` and parks the work under `refs/wip/<machine>/<lane>/<id>`.
- Any other failure is tried `run.attempts` times (3 by default), then the task is `needs-input` and parked the same way.
- The agent asks a question (`lk block`): the task waits for its answer. With `unansweredPolicy` `next`, the default, the lane goes on with the next task; with `wait` it starts nothing until the answer.
- A usage limit pauses the machine until the time the limit resets, or `limitSleepSec` later. It does not count as an attempt.
- A precheck or gate command is red and the failure is the task's ([below](#a-red-precheck-or-gate-command)): the command and the end of its output go back to the agent as a fix round. A precheck failing after two such fix rounds, or a gate failing after `run.reviewRounds` fix rounds (2 by default, shared with the review), makes the task `needs-input` and parks the work.

Whenever a task ends as `needs-input`, the lane is reset and the worker goes on.

### A red precheck or gate command

A red command counts against the task only when the failure is the task's. The worker finds out with two reruns, and its log holds every run with its exit code.

1. **Alone.** The worker runs the command once more holding every heavy slot, so no heavy command of another lane runs beside it. Green now, the task goes on with the note `<precheck|gate> command passed when run again alone, after failing beside other work: <command>`.
2. **On the base.** Red again, the worker checks the lane out at the base the task was rebased onto and runs the commands that ran before the red one and then the red one: its list from the first command, and for a gate command the precheck commands before those. The earlier commands run too because the red one may read what they leave in the tree, a build output for example: on the base it has to read the base's output, not the task's. Back on the task's commits the worker runs the earlier commands again, so the tree holds the task's output for whatever comes next. Green on the base, the failure is the task's. Red on the base too, it is not, and the task goes on with the note `<precheck|gate> command fails on the base <short> too, so it is not the task's and was passed: <command>`. The run record shows it as `gate=pass(red on base <short>: <command>)` (`gate=off(...)` without a gate run).

The base cannot always tell. The failure stays the task's, and the log says why, when a command before the red one is red on the base (unless that command was itself passed as red on the base), when the run on the base ends with exit code 126 or more (the command could not be run, or a signal ended it), or when the lane cannot be checked out at the base. An earlier command that is red when it runs again after the base is a failure like any other. A task whose commits are all in the base already has nothing to compare: its red command was run on the base, and is passed as red on the base.

Red on both, the worker compares the failing tests by file and name, when both outputs name them as `node --test` does or list the failed files under a line such as `Failed tests:`. A test that fails with the task and not on the base is the task's, and the fix round names only such tests. When an output names no test, only exit codes are compared, so read `red on base` in the run record when you review: new failures in a command already red on the base are not caught then, and a command that is red on the base for another reason than on the task, for example a script only the task adds, is passed too.

Put a named lock at the start of the command: `lk exclusive --name <x> -- <command>`. The reruns then take `<x>` before the heavy slots, the order every other holder uses. A named lock taken inside a script is not seen, and the rerun can then wait on a holder that itself waits for a heavy slot.

With a `bundle` block in the project settings the worker does not run the full `gate` per task: a green `precheck` publishes the task for review, and the bundle gate is the one full gate, which splits a red bundle to find the red task. `run.gate` says otherwise: `true` gates each task as well, `false` skips the gate without a bundle block too.

### A red bundle gate

Splitting a bundle costs a gate run for each part, so a bundle first asks whether the failure is its tasks' at all. When the output of the red command names the test files that failed, the bundle holds every heavy slot and runs each file again by itself, then those still red on the base, in the same lane. A file that is green alone, or red on the base with no failing test that the base lacks, is not the tasks': nothing is split or sent back for it, and the gate goes on. The run record of each task that lands names it: `bundle 1a2b3c4 of 2 task(s); red in the gate and not theirs: test/clock.test.mjs (green alone)`.

Green alone counts only when that run passed the tests that failed, by name. `node --test` reports a test at the file where `test()` was called; when that is a helper, such as a `test/contract.mjs` whose function a test file calls, the helper alone runs no test and exits 0, and the failure stays the tasks'.

This works for:

- a plain `node --test` command, without `--test-shard` and without a coverage threshold (`--test-coverage-lines` and the like): one file alone says nothing about either;
- a gate script that reads `LANEKIT_TEST_FILES`. It prints the failed test files under a line such as `Failed integration tests:`, one per line, paths from the root of the checkout (a `:12:3` after one is fine), ending with a blank line or the end of the output, and only when nothing else failed. A line in the list that names no file of the checkout, as `b.test.ts` for `int/b.test.ts`, makes the whole failure the tasks', and the run log names the line. Only this list counts: without it the failure is the tasks', also when the script shows the output of a `node --test` that names failed tests. When the variable is set, it names a file that lists test files, one per line, and the script runs only those:

```
if [ -n "$LANEKIT_TEST_FILES" ]; then exec npx vitest run $(cat "$LANEKIT_TEST_FILES"); fi
```

Any other red gate is split as before. So is one that did not run to its end, as a gate that a signal killed (exit code 126 or more): its output may lack a failure.

When two parts of a bundle that share no task fail at the same command with the same failing tests and the same message, the fault is in what the gate runs in, a stale database for example. The bundle stops splitting, sends none of those tasks back and puts one question with the message in the inbox. Put it right, answer the question and run `lk bundle` again.

## When there is nothing to do

The worker looks at the stores again every `run.pollSec` seconds (120 by default), and at once when a lane finishes a task. It starts when a task gets its green light: an answer arrives, a dependency lands, a plan becomes active.

Three optional things fill or bound the idle time:

- `run.reconcile: true`: each tick first lands the tasks in review whose work git shows as merged.
- A `bundle` block in the project settings: a worker on a machine with the full check set lands review work as a bundle, when `bundle.min` tasks are ready, when the oldest ready task has waited longer than `bundle.maxWaitHours` (24 by default), or when some are and nothing else is left. It looks before it claims: the next free dev lane bundles instead of taking a new task, so a machine whose lanes are always busy still bundles. A bundle holds the landing lock of its project until it ends: `lk land` and `lk accept` of that project stop with `another landing is running` meanwhile, and other projects land as before. When the work branch gains commits while the gate runs, the bundle is built again on the new tip, gated with `bundle.incomingGate` (or the full gate) and pushed; the tick line then reads `... after 1 gate run(s); next moved by 2 commit(s) by sam, kim during the gate (bundle built again on it, incoming gate green)`. When it cannot, the tick line is lk's own line, whatever the gate commands wrote: it says what moved and names the ref under `refs/wip` that holds the gated commit: see [When the work branch moves under a bundle](configuration.md#when-the-work-branch-moves-under-a-bundle). See [The daily loop](daily-loop.md#bundles).
- `run.whenIdle.gaps`: when no task is eligible, the worker makes one task to close a few open [gaps](gaps.md). A machine profile's `whenIdle.gaps` replaces it on that machine, and `lk config set --machine server whenIdle.gaps.max 0` turns it off there.

For a machine that works alone for days: `run.maxTasksPerDay` caps the tasks a lane starts per day, and `run.stopAfterFailures` pauses the machine after that many tasks in a row ended waiting for input.

## A bounded run

On your own machine the worker can work off a few queued tasks and stop.

| Option | What it does |
| --- | --- |
| `--once` | one pass; waits for the lanes it started |
| `--until-empty` | exits when no lane is running and none can start, and prints why |
| `--project <name>`, `--plan <key>` | only those projects and plans; each may repeat. A plan of a project that has no `run` block or no land branch is refused with that project's name and what it lacks |
| `--tasks <n>` | at most `n` tasks. A task continued from a journal is not counted |
| `--for 2h`, `--until 18:30` | a deadline; nothing starts after it and the running tasks end |
| `--lane <name>` | that lane only; `lk run` inside a lane's folder does the same |

`lk run --plan launch --tasks 3` is the usual form. Ctrl-C once lets the running tasks end and takes no more. Ctrl-C twice stops them at once and parks them: the work goes to `refs/wip/<machine>/<lane>/<id>`, a patch file is written next to the run's log, and the task is `open` again with a note that names both.

## Run it as a service

A service keeps the worker running through a dropped SSH session, a crash and a restart of the machine. Run these in the workspace of a project the machine serves.

```
lk worker install --dry-run     # what would be written and run, nothing done
lk worker install
```

On **Linux** it writes `~/.config/systemd/user/lanekit-worker.service`, runs `systemctl --user daemon-reload` and `enable --now`, and turns lingering on (`loginctl enable-linger`), which keeps a user service running after logout and starts it at boot. When your account may not do that, it prints the one command to run once with `sudo`.

On **macOS** it writes `~/Library/LaunchAgents/dev.lanekit.worker.plist` and loads it into your login session. A launchd agent starts when you log in, not at boot. Its output goes to `$LANEKIT_HOME/logs/worker.log`.

The service runs the node and the lk that installed it, with the `PATH` of the installing shell. After you update lk, the running worker still has the old code: `lk worker stop`, then `lk worker start`. It is restarted ten seconds after a failure, not after it ended by itself.

| Command | What it does |
| --- | --- |
| `lk worker status` | `worker: working`, `idle`, `paused`, `stopped` or `not installed`, with the task of each lane and the age of its heartbeat, and each time in the last day that the host slept while it held claims |
| `lk worker logs` | follow the log (`--lines 100`, `--no-follow`) |
| `lk worker stop` | the worker takes nothing new and ends when its running tasks have ended; it stays stopped |
| `lk worker stop --now` | the running tasks are parked with their work, as after Ctrl-C twice |
| `lk worker start` | start it again |
| `lk worker uninstall` | stop it and remove the unit or the agent |

On **macOS** the worker keeps the Mac awake while it has work: it runs `caffeinate -i -s -w <pid>` while any lane of the machine holds a claim or a task is running, also while the worker is paused, and stops it when the machine holds no claims and no task is running (a paused worker with nothing claimed included), so the Mac sleeps normally again. A worker for one lane (`--lane`) holds it while that lane holds a claim or has a journal, also while paused, or while it has a task it may take now (not while paused). A closed lid on battery still sleeps. `lk config set --machine laptop keepAwake false` turns it off. When the host sleeps anyway while it holds claims, `lk worker status` says so, for example `the host slept 2026-01-05T01:10:00.000Z to 2026-01-05T06:40:00.000Z (5h) while it held DEMO-0042`.

On **Linux** the unit caps the memory of the worker with everything it starts: `MemoryHigh` and `MemoryMax` from the machine profile (`memoryHighMb`, `memoryMaxMb`), by default the host's RAM less 2 GB, with the soft limit 1 GB under it, and `OOMPolicy=continue`. When agents and test runs fill that, the kernel kills a process inside the unit, usually the biggest, and the worker goes on; the rest of the host keeps working. The worker serves every project of the host, so `lk worker install`, from any of their workspaces, reads the machine profile in each project's store (the projects the portfolio assigns to the host, or every project of the machine file without one) and writes the lowest cap any of them sets; `memoryMaxMb 0` turns the cap off only when every profile that sets a memory key says 0, and a profile that sets none counts for nothing. Install from a workspace whose project the machine file does not list, and the worker serves that project alone, so only its profile counts. On a host that shares its RAM with other services, set a lower cap in one profile and reinstall:

```
lk config set --machine server memoryMaxMb 4096
lk config set --machine server memoryHighMb 3584
lk worker install
```

`memoryMaxMb 0` writes no limit. A user unit is limited only where systemd delegates the memory controller to user services (cgroup v2, the default on current distributions); `systemctl --user show lanekit-worker.service -p MemoryMax` shows what applies.

On **macOS** launchd has no memory limit for an agent, so these keys change nothing there, and `lk worker install` says so when the profile sets them. Keep the Mac on power for overnight work: the worker holds `caffeinate` (above), but a closed lid on battery still sleeps; `sudo pmset -c sleep 0` keeps a Mac on power from sleeping at all.

A plain `systemctl stop` or a reboot ends the agent at once and keeps the journal: the worker resumes the same session when it starts again. A lane's lock from before the reboot is taken over even when its pid now belongs to another process: a lock records the start time of its holder, and on Linux the boot id, and the log gets one line, `lk: took over the stale lock ... of pid <pid>, ...: <reason>`. Always run the worker under a supervisor; a worker killed outside one can leave its agent running.

## Pause from anywhere

`lk pause --machine server [--until <ISO time>] [--reason <text>]` and `lk resume --machine server` work from any machine, whether or not the host answers. The pause is a file in the store, or with a [portfolio](configuration.md#a-portfolio-for-several-hosts) one commit there for all the host's projects. The host reads it at its next poll and starts nothing while it is paused; a task already running goes on. Stopping or starting the service itself stays a command on the host.

## See what it does

A worker keeps a heartbeat record in the store for each lane: its phase (`building DEMO-0042`, `review of DEMO-0042`, `gate DEMO-0042`, `bundle gate 2/4: DEMO-0041, DEMO-0042`, `idle`, `paused: limit`), since when, and when it last wrote. Every machine's dashboard shows it, for example `server:s  review of DEMO-0042 for 1h, heartbeat 2m ago`. A heartbeat older than 20 minutes reads `no heartbeat since <time>`: the worker died or lost the network.

While the worker runs a bundle in a lane, the lane's heartbeat follows it: `bundle merging <ids>`, `bundle gate 2/4: <ids>` for each gate run, `bundle landing <ids>` while it pushes and marks the tasks landed, `bundle after: <ids>` while the commands of `bundle.after` run. It names the first three tasks and how many follow, as `DEMO-0041, DEMO-0042, DEMO-0043 and 5 more`. A gate of hours keeps its heartbeat, `lk worker status` reads `worker: working` with the gate on the lane's line, and the lane's run log has each step as it happens (see [Bundles](daily-loop.md#bundles)). The bundle is a process of its own that writes the same store checkout as the worker, so the two take a lock, `$LANEKIT_HOME/locks/store-<project>.lock`, around each store write: the worker puts a heartbeat off by a second while the bundle writes and leaves the lock alone for half a second after a write of its own, and the bundle waits for the worker, up to `LANEKIT_STORE_WAIT_SEC` seconds (300 by default). A heartbeat write that fails, as against a store remote that does not answer, is tried again a heartbeat interval later, not every second. A worker that is killed while its bundle runs leaves the lane at the bundle's phase: the next pass of a worker writes `idle` once the bundle is gone too.

The worker also writes a heartbeat on its own machine, `$LANEKIT_HOME/host/heartbeat.json`, at every pass of its loop and every `runner.heartbeatSec` seconds, with its process id and the lanes it is working. The loop syncs the portfolio and the stores in the background, so a remote that stops answering does not hold it up: that project's sync fails after `LANEKIT_GIT_TIMEOUT_SEC`, the worker logs `lk run: demo: git fetch with origin (...) did not finish within 120 s ...`, goes on with the other projects and tries the remote again in the background on each pass until it answers. A portfolio remote that is down holds up no store, even of a project named `portfolio`. When that was the only project, the worker logs the line and waits for the next pass instead of stopping. While a tick of a project runs, the loop leaves that project's store to the tick, whose own writes keep it current, and syncs it again once the tick ends. The git commands of a tick itself (its sync, the push of a store write, fetches and pushes to the project's origin) still hold up the loop and the heartbeat, and so do the two store writes at the end of a pass, the lane heartbeats it keeps and the host check (both below): a remote that stops answering in the middle of one of them, or the project's origin, can leave the heartbeat up to `LANEKIT_GIT_TIMEOUT_SEC` old per command, and a first clone ten times that.

When another host holds claims and the newest heartbeat of its lanes is older than 30 minutes, the worker puts one item in your inbox, for example `Host server is silent: no heartbeat since 2026-01-05 01:10 UTC while it holds DEMO-0042`, with the claims and the last heartbeat in its body. However many workers see it, there is one item per silence, and none again once you answered it. It is dropped when the host's heartbeat reads fresh again or its claims end (`lk release DEMO-0042`). The worker compares the other host's heartbeat with its own clock, so keep the clocks of your hosts within a few minutes of each other: with a larger difference a host that works can be reported, and reported again at each of its heartbeats. Only the worker over every lane watches other hosts, at the end of every pass and also while it is paused: `lk run --lane a`, or `lk run` inside a lane, does not. Before it raises or drops an item it syncs the store, and when the remote does not answer it raises nothing and logs `lk run: demo: host check skipped, the store did not sync: ...`.

A worker that is paused, or whose lane holds a claim you made by hand with `lk start`, ticks nothing there, so the pass of the worker over every lane rewrites the heartbeat of each such lane every `runner.heartbeatSec`: a silence most often means that the worker stopped or lost the network. The pass keeps the phase the lane rests at, such as `idle` or `waiting for resources: ...`, with its `since`, and for such a record makes no store commit between two heartbeats. It leaves alone a lane a tick works in, also the tick of a second `lk run` on the machine, and keeps the `building DEMO-0042` of a lane whose task the worker takes up again at a later pass, as after a failed agent attempt. Only the `building DEMO-0042` of a lane nothing takes up again, as a killed worker left it, or a lane without a record, is written at once: `idle`, or `paused: <reason>` while the machine or the project is paused on this host. When the heartbeat or the host check fails, the worker logs one line (`lk run: demo: heartbeat failed: ...`, `lk run: demo: host check failed: ...`) and the pass goes on.

With `notify` in its profile the worker that raised the item also runs that command once, for example `lk config set --machine laptop notify 'curl -s -d "$1" https://push.example.invalid/demo'`. The command runs beside the worker and is killed, with what it started, when it still runs after a minute or when you stop the worker; when it cannot start, exits nonzero or is killed, the log has a line such as `lk run: notify for DEMO-0043 failed: exit 3`. A host on an lk older than this keeps no heartbeat for a lane without a tick, so it can be reported silent while it is paused or holds only claims you made by hand: set `notify` once every host that reads the store runs an lk that has it.

Under "Lanes and hosts" the dashboard, the team report and the status page list a lane while it is registered on the machine that writes them, has a heartbeat record or holds a claim. A lane you removed, or an older name that landed tasks still carry, gets no line of its own; its work stays in the totals of its machine.

At the end of every tick the worker writes the status page, `STATUS.md` in the store, so you can check progress on the git host from a phone. `lk portfolio` lists every host of every project with what it is doing.

## Machine profiles

What a machine takes and how hard it may work is one file per machine in the store, `config/machines/<machine>.json`. You change it from any machine, and the machine reads it at its next sync.

```
lk config set --machine server tiers '["fast","standard"]'
lk config set --machine server lanes 4
lk config set --machine server provides '["docker"]'
lk config get --machine server
```

| Key | Default | Meaning |
| --- | --- | --- |
| `tiers` | all | the tiers the worker takes on this machine. A task without a tier counts as the strongest |
| `roles` | all | the roles it takes. A task without a role is always taken |
| `provides` | nothing | what the machine offers, as words such as `docker` or `macos`. A task with `needs: [docker]` is taken only where `docker` is provided |
| `lanes` | no limit | the most tasks the machine holds claimed at once |
| `heavy` | none | command prefixes that are heavy: gate and precheck commands that start with one take turns under a machine-wide lock. The agent runs with a PATH shim, so a heavy command it starts itself (`pnpm test`, `npx vitest`) waits its turn too, with a `waiting for ...` line on standard error; `lk precheck` inside the agent takes the slot only once (SPEC 13.5) |
| `heavySlots` | 1 | how many heavy commands run at once |
| `minFreeMemMb` | 1500 | the worker takes no task with less free memory (on Linux `MemAvailable`; on macOS free, inactive, purgeable and speculative pages) |
| `env` | none | environment variables for every command lk runs on this machine |
| `set` | `full` | the check set: `full`, or the name of a set under `sets` in the project settings |
| `whenIdle.gaps` | the project's | replaces the project's `run.whenIdle.gaps` on this machine; `{ "max": 0 }` makes no idle gap task here |
| `keepAwake` | `true` | on macOS, keep the host awake with `caffeinate` while the worker has work; `false` lets it sleep |
| `memoryMaxMb` | RAM less 2048 | on Linux, the hard memory limit in MB of the worker's systemd unit (`MemoryMax`); `0` for none. Takes effect at `lk worker install`; the lowest of the profiles of all projects the worker serves applies |
| `memoryHighMb` | 1024 under `memoryMaxMb` | on Linux, the soft limit in MB (`MemoryHigh`): above it the kernel reclaims memory hard and slows the worker down |
| `notify` | none | a command run once for each silent-host item this worker raises, with the item's title as `$1` (also `LANEKIT_NOTIFY_TITLE`, `LANEKIT_NOTIFY_ID`, `LANEKIT_NOTIFY_HOST`); for example a `curl` to a push service. Killed with what it started after a minute; a failure is one line in the worker's log. Set it once every host that reads the store runs an lk that has it |
| `bundle.after` | none | commands that run on this machine after each bundle, in the main checkout, for example a pull in a try-out checkout. Skipped with a warning when the workspace has no main checkout (SPEC 7.3) |

**Lighter check sets.** A machine that cannot run the full gate picks a lighter one:

```
lk config set sets.light '{"gate":["npm run test:unit"]}'
lk config set --machine server set light
```

A machine on a lighter set does not land: `lk land` refuses there, and its work goes to review, to be gated in full where the `full` set runs.

`tiers` and `roles` narrow only what the worker takes by itself. Claiming a task by id with `lk claim` or `lk start` is a person's choice and is not narrowed by them, but a task whose `needs` the machine does not provide is refused there too. A machine without a profile provides nothing, and with a portfolio it is not worked at all until it has one.

The settings of the worker itself, the `run` block of the project and the `runner` block of the machine file, are in [Configuration](configuration.md#the-run-block).
