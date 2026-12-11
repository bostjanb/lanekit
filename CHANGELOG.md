# Changelog

All notable changes to lanekit are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). lanekit is pre-1.0: file formats
and command behaviour may change between minor versions.

## [Unreleased]

### Added

- A lane of the worker that has nothing eligible can go on without waiting for the bundle,
  in a project that sets `bundle.maxStack` (new setting, default `0`: off). It takes the
  first task, by priority, that is held only by `paths overlap <id>` where every such task
  is in review and passed the worker's review, cuts the lane from that task's review branch
  (from the first with the second merged in when there are two) and records `stacked_on`,
  as `lk start --stacked` does. Never when anything else holds the task (a dependency that
  has not landed, `waits_on`, its plan, a claimed task, a serial path), never on a review
  that was skipped, is red or whose branch moved since, and on at most `bundle.maxStack`
  tasks, counting the tasks those were built on. A lane with an eligible task takes it
  exactly as before, and with `0`, without the key or without a `bundle` block the worker
  does what it did. Two review branches that do not merge are logged once, `not taking
  <id> stacked on <ids>: <why>`, and remembered in `runs/<project>/no-stack.json`; a take
  that is refused for another reason is logged as `cannot take <id>: <why>` and the next
  one is tried. The log says `claimed <id> stacked on <ids>` and the tick line `finished
  <id> (stacked on <ids>)`. The gate phase does not rebase such a lane, also when the
  lane's journal was lost and is made again. When a task under a stacked one leaves review
  without landing, the worker parks the task it stacked and does not build it again on
  something else: a task its lane holds goes back to `open` by `lk park`, its work under
  `refs/wip/<machine>/<lane>/<id>`; a task in review that the worker built goes back to
  `open` as by `lk reject`, its branch under `refs/wip/rejected/<id>`; both with a note
  that names the task and the ref. The worker does this in every tick, at the start of a
  pass and after its bundle, so the task that left review can be taken again at once. The
  parked task is built again when it is next taken; the work at the ref is kept and not
  picked up by itself. A task stacked by hand stays in review, and `lk check` warns as
  before. An lk older than this change refuses a project that sets `bundle.maxStack`.
- `lk accept` refuses a task stacked on a task that has not landed, `DEMO-0004 is stacked on
  DEMO-0002, which is review: ...`: its review branch holds that task's commits, which
  would land without that task's gate. Land the task under it first, or pass `--force` to
  land the branch as it is.
- `lk next` says why a lane has nothing to do: below the eligible tasks it prints `held: <n>`
  and the first five held tasks by priority, each with the reasons that hold it, for example
  `DEMO-0004  p5  paths overlap DEMO-0002; paths overlap DEMO-0003  <title>`. Tasks of the
  other lane kind and tasks held by their plan are left out. The JSON is unchanged.
- A bundle can be followed while it runs. It writes its start, each merge, each gate run's
  start and end with the step that was red, each split, each task it sends back or leaves
  and its end to the lane's run log, `runs/<project>/<lane>.log`, as it goes, and after a
  move of the work branch the move, the commit built again, that gate run and each ref
  written under `refs/wip`; before, the worker logged the output of `lk bundle` only when
  it ended. The worker's heartbeat for the lane reads `bundle gate <n>/<maxGates>: <ids>`
  and is written again every heartbeat interval, so during a long gate the lane no longer
  looks idle and `lk worker status` reads `worker: working` (`bundle merging <ids>` before
  the first gate, `bundle landing <ids>` after the last, `bundle after: <ids>` while the
  commands of `bundle.after` run, which the log names too). A heartbeat names the first
  three tasks and how many follow, `<id>, <id>, <id> and <k> more`; the log names all, and
  each of its entries is one line. The text of `lk status` shows `run <lane>: bundle gate
  <n>/<maxGates>: <ids>` under "Now" and names the gate in the lane's row, which read
  `working, unclaimed` before, with as many of the tasks as leave room for the age and the
  heartbeat; bare `lk` and `--json` show the worker's heartbeat only. A record is read only
  of the bundle that wrote it and still runs. A log or a record that cannot be written
  never stops a bundle: it ends as it would without them, with one warning. Since the
  worker now writes the lane's heartbeat while its bundle writes the same store checkout,
  the two take turns: each takes the lock `locks/store-<project>.lock` around a store
  write. The bundle waits for it, up to `LANEKIT_STORE_WAIT_SEC` seconds (default 300, a
  number above 0); the worker puts its heartbeat off to its next look, leaves the lock
  alone for half a second after a write of its own, and tries a write that failed again a
  heartbeat interval later. A bundle that gives up the wait after its push says which
  tasks are on the work branch without being marked landed, that `lk reconcile --apply`
  marks them, and which review branches and ref stay on the origin. A worker that was
  killed during its bundle leaves the lane's heartbeat at the bundle's phase; the next
  pass writes `idle` once the bundle is gone, in a lane that holds no claim too (SPEC 7.3,
  8.10, 9.4).

### Changed

- `lk bundle --stop` in a lane ends the bundle that runs there, also one the worker started,
  with its gate, and touches no task.
- `lk worker stop` names the tasks the worker waits for, in every project, one line per lane.
  While a stop is pending a second one sends no signal, where it parked the running tasks
  before: it says since when the stop is pending and lists the tasks again. `lk worker stop
  --now` parks them, and `lk worker status` shows a pending stop. A signal that cannot be
  sent is an error.
- A line that says whom lk waits for names the project of the holder, `waiting for laptop:a
  of demo (pnpm test) since ...`, as lanes of two projects can have one name. `lk land`, `lk
  accept`, `lk bundle`, `lk precheck` and the shim of an agent write it at once and again
  every minute. A landing that is refused names the holder too, `another landing is running
  (pid N): laptop:a of demo (lk land) since ...`.
- A gated bundle is no longer lost when the work branch moved while its gate ran. `lk bundle`
  fetches before it pushes; when the work branch has new commits, at that fetch or after a
  refused push, it merges the gated tasks into the new tip as the `bundle: <ids>` commit,
  gates that and pushes, so the work branch shows the new commits with one bundle commit on
  top. The new `bundle.incomingGate` is the list of commands for that gate (without it the
  full `gate` runs again); the commands read the files the new commits changed from the file
  named in `LANEKIT_INCOMING_FILES`, one path per line. One bundle does this at most
  `bundle.maxPushRetries` times (new, default 3). An lk older than this change refuses a
  project that sets either key, as an unknown key: set them only when every machine that
  reads the project runs this version. From the end of the gate until its tasks are marked
  landed, the gated commit is on the origin as `refs/wip/<machine>/<lane>/bundle-<short
  sha>`. Tasks that conflict with the new commits, a red incoming gate, used-up retries, a
  work branch that was rewritten and a push that fails for another reason push nothing and
  send no task back, and the message is one line that says what happened, as `<work> moved
  by <n> commit(s) by <authors>` (with `push refused:` in front after a refused push), what
  lk did and where the gated commit is, in place of git's `fetch first` hint. A push that
  arrived although it reported a failure counts as pushed. `--json` gains `incomingGates`
  and `moved`; the incoming gate runs do not count against `bundle.maxGates`. See SPEC 7.3.

- The landing lock is per project: `lk land`, `lk accept` and `lk bundle` take
  `locks/land-<project>.lock` and no longer the machine-wide `locks/land.lock`, so a long
  gate or bundle of one project does not refuse the landings of another. Two landings of one
  project still refuse with `another landing is running (pid N)`. `lk accept` takes the lock
  before it fetches or changes anything in the lane, not after the checkout of the review branch. A
  `land.lock` that an older lk still holds is ignored.

- A `checks` entry of a result may record skipped tests (`node --test: 740/743, 3 skipped`).
  A result is red only when passed plus skipped is below the total, so a platform that skips
  some tests no longer needs `--force` to land. `lk results` shows the skips in the checks
  column (`checks 740/743 (3 skipped)`); they are not a reason to need attention. The old
  form without a skip count parses as before.

- With a `bundle` block in the project settings, the worker publishes a task for review on a
  green precheck and does not run the full `gate` for it; the bundle gate is the one full
  gate and splits a red bundle to find the red task. The new `run.gate` setting (default
  `true` without a bundle block, `false` with one) says otherwise. The run record shows
  `gate=off`.

### Fixed

- A bundle that is stopped (`lk worker stop --now`, Ctrl-C, SIGTERM) no longer leaves its
  gate running with nobody to read its result, its landing lock and heavy slot with a dead
  process and its lane detached: the gate's processes are ended, the locks are freed and
  the lane goes back to its branch, with one line that says so there and in the lane's run
  log, also while the gate waits for a heavy slot. A bundle that is landing, or that pushed
  and puts its lane back, ends that first. One stopped while the commands of `bundle.after`
  run says that it landed, with its tasks, and exits 0. `lk bundle` runs the bundle in a
  process of its own for this and watches it, and exits as soon as it has said how the
  bundle ended, not a second later. A signal to `lk bundle` that comes just after the same
  signal ended the bundle's own process, as when a service or a process group is stopped,
  is a stop too: the lane goes back to its branch, where it was left detached before.
- A worker that is stopped at once exits although a process that one of its children started
  still holds the child's output open.
- A git command that finds `index.lock`, `HEAD.lock` or another lock file of its repository
  is run again: after lk removed the lock, when it is a minute old and no git process of
  this user works there (`lk: removed the stale git lock <path>: ...`), else when the lock
  is gone within two seconds. Before, a lock file left by a process that died stopped every
  sync of a store and every checkout in a lane until someone deleted it.
- The worker's tick line of a bundle that failed is lk's own line, the last line of the
  bundle's stderr that starts with `lk: `, and no longer its first line, which a gate
  command that writes to stderr could take.

- The worker loop no longer waits on the network: `lk run` syncs the portfolio and the stores
  with git as child processes, side by side, so running ticks go on and are logged when they
  end while a sync waits on its remote. A remote that ran out of time is tried again in the
  background on later passes instead of costing every pass the time limit, and a tick's git
  command to it fails at once until it answers again. A pass in which every store sync failed
  (a single project included) logs the lines as `lk run: <project>: <line>` and waits for the
  next pass instead of stopping with `lk run needs a project with a "run" block`. The loop
  writes a local heartbeat, `<LANEKIT_HOME>/host/heartbeat.json`, at every pass and every
  `runner.heartbeatSec` seconds, `lk run --lane` included. A pass does not sync the store of a
  project while one of its ticks runs, so the pass's fetch or push never races the tick's
  store writes in the same checkout. A tick's own git commands still block the loop for up to
  the time limit; SPEC 4.1 and 8.10 say so. The portfolio and the stores are held down apart,
  so a project named `portfolio` is synced and worked while the portfolio remote is down.
- A result's `questions` entry that starts with the id of a question already in the store
  reuses that question instead of filing a new one titled `<id> <text>`; a chain of such ids
  resolves to the first open one. With none open, an entry is reused only when it adds no new
  text; a follow-up such as `<id> still unclear: ...` to an answered question is filed as a new
  open question. An entry that repeats the text of an open question of the
  same task's earlier result files nothing either. `lk done` prints `question <id> reused`.
- A red precheck or gate command in the worker becomes a fix round only when it is the task's.
  The worker runs the failing command once more alone, holding every heavy slot, and when it
  is red again, on the base the task was rebased onto. Green alone (it failed only beside
  another lane's run) or red on the base too (it fails for every lane), the task goes on and
  the case is noted on it; such failures no longer spend fix rounds and park tasks for the
  owner. A command passed because it is red on the base too shows in the run record as
  `gate=pass(red on base <short>: <command>)`, or `gate=off(red on base ...)` when no gate
  runs (`run.gate` off); only exit codes are compared, so new failures
  added to a command already red on the base are not caught there. On the base the worker
  runs the commands that ran before the red one first (its list, and the precheck commands
  before a gate command), so the red command reads the base's build output and not the
  task's, and runs the earlier ones again on the task's commits afterwards. The failure stays the task's when the base cannot tell: an earlier command is red
  there without having been passed as red on the base itself, the run there ends with exit code 126 or more, or the lane cannot be checked out. A
  task with no commits of its own left on the base has its red command passed as red on the
  base. A command that starts with `lk exclusive --name <x>` has `<x>` taken before the heavy slots
  for these reruns, as every other holder takes them. A tick after a worker killed on the
  base goes back to the task's commits first, also when it is paused. The notes are written
  once per base and command and do not make the next prompt say the item text changed.
- `lk status`, the status page and the team report list a lane only while it is registered on
  this machine, has a heartbeat record or holds a claim. An actor that only the history of the
  store names, such as a removed lane or a bare machine name, no longer shows as an idle lane;
  its work stays in the figures of its machine. In JSON each machine gains `idleSince`.
- A network git command (fetch, push, pull, ls-remote, clone) has a time limit,
  `LANEKIT_GIT_TIMEOUT_SEC` (default 120 s, a clone ten times that, only 0 turns it off, a positive value under
  a millisecond counts as one; a value
  that is not a number of seconds is refused). A connection that died while the
  machine slept made a store fetch wait for hours and froze `lk run`; now the sync fails with
  one line naming the remote and the limit, without the user and password of a remote URL,
  and a worker with more projects goes on with the others; a push that runs out of time is not
  retried. A first store clone that runs out of time fails with the clone line and leaves no
  checkout behind, instead of falling back to a fetch with a tenth of the limit. ssh gets keepalives and a connect timeout
  (`ServerAliveInterval=15`, `ServerAliveCountMax=4`, `ConnectTimeout=20`) unless
  `~/.ssh/config`, `GIT_SSH_COMMAND`, `GIT_SSH` or `core.sshCommand` chooses them. See SPEC 4.1.
- A lock records the boot id of the machine and the start time of its holder beside the pid,
  and is stale when the boot id differs, when its pid is now another process or a thread of
  one (Linux accepts a thread id in `kill 0`), or when it names no pid. A lane locked by a pid
  from before a reboot is no longer held until somebody removes the lock by hand. Taking over
  a stale lock writes one line to standard error that names the old holder and the reason.
  On macOS a process takes its own start time when lk loads, so a worker that takes its first
  lock days after it started still records the start `ps` reports and is not taken over.
  On macOS the start time alone decides: the boot time moves when the clock is stepped after
  a wake, which would have let another lk take over a live lock. The start `ps` reports is
  read in UTC, so a holder started in the hour repeated when daylight saving time ends is not
  judged an hour off and taken over.
- The worker bundles before it claims: when a bundle is due, the first free dev lane that
  would take a new task bundles instead. Before, it started tasks in every free lane first
  and bundled only in lanes left free, so a machine whose lanes were always busy never
  bundled and tasks waited in review for days. A bundle is also due when the oldest ready
  task has waited longer than the new `bundle.maxWaitHours` (24 by default), even with fewer
  than `bundle.min` ready.
- `lk workspace sync` writes the guide text into the workspace `CLAUDE.md` instead of an
  `@AGENTS.md` import. Claude Code started in a lane saw the import as one from outside its
  working directory and asked, for each lane, to allow it, which stopped background workers.
- A gap command in a project without a gap register names the store setting
  (`lk config set gaps '{"dir":"docs/gaps","prefix":"GAP"}'`) instead of `lanekit.json`, which
  no longer holds the settings of a store project. `docs/gaps.md` says where the setting lives.
- On macOS the free-memory check of the worker (`minFreeMemMb`) counts free, inactive,
  purgeable and speculative pages (from `vm_stat`) instead of only the free pages that
  `os.freemem()` reports, so the worker starts on a machine with plenty of reclaimable memory.
- `lk run --plan <key>` for a plan of a registered project that is not served (no `run` block
  or no land branch) names that project and what it lacks, instead of "no such plan". A typo
  given together with such a plan is named too ("no such plan"), with the known plans listed
  once.

### Added

- The worker over every lane (`lk run` without `--lane`, outside a lane) that sees another host's
  heartbeat older than 30 minutes while that host holds claims raises one owner inbox item, `Host
  <host> is silent: no heartbeat since <time> while it holds <ids>`, with the claims and the last
  heartbeat in its body. The item is raised once per silence, whichever workers see it, and
  dropped when the host's heartbeat reads fresh again or its claims end. The check compares the
  host's heartbeat with the clock of the worker that looks, so the hosts' clocks must agree to
  within a few minutes: with a larger difference a healthy host can be reported, and again at
  each of its heartbeats. Before an item is raised or dropped the store is synced, and nothing is
  raised while the remote does not answer.
  The new profile key `notify` is a command the worker runs once for each item it raises, with the
  title as `$1`, to put the news on a phone; its process group is killed when it still runs after
  a minute, and a command that fails is one line, `lk run: notify for <id> failed: <reason>`.
  While its machine holds claims, the same worker keeps the heartbeat of each lane no runner works
  in (it is paused, or the claim was made by hand, also from the project's own checkout), so it is
  not called silent. A rest phase a tick wrote, such as `waiting for resources: ...`, and the
  phase of a lane the worker resumes at a later pass, as after a failed agent attempt, stay as
  they are and are written again only when the heartbeat is due: the pass makes no store commit
  for them between two heartbeats. A working phase in a lane nothing resumes, as a killed tick
  left it (`building <id>`), becomes `idle`, or `paused: <reason>` while the machine or the
  project is paused on this host. A one-lane worker (`lk run --lane <name>`) does neither. A host
  on an lk without this change keeps no heartbeat for a lane without a tick, so it can be reported
  silent while it is paused or holds only claims made by hand: set `notify` after every host that
  reads the store runs an lk that has it.
- A result file takes `verdict` (`pass`, `fix` or `block`) and `findings`. Lines outside the
  grammar are kept as `notes` instead of refused, with a warning that names their line
  numbers; a `notes: <text>` line is a note without a warning, so a stored result can be
  given again and is stored the same. The notes hold up to 4000 characters in all (their text
  and one line break between two notes); the rest is cut and a second warning says how many
  notes were stored. A line whose first word is the name of a section, `verdict`, `blocks`
  or `waits_on` with a colon after it is never a note, whatever its case and whatever stands
  before it: indented, capitalised, in a list or a quote (`- checks: unit: 1/4`), in bold,
  with a space before the colon or malformed (an unterminated list or quote, a bad `checks`
  entry) it is an error, so a failing check is not lost.
  `lk brief` and `lk results` show the verdict.
- `lk worker install` on Linux caps the worker's memory: the systemd unit carries
  `MemoryHigh` and `MemoryMax` from the new machine profile keys `memoryHighMb` and
  `memoryMaxMb` (default: the host's RAM less 2 GB, the soft limit 1 GB under it; `0` turns
  the cap off) and `OOMPolicy=continue`, so an agent or test run that fills the machine is
  killed inside the worker's unit instead of freezing the host, and the worker goes on.
  The worker serves every project of the host, so `install` reads the profile in each
  project's store and takes the lowest cap any of them sets; installed from a project the
  machine file does not list, the worker serves that project alone and only its profile counts.
  launchd has no such limit; on macOS `install` says so when the profile sets one.
- The `migrations` block of the project settings (SPEC 7.4) names the migration chains of a
  project: `chains` (a `*` in `dir` gives one chain per folder, `{1}` names it) or
  `chainsCommand`, the units regex and key format, ledgers, kept units (`keep`), `adapter`,
  `fold`, `squash`, `workDatabases`, `commands`, `protect`, `archiveTags` and `squashName`.
  Every key is validated, including what each fold and squash mode needs; any key set to
  `null` is the same as absent. `squash: pack` and `manual` need `branches.base` set
  explicitly, so the work branch they squash can never be the base branch read from
  `origin/HEAD`. Nothing acts on the block yet besides `lk migrations list`.
- `lk migrations list [--all]` prints the chains of the checkout with their ledgers and units
  in key order (numbers, dotted versions, timestamps), and marks each unit kept, protected
  (on the base branch or a ref of `migrations.protect`) or new. A protected unit that the
  checkout added files to under the same key collides: it is listed and counted with its new
  files apart. A conflicted file in the middle of a rebase or merge is listed once.
- On macOS the worker holds `caffeinate -i -s -w <pid>` while the machine holds claims or a
  task is running, and releases it when idle, so the host no longer idle-sleeps in the middle
  of a night's work; with `--lane` it holds it while that lane has a claim or a journal,
  also while paused, or a task it may take now (not while paused). A machine profile's
  `keepAwake: false` turns it off. The worker records each time the host slept while the
  machine held claims (at the look before or after the sleep, and right after each tick with
  the task it worked, so a task claimed and landed while the host slept counts), and
  `lk worker status` shows those of the last 24 hours.
- The worker starts an agent with a PATH shim: a command the agent runs that matches the
  machine's heavy prefixes (`pnpm`, `npx`, `vitest`, `turbo` ...) waits for the heavy slot
  like `lk precheck`, with the waiting line on standard error. `lk precheck`, a gate or
  `lk exclusive` run by the agent take the slot once; the commands they start do not wait for
  it again. For Claude Code the shim is put first on `PATH` again through `CLAUDE_ENV_FILE`;
  an adapter names such a variable in its new optional `envFile` member (`docs/agents.md`).
- A machine profile may hold `whenIdle.gaps` (`max`, `severity`, `paths`, `tier`), which
  replaces the project's `run.whenIdle.gaps` on that machine; `max` 0 turns the idle gap work
  off there. `lk config set --machine <name> whenIdle.gaps.max 0` sets it from any machine.
- The workspaces of a machine are lk's own state (`workspaces` in `state.json` of the
  lanekit home). lk records a workspace the first time it runs in it, and `lk init`,
  `lk machine sync` and `lk lane create` record theirs; the worker and `lk portfolio` find
  every project from that list. `~/.config/lanekit/machine.json` is optional: the
  `projects` of an existing one are read and copied into the list, and `lk check` says
  when `projects` or an empty `lanes` is no longer needed.

- Lanes are folders: in a workspace with a `lanekit.json`, every git checkout under
  `lanes/` is a lane, and the file's `lanes` holds only the exceptions (`kind`, `own`,
  `worker`, a `path` outside `lanes/`, `ignored`). `lk lane create`, `lk lane add` and
  `lk lane remove` write there instead of the machine file, and `lk lane list` says where
  each lane is listed. The machine file's `lanes` is still read; `lk check` warns about it
  and `lk workspace sync` moves it into `lanekit.json`.

- The workspace file is `lanekit.json` at the workspace root: the project, the store, the
  main checkout folder and `lanes`, the lanes that are not plain dev lanes (`kind`, `own`,
  `worker`). `lk init`, `lk machine sync` and `lk config migrate` write it. A `lanekit.json`
  with any other key holds project settings, as before, and keeps working until
  `lk config migrate` moves them to the store; at the workspace root that file is then
  rewritten in place. The old `.lanekit/workspace.json` is still read: `lk check` warns
  about it and `lk workspace sync` converts it.

- A command that names a task runs in the lane that holds its claim. At the workspace root
  `lk land <id>`, `lk precheck <id>`, `lk up <id>`, `lk down <id>`, `lk done <id>`,
  `lk brief <id>` and `lk note <id>` act in that lane, with its actor, so an agent started
  at the root claims with `lk start`, works in the printed path and lands without changing
  folder. Inside the lane that holds the claim nothing changes; inside another lane they
  are refused and name the lane that holds it. `lk accept <id>` at the root runs in the
  first free lane. Without an id, `lk land`, `lk accept` and `lk precheck` at the root still
  refuse and name the free lane.

- README: a diagram of how lanekit is organised (the project repository, the store, the
  optional portfolio, a machine with its workspaces, plan documents, main checkout and
  lanes, sessions and the worker) and a paragraph on how a task moves through them.

### Fixed

- A store checkout whose branch was fetched but never checked out, as an interrupted first
  clone leaves it, is repaired on the next sync by checking out the fetched branch. When
  that fails, the command is refused with one line that names the checkout and says to
  delete it and run again; before, every command failed in `git rev-list`.
- A lane without a `lanekit.json` works on its own checkout. The gap commands, the gap ids
  that `closes` and `depends_on` are checked against, and the path arguments of
  `lk gap list` resolve against the current lane; before, a lane found through the
  workspace file used the main checkout, or the workspace folder when there was none, and
  `lk gap list` there showed no gaps. The main checkout keeps its role for `lk lane add`
  and `bundle.after`.
- A workspace without a main checkout: at its root `lk gap new` and `lk gap close` refuse
  and name the free lane; `lk gap list`, `show` and `check`, the dashboard, the reports and
  the worker's idle gaps read `origin/<landBranch>` in a lane. `bundle.after` is skipped
  with a warning instead of running in the workspace folder, and `lk lane create` takes the
  origin and the `lane.copy` files from a lane.

## [0.10.0] - 2026-11-28

### Added

- Documentation under `docs/`, one page per question: getting started, working through an
  agent (with prompts to copy), concepts, the daily loop, the worker and machine profiles,
  the console, configuration with every key and default, and gaps, with `docs/index.md` as
  the entry. `docs/commands.md` is generated from the commands by `npm run docs:commands`.
  `docs/queue.md` is folded into `docs/worker.md`. Tests check every relative link and
  anchor, the generated command page, the command names the pages use and the sample
  outputs (`plans` and `inbox` are new samples).
- Hosts from the console and the command line: `lk host list|pause|resume|assign|unassign|lanes
  <host> [--project <p>]` and `lk project priority <project> <n|none> [--host <host>]`, each
  change one commit to the portfolio; `lk host pause <host>` is `lk pause --machine <host>`.
  A host's project can be paused on its own (`hosts.<h>.projects.<p>.paused`): that host's
  worker leaves the project and works the rest. `lk ui` gains a Hosts tab when the machine
  names a portfolio: every host with its state, task, heartbeat age and its projects in
  order with their lanes, the host's own priority marked, and keys to pause or resume a host
  or one project on it, move a project up or down, assign or remove it and set its lanes.
  A host's lanes are limited by the lanes known for it. See SPEC 10.8.
- Console actions: on the Plans tab of `lk ui` and in the detail of a plan, `u` and `d` move
  the plan a row up or down by its priority, `p` pauses, `c` resumes, `x` drops (it asks
  first), `o` reopens, `w` sends it back to draft with a note, `a` adds or removes an `after`
  entry and `n` (Plans tab) starts a draft plan; in the detail of an item `p` sets its
  priority and `t` its tier. Each is one store commit through the function of `lk plan ...`
  or `lk set`, with the same commit subject. The console never offers an item's paths,
  dependencies or state, and refuses them for a claimed item.
- Fleet view: `lk portfolio` prints under each project, in priority order, its hosts (the ones
  the portfolio assigns there, else the ones the store has a profile for) with state
  (working, idle, paused, no heartbeat, no profile), the task and its age, the idle time and
  the heartbeat age, and a hint when eligible work is refused by every assigned host (tier,
  role, needs or no profile). The dashboard and the console Overview get a Hosts section that
  lists every host the store has a profile for, idle ones included. See SPEC 10.7.
- A portfolio repository: one private git repository per owner or organisation with a
  `portfolio.json` that lists the projects (name, repository, store, priority, group) and the
  hosts (the projects each works, lanes per project, an own priority, paused or not).
  `lk machine sync --portfolio <remote>` sets a host up from it: a workspace and lanes for
  each assigned project and the machine file, which then names the portfolio. On such a
  machine `lk pause --machine <m>` and `lk resume --machine <m>` need no project and pause
  the host for all its projects in one commit to the portfolio; `--project <dir>` keeps a
  pause to one project. The worker reads the portfolio at every check: it works a project
  only when the portfolio assigns the host there and the project's store has the host's
  profile, orders projects by the host's priority and holds at most `lanes` tasks in a
  project. A machine without a portfolio works as before.
- `lk bundle [--plan <key>] [--dry-run]` lands the ready tasks in review as one gated
  bundle: the base branch merged in first, each task merged `--no-ff` by plan and phase in
  dependency order, one gate run, one `bundle: <ids>` commit on the work branch. A task
  whose merge conflicts, or whose branch changes a serial path that the work branch also
  changed, goes back to `open` as `lk reject` does; a red bundle is split in order up to
  `bundle.maxGates` gate runs. `bundle.after` in a machine profile runs after a bundle.
  With a `bundle` block in the project settings the worker bundles by itself when
  `bundle.min` tasks are ready or nothing else is left. See SPEC 7.3.
- Plans take `after: [<plan> | <plan>:<phase> | <id>]`, the owner's sequencing. A task of the
  plan is not eligible until every entry is over; `depends_on` is unchanged.
  `lk plan after <key> add|rm <ref>` edits the list, `lk plan after <key>` and
  `lk plan show` say what each entry still waits for. See SPEC 3.
- `lk demo [<dir>]` makes a throwaway workspace in a minute: a local store with a sample plan
  of a dozen tasks in every state, and the lanes `a` and `b` of a tiny sample repository, so
  `lk`, `lk ui` and `lk plan show greeter` have something to show. `lk demo --remove` deletes
  it. `npm run docs:samples` writes the sample outputs in the README from a fresh demo, and
  a test fails when they drift. See SPEC 10.5.
- Tasks take `needs: [<word>...]` and machine profiles take `provides: [<word>...]`. `lk next
  --take` and the worker skip a task whose needs the host does not provide, `lk claim` and
  `lk start` refuse it, and `lk plan check` warns about a need no profile provides. `lk new`
  takes `--needs a,b`. See SPEC 1.4 and 2.2.
- `lk run` is the worker of a machine. Started outside a lane, one process serves every
  project in the machine file's `projects` by priority, fills `server` lanes and free `dev`
  lanes up to `maxActiveLanes`, and looks again when a lane ends or every `run.pollSec`
  seconds. `--until-empty` exits when nothing is left. It takes tasks of `active` plans and
  tasks without a plan, by priority and then by how many open tasks they unblock. A stop at
  the turn limit is resumed once when the tree holds changes. `run.reconcile` runs
  `lk reconcile --apply` in each tick. See SPEC 8.3, 8.4 and `docs/queue.md`.
- `branches.deleteMerged` (default `false`, only with `branches.base` set under that name) lets
  `lk reconcile --apply` delete the remote `review/<id>` branch of a landed task once the base
  branch holds it, and `branches.archiveTags` pushes a tag `archive/<id>` first. The dashboard
  line shows how far the work branch is ahead of the base as tasks in bundles, with the age of
  the oldest. See SPEC 1.3, 7.2 and 9.
- `lk worker install|uninstall|start|stop|status|logs` runs the worker as a systemd user
  service with lingering (or prints the one command that turns it on) on Linux, or as a
  launchd agent on macOS, restarted on failure. `stop` lets the running tasks finish, `stop
  --now` parks them with their work, `status` shows running, paused, idle or working with the
  task and heartbeat, and `--dry-run` prints what would be written and run. `lk pause
  --machine <name>` from any machine stops a host that is not reachable at its next poll. See
  SPEC 8.13 and `docs/worker.md`.
- `lk run` for a bounded run: `--project <name>` and `--plan <id>` (repeatable) narrow what it
  takes, `--tasks <n>`, `--for <duration>` and `--until <time>` end it, Ctrl-C once lets the
  running tasks end and takes no more, and Ctrl-C twice parks them with their work and a patch.
  `lk lane add <name> --own --worker` lets the worker use the project's own checkout, which
  it refuses otherwise, and then only when it holds no claim, no change and nothing unpushed.
  `--project` of `lk run` takes a project name, not a directory. See SPEC 8.3 and 8.9 and
  `docs/queue.md`.
- Project setting `serialPaths`: paths where two branches cannot both add a file, such as a
  migration chain. A task on one is not eligible while another task on it is claimed or in
  review, a stacked claim does not skip this, and `lk plan check` reports two unchained tasks
  on a serial path as an error. See SPEC 3 and 11.3.
- `lk ui` is a console with four tabs: Overview (the dashboard, with rows to mark), Plans,
  Inbox and Lanes. `enter` shows the item, plan or lane of the marked row, `?` lists every
  key, and the last line names the keys of the current tab. It redraws from the local
  checkout every 5 s and syncs in the background every 30 s. `lk ui --tab <name>` opens on
  a tab, and prints that tab when there is no terminal. See SPEC 9.8.
- `lk init` sets a project up in one step: it detects the remote, the default branch, the
  package manager, the test and lint scripts, the cores and the memory, asks for each value
  with the detected one as the default (`--yes` takes them all), and makes the workspace,
  the store with its settings and the machine's profile, and the first lane.
  `lk init --machine` adds a machine to a store that exists. The store may be a branch of
  the project's remote, `lanekit/store`, which is the default.
- A lane may be the project's own checkout: `lk start` and `lk land` work on the land branch
  itself with no `lane/<name>` branch, rebase and push it, keep the repository's commit
  signing, and refuse while the tree holds changes outside the task's `paths`. `lk accept`
  refuses there. `lk check` warns about a clone lane with a Compose file whose project name
  would come from the folder name. See SPEC 6.4 and 2.5.
- Machine profiles in the store, `config/machines/<machine>.json`: the tiers and roles a
  machine takes with `lk next --take` and the runner, `lanes`, `heavy` and `heavySlots`
  (several heavy commands at once), `minFreeMemMb`, `env`, and `set`, which names a lighter
  gate and precheck from the new project setting `sets`. `lk config get` and
  `lk config set` take `--machine <name>`; `lk check` reports a profile it cannot read.
  `lk land` refuses on a machine that runs a lighter set.
- `lk start [<id>]` at the workspace root (outside every lane) picks the first free lane, one
  with no claim, a clean tree and no commit origin lacks, prepares it, claims and prints its
  path. `lk lane free` prints that lane. `lk land`, `lk accept` and `lk precheck` outside a
  lane name the free lane. See SPEC 6.4.
- The store can hold the project settings: `config/project.json` replaces `lanekit.json`
  once it exists, with the agent rules and prompts in `config/agents/`. A workspace file
  `.lanekit/workspace.json` finds the store from any folder below it. `lk config migrate`
  moves a `lanekit.json` there; `lk config get` and `lk config set` read and change the
  settings. See SPEC 1.3.
- `branches.base` and `branches.work` name the branches; `integrationBranch` and
  `landBranch` are still read as their old names. Without a base branch, the default
  branch of the remote is used.
- `lk workspace sync` writes the workspace `AGENTS.md` from `config/agents/AGENTS.md` of
  the store and a `CLAUDE.md` that imports it; `lk sync` keeps them current.
- `lk check` warns about a configured branch that origin lacks, branch names that cannot
  both exist, a `lanekit.json` that is no longer read and store settings changed by hand.
  The dashboard hints for a day after the gate or the precheck changed.
- Plan states `draft`, `proposed`, `active`, `paused`, `done` and `dropped`; `waiting` is
  now `paused` (the old value still loads and reads as `paused`). `lk plan
  pause|resume|drop|reopen|done|rework <key> [--note <text>]` moves a plan, and a task of a
  draft, paused, done or dropped plan is not eligible, so the workers and `lk claim` skip
  it. `lk plan new --draft <title> [--body <text> | --edit]` makes a draft plan, which the
  dashboard and the status page list as needing planning. `lk plan apply` keeps a plan's
  `## Log`. See SPEC 2.3, 3 and 5.
- Up to three hints on the dashboard, from fixed rules: review work that git shows as
  merged, questions that wait on the owner, a configured branch missing on origin, and
  eligible work that only a stronger session than the last one may take. `lk claim` and
  `lk start` remember the `--tier` of the session for the last one. See SPEC 9.4.
- `lk status --brief`: the status in a few lines for an agent, under 2 KB; with `--lane`
  it prints nothing outside a lane.
- `lk agent-guide --hook` prints a Claude Code `SessionStart` hook for the user's settings
  that runs `lk status --brief --lane`. See SPEC 13.3.

### Changed

- `README.md` is a front page of under 10 KB: what lanekit is and for whom, the dashboard
  sample, the demo in a minute, a project in five, the prompt for an agent, the daily loop
  as one diagram, how it differs from single-machine agent tools, and links into `docs/`.
  Everything else it held is in `docs/` and `SPEC.md`. A test keeps the size.

- The test suite removes its temporary folders: each test file works under one folder of
  its own in the system temp directory and deletes it when the process ends.
- The runner takes a task of a plan only when the plan is `active`; a task of a `proposed`
  plan waits. In a `dev` lane it leaves a claim it did not journal to the session that made
  it. `docs/queue.md` describes how the worker takes work; the shell loop it held is gone.

- `lk init` no longer writes `lanekit.json` and no longer takes `--integration`: the
  settings go to the store and the base branch is `--base`. See SPEC 10.3.
- lk clones and fetches only the store's branch of the store remote.
- `lk status` is the dashboard of bare `lk`. The tree of every plan, phase and open item
  that it printed is now `lk plans [--plan <key>]`. See SPEC 9.4.
- The dashboard and the status page: a header with the machine, the time and the age of
  the last sync; Now lists the claimed tasks and counts the tasks in review per actor with
  the age of the oldest (no row per review task); no forecast (it stays in `lk plan show`
  and `lk report`); `landed in 7 days`. The dashboard lists the first 6 plans with work
  left, one line each, and folds done, dropped, complete and empty plans into one line;
  who else is waited on is one line under Needs you.
  JSON `working` holds the claimed tasks only; `review`, `landed`, `hints`, `machine` and
  `syncAgeMs` are new.

### Fixed

- `lk demo` gives the machine a profile of two tasks at once in the demo store, so `lk start`
  in lane `b` takes a task on a machine that `lk init` sized for one. See SPEC 10.5.

## [0.9.0] - 2026-11-28

### Added

- `lk reconcile`: marks the tasks in review as landed when git shows their work in the land
  or integration branch (or a branch named with `--into`). A dry run unless `--apply`;
  candidates land only when named in `--accept`. See SPEC 7.2.
- `lk --version` (and `-v`) prints the version. See SPEC 4.3.
- `minVersion` in the project file: a command that writes to the store, run by an older
  `lk`, is refused with exit 2; reads still work. See SPEC 1.3.
- A sync slower than 5 s (`LANEKIT_SLOW_SYNC_SEC`) prints which git step was slowest. See SPEC 4.1.

- `lk done` inside a lane lands a task at once when there is nothing to merge: no commit
  past `origin/<landBranch>` and no `origin/review/<id>`. A task that declares no `paths`
  lands with a run record that says so; one that declares `paths` is refused with a hint,
  and `--nothing-to-merge` overrides. See SPEC 5 (`lk done`).

- `lk note <id> <text>` appends a dated line under `## Log` of an item. `lk show` and the
  dashboard (Now) show the last log line, and `lk check` warns about a summary over 300
  characters. See SPEC 5.

- `src/merged.mjs`: the merge verdict of each task in `review` against the target branches
  (`merged`, `partly merged`, `candidate`, `no evidence`), read from git. A commit subject or
  a branch name alone is never more than a candidate. No command uses it yet. See SPEC 7.1.

- `lk check` reports an open task whose path covers the whole gaps directory, and a write
  refuses such a path on a new task or when its `paths` change. See SPEC 2.5.

### Changed

- The dashboard, the reports, the portfolio and `lk gap list` read the gap register from
  `origin/<landBranch>` (`git ls-tree` and `git cat-file`, no checkout) when the project
  names a land branch and the checkout has it. See SPEC 12.5.
- Lane rows come from the claims in the store. Only the runner writes `activity/<machine>/<lane>.json`,
  now a heartbeat: at most every `runner.heartbeatSec` (default 600, at most 600) or when the phase
  changes. `lk start`, `claim`, `next --take`, `precheck`, `land`, `accept`, `done` and `park` no
  longer write it, and a record without `heartbeatSec` is ignored. A heartbeat older than 20 minutes
  reads `no heartbeat` and the row falls back to the claim. See SPEC 8.10 and 9.6.
- A read command skips the sync when the previous one on the checkout is under 30 s old
  (`LANEKIT_FRESH_SEC`; 0 turns it off). Writes and `lk sync` always fetch. See SPEC 4.1.

## [0.8.0] - 2026-11-26

### Added

- `lk next --take --max-tier <t> [--as <actor>]` claims the first task a session of that tier
  may take and prints `<id>:<plan>:<model>`, or exits 3 when none fits. A task without `tier`
  counts as the strongest tier; a task without a model is never taken. Selection runs inside
  the claim's write, so two lanes never take the same task. `docs/queue.md` holds the
  reference queue loop. See SPEC 3.
- `lk park <id> --note <text> [--patch <file>]` gives a claimed task back through the same
  change as `lk release` and records the note and the patch location in a `## Parked`
  section. `lk next --take` now refuses while the actor holds a claimed task (exit 2) unless
  `--allow-held` is given, and passes over the tasks in `--skip <ids>`. The reference queue in
  `docs/queue.md` resumes a turn-limit stop once, then saves the work as a patch beside the
  agent's output, parks the task, resets the lane and takes the next one. See SPEC 3 and 5.
- `lk ui [--who <name>]` shows the questions that wait on the owner in the terminal, oldest
  first, with the recommended option first. A number key answers through the same write as
  `lk answer`, which gains `--note <text>`. Without a terminal it prints the inbox. See SPEC 5.
- Stacked claims may overlap tasks in `review` and record them in `stacked_on`; a claimed
  task still collides. See SPEC 3.
- Lanes and hosts: every registered lane of the project has a row, and a lane with a dirty
  tree or unpushed commits but no claim shows `working, unclaimed`. See SPEC 9.6.
- Lanes and hosts: a lane that lands another lane's task is credited with `landed for
  others 14d <n>`, gets a row even when it never claims, and its latest such landing counts
  for `idle since`. Read from the `landed` run record. See SPEC 9.6.
- Plan documents: one Markdown file holds a plan and its work breakdown in a ```lanekit
  block. `lk plan check`, `lk plan apply [--dry-run]`, `lk plan show [--format md]` and
  `lk plan export`. Apply allocates ids, writes them back into the document, never changes
  workflow state and never deletes an item that left the document. See SPEC 11.
- Gaps as a kit format: `lk gap new|list|show|close|verify|check`. Gap ids come from
  `counters.json`, so lanes cannot collide. Config keys `gaps.severities`, `gaps.blocking`,
  `gaps.limits`, `gaps.staleDays` and `gaps.tags`. See SPEC 12.
- Gaps in the views: a Gaps section in the dashboard (counts by severity, blocking gaps,
  not re-verified, a 14-day trend from git history), a Gaps section in `lk report` (the
  client version has no ids or paths), blocking gaps per project in `lk portfolio`, `lk
  check` warnings for `closes`, and reminders after `lk done --landed`, `lk land` and `lk
  accept`. JSON keys `gaps`, `waitingOnOthers`, `blockingGaps` and `openGaps` are new.
- Dashboard: a "Waiting on others" block for questions and needs-input tasks that wait on
  someone other than the machine user.
- Agent adapter interface (`src/agents/`, `docs/agents.md`): the runner drives its coding
  agent through an adapter. `claude-code` is the only adapter. Machine file keys
  `runner.agent` and `runner.bin`.
- The runner journal records the `agent`. A journal written by one agent is refused by
  another; journals without the field are read as `claude-code`.

- Structured stamps: task keys `role`, `tier` and `effort`, project block `agent`
  (`tiers`, `efforts`, `models`, `rules`). The runner picks the model from the tier through
  `agent.models`; a task whose tier has no model is not started, and the reason is logged and
  shown on the dashboard. `lk claim` and `lk start` take `--tier <t>` and refuse a stronger
  task. `lk check` suggests fields for the legacy stamp `[<role> @ <effort>]`; plan documents
  accept the three fields. `lk new` takes `--role`, `--tier`, `--effort`. Derived weights use
  `role/tier` when present. New stamp `review_at`. See SPEC 1.3, 2.2, 8.1.

- Structured result: `lk done <id> --result-file <path>` (and the runner, through a result
  file named in its prompt) stores `built`, `checks`, `proven`, `gaps`, `questions`,
  `attack` and `unverified` under `## Result`. Questions become open items in the same
  commit, a failing check sets `result_red` and `lk done --landed`, `lk land` and `lk accept`
  refuse it without `--force`. Used by `lk show --json`, the dashboard Now rows and the team
  report. See SPEC 13.1.

- `lk brief <id> [--budget <chars>] [--format md|json]`: one document for one task, or for
  reviewing it, within a character budget. `lk agent-guide`: the short guide for an agent
  working in a lane, from `docs/agent-guide.md`. Project key `agent.rules`. See SPEC 13.2.

- Lanes and hosts in the dashboard and the team report: per actor and per machine the current
  item or idle time, landings in 7 and 14 days, median claim-to-review and claim-to-landed
  times and the share of landed weight, with `no history yet` below three landed tasks. New
  stamp `review_at`. See SPEC 9.6.

- `lk results [--since <date|duration>] [--all]`: the exceptions-only digest of what reached
  review or landed since you last looked; the dashboard Now rows share its classification.
  See SPEC 13.4.

- `lk exclusive [--name <lock>] [--wait <seconds>] -- <command...>`: runs a command under a
  machine-wide lock, so heavy commands of two lanes take turns; a dead holder is taken over.
  Machine file key `runner.heavy` makes matching gate and precheck commands take the lock
  automatically. See SPEC 13.5.

- `lk precheck` and the project key `precheck`: run the cheap checks in the lane, stop at the
  first failure and print only its last 40 lines, record the pass on the claimed task.
  `lk done` warns without a passing precheck for HEAD; the runner prechecks before it
  publishes and gives a failure back to the agent for at most 2 rounds. See SPEC 13.6.

- Cost of a run: the runner records `agent_runs`, `agent_turns`, `agent_cost`,
  `agent_cost_unit` and `agent_tier` on a task, summed across runs, from what the adapter
  reports (adapter member `costUnit`, `classify` field `costReported`). `lk show --json` has
  `usage`, and the team report has a Cost of delivered work table per tier and per role. A
  missing cost is never shown as 0. See SPEC 13.7 and docs/agents.md.

- Optional gap register rules in `gaps`, all off by default: `surfaceMustExist`,
  `surfaceNotIgnored` (through `git check-ignore`), `idMinDigits`, `closedRequires` and
  `strictFiles` with `allow`. `lk gap new` pads ids to `idMinDigits` and refuses a surface
  the rules reject; `lk gap close` needs `--note` when `What proved it` is required. See
  SPEC 12.1 and 12.3.

- Lane activity in the store: `activity/<machine>/<lane>.json` holds what a lane is doing
  (`building <id>`, `precheck <id>`, `gate <id>`, `landing <id>`, `review of <id>`, `idle`,
  `paused: <reason>`), since when, and a heartbeat. Written by `lk start`, `lk claim`, `lk
  precheck`, `lk land`, `lk accept`, `lk done` and the runner, batched into commits they make
  anyway; deleted by `lk lane remove`. Machine file key `runner.heartbeatSec` (default 300,
  at least 60). The dashboard's and team report's Lanes and hosts show it, and `no heartbeat
  since <time>` past three intervals. JSON: each `lanesAndHosts` actor adds `activity`. See
  SPEC 8.10.
- `lk status-page [--out <path in store>]`: the dashboard, the results that need attention
  and the user's inbox digest as a Markdown page in the store (default `STATUS.md`), for
  reading on a phone through the git host. One commit per change, none when only the
  Generated line moved. The runner writes it at the end of every tick. See SPEC 9.7.
- Runner limits for unattended days, each off by default: `run.maxTasksPerDay` (tasks
  started per lane per local calendar day), `run.stopAfterFailures` (pause the machine
  after that many tasks in a row ended in needs-input, until `lk resume`) and
  `run.unansweredPolicy` (`next`, the default, or `wait`). A tick that ends a task in
  needs-input reports `finished <id> (needs input)`. See SPEC 8.11.
- Fallback work: `run.whenIdle.gaps` (`max`, `severity`, `paths`, `tier`). When no task is
  eligible, the runner makes and claims one ordinary task `Close up to <n> gaps` whose text
  states the selection rule and lists the gaps it picked; at most one open per lane, counted
  in `maxTasksPerDay`. Off by default. See SPEC 8.12.
- Lane placement: project key `lane.pathTemplate` with `{parent}`, `{dir}`, `{project}` and
  `{lane}`; the default keeps `<project dir>-lane-<name>`. `lk lane create` refuses a path
  inside or around another lane's directory, and takes the project directory from the
  machine file's `projects` entry when there is one. See SPEC 6.1.

### Fixed

- An agent that ran `lk block` itself made the tick fail (`<id> is needs-input, not
  claimed`) or spent an attempt; the runner now sees the needs-input item after the agent
  exits, parks the work and moves on. See SPEC 8.4.
- `lk plan apply` no longer loses the allocated ids when writing the document fails: the
  document is prepared before the push and renamed after it, new items record a `handle`, and
  applying again links items by that handle instead of creating duplicates.
- `lk plan apply` no longer removes a dependency that is not part of the plan document (for
  example a question added with `lk ask --blocks`). It keeps and lists it; `--drop-dependency
  <id>` removes one on purpose.
- `lk status` no longer lists resolved items under "(no plan)".
- A file in the gaps directory is a gap only when its name matches `<prefix>-<number>.md`.
- `gaps` in `lanekit.json` rejects unknown keys, like the other blocks.

### Deprecated

- Project file key `run.models`. Use `agent.models`, keyed by tier. It still works for tasks without a `tier`.
- Machine file key `runner.claude`. Use `runner.bin`. It still works; giving both with
  different values is an error.

- Questions a person can answer in one word: `lk ask` and `lk block` take `--option
  <key>=<text>` (repeatable) and `--default <key>`, stored as `options` and `recommended`;
  `lk answer <id> <key>` selects an option and records `answer_option`. `lk inbox` shows the
  options inline, `lk show` in full, and `lk inbox --format md [--ids]` prints a digest to
  paste into a message. Plan documents accept `options` and `recommended` on a question.
  See SPEC 2.6 and 5.1.

- Waves: `lk plan check` and `lk plan show` end with the waves the tasks can run in, tasks
  with overlapping paths as a chain inside a wave and the questions that gate a wave named.
  JSON key `waves`. See SPEC 11.6.

### Changed

- `lk results`: a task without a structured result needs attention only while it is in
  `review`. A landed one is counted in the `finished cleanly` line, marked `(no result
  recorded)`; JSON adds `cleanWithoutResult` and a `noResult` flag per row. The dashboard Now
  rows share the classification. See SPEC 13.4.
- Documentation rewritten for first-time readers: README, a topic-organised SPEC,
  CONTRIBUTING.
- Package metadata (`repository`, `keywords`, `author`, `files`).
- Neutral machine and actor names in the test fixtures.

## [0.3.0] - 2026-11-18

### Added

- Progress model: weighted progress per plan, phase and project; blocked and waiting
  groups; weights derived from the history of landed tasks of the same size class; an
  explicit `estimate` always wins.
- Velocity forecast from the last 14 days of landings, shown as a date range.
- Item keys `estimate`, `summary`, `internal`, plan `priority`, and the stamps `landed_at`
  and `answered_at`.
- Dashboard: bare `lk` shows who holds what, plan progress with bars and forecast, what
  needs you and what is next. `lk status` shows bars and percentages.
- `lk report`: team and client progress reports as Markdown or one self-contained HTML
  file.
- Stacked claims: `lk claim --stacked` and `lk start --stacked` take a task whose open
  dependencies are all in review. `lk check` warns about stale claims and reviews, about
  `waits_on` left on resolved tasks and about broken stacks.
- `lk portfolio`: every project registered on a machine, by priority, with progress, waiting
  items and the next task. Project `priority` and `group` in `machine.json`.
- `lk init`: writes `lanekit.json`, initialises a local or remote store and registers the
  project.
- The runner yields to a project with a smaller priority number when the machine is at its
  lane limit.
- The dashboard shows the plan title under its bar.
- MIT licence and a test workflow.

## [0.2.0] - 2026-11-17

### Added

- Lanes: `lk lane add`, `create`, `list` and `remove`; the current lane and its actor,
  `<machine>:<lane>`.
- Services: `lk up` and `lk down`, with one active project per machine.
- `lk start`: claim a task, run `lk up` and cut `lane/<name>` from the land branch. The claim
  comes last.
- `lk land`: rebase, run the gate, push without force, mark the task landed; machine-wide
  lock; up to 3 rounds when the target moves.
- `landBranch` next to `integrationBranch`: all landing goes through `landBranch`; a human
  merges it into `integrationBranch`.
- Command help generated from each command's `meta`.
- The unattended runner: `lk run`, `lk pause`, `lk resume`, `lk accept` and `lk reject`.
  A journal, wip refs and a pause file let work survive a power cut, a usage limit, a
  re-planned task and a machine short of memory or disk. The runner publishes to
  `review/<id>` and never pushes to the land branch.
- Machine file keys `machine`, `user`, `maxActiveLanes`, `lanes` and `runner`; project file
  keys `lane`, `gate`, `services`, `landBranch` and `run`.

### Fixed

- `lk set` accepts list values as `a,b` or `[a, b]`.

## [0.1.0] - 2026-11-17

### Added

- The planning store: items, questions and plans as Markdown files with a restricted
  frontmatter, in their own git repository.
- Sync before every command and one pushed commit per write, with reset and retry when a
  push is rejected; ids that stay unique across machines.
- Commands `store init`, `sync`, `status`, `next`, `inbox`, `graph`, `show`, `new` (also
  `--batch`), `id`, `claim`, `release`, `done`, `block`, `ask`, `answer`, `set` and `check`.
- Eligibility: state, dependencies, `waits_on`, lane kind and path overlap.

### Fixed

- A failed push leaves no local-only write behind.
- Batch entries may set a state; gap ids come from file names.
