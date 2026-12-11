# Commands

This page is written by `npm run docs:commands` from the usage and the summary that each
command carries, the same text that `lk help` and `lk <command> --help` print. Do not edit
it by hand.

Every command accepts `--json` for machine-readable output and `--project <dir>` to start
the search for the project in another folder (`lk init` and `lk run` read `--project` as a
project name). Read commands also accept `--offline`, which skips the sync. Exit codes: 0
ok, 1 usage or validation error, 2 operation refused, for example a lost claim race.
`lk --version` prints the version of the lk you run.

## Seeing the state

| Command | What it does |
| --- | --- |
| `lk` | Dashboard: who is working on what, plan progress, what needs you, what is next |
| `lk status [--brief [--lane]]` | The dashboard of bare lk, and each bundle that runs in a lane of this machine, under Now and in the lane's row; --brief is a few lines for an agent, and with --lane nothing outside a lane |
| `lk ui [--tab overview\|plans\|inbox\|lanes\|hosts] [--who <name>]` | The console: the dashboard, the plans, your inbox, the lanes and, with a portfolio, the hosts in tabs, with the detail of each row; without a terminal, print one tab (the inbox unless --tab names another) |
| `lk plans [--plan <key>]` | Per plan and phase: counts by state and every open item |
| `lk results [--since <date\|duration>] [--all]` | Tasks that reached review or landed since you last looked, those needing attention in full |
| `lk inbox [--who <name>] [--format md] [--ids]` | Open questions and needs-input tasks, most-blocking first; --format md is a digest to send to a person |
| `lk graph [--plan <key>]` | Mermaid flowchart of items and dependencies |
| `lk report [--audience team\|client] [--format md\|html] [--out <file>] [--since <YYYY-MM-DD>] [--plan <key>]` | Progress report for colleagues or a client, as Markdown or one HTML file |
| `lk status-page [--out <path in store>]` | Write the dashboard, results and inbox digest as a Markdown page into the store |
| `lk portfolio [--group <g>]` | Every registered project on this machine by priority: progress, what waits on you, what is next, and its hosts with what each is doing |

## Doing a task

| Command | What it does |
| --- | --- |
| `lk next [--lane dev\|server] [-n N]`<br>`lk next --take --max-tier <t> [--as <actor>] [--lane dev\|server] [--skip <ids>] [--allow-held]` | The first N eligible tasks, then the first five held ones with what holds them; or claim the first eligible one with --take |
| `lk start [<id>] [--stacked] [--tier <t>]` | Claim a task and reset the lane branch; at the workspace root, in the first free lane |
| `lk brief <id> [--budget <chars>] [--format md\|json]` | One document with everything needed to do one task, or to review it |
| `lk claim <id> [--as <actor>] [--stacked] [--tier <t>]` | Claim an eligible task |
| `lk note <id> <text>` | Append a dated line under ## Log of an item |
| `lk precheck [<id>]` | Inside a lane, or with the id of its claimed task anywhere: run the project's precheck commands and record the pass on the claimed task |
| `lk done <id> [--landed] [--commits <range>] [--result <text>] [--result-file <path>] [--note <text>] [--nothing-to-merge] [--force]` | Move a task to review, or to landed with --landed |
| `lk land [<id>] [--no-item] [--to <branch>] [--force]` | Inside a lane, or with the id of its claimed task anywhere: rebase, gate, push, mark the task landed |
| `lk release <id>` | Give a claimed task back |
| `lk park <id> --note <text> [--patch <file>]` | Give a claimed task back with a note that says where its work is |
| `lk exclusive [--name <lock>] [--wait <seconds>] -- <command...>` | Run a command while holding a machine-wide lock; wait for the other lane's turn |

## Questions

| Command | What it does |
| --- | --- |
| `lk ask --title <text> --who <name> [--blocks a,b] [--body <text>] [--option <key>=<text>]... [--default <key>]` | Create a question and make the listed items depend on it |
| `lk block <id> --question <text> [--who <name>] [--option <key>=<text>]... [--default <key>]` | Move a claimed task to needs-input |
| `lk answer <id> <key or text> [--note <text>]` | Answer a question or a needs-input task; an option key selects that option |

## Plans

| Command | What it does |
| --- | --- |
| `lk plan check <file>` | Validate a plan document against the store without writing, then print the waves its tasks can run in |
| `lk plan apply <file> [--dry-run] [--drop-dependency <id>]...` | Create or update the plan and its items from a plan document in one commit |
| `lk plan show <key> [--format md]` | A plan with live state: per phase a bar, percent, forecast and each item, then the waves of what is left |
| `lk plan export <key> [--out <file>]` | Write a plan document from a plan in the store |
| `lk plan pause\|resume\|drop\|reopen\|done\|rework <key> [--note <text>]`<br>`lk plan new --draft <title> [--body <text> \| --edit]` | Move a plan between draft, proposed, active, paused, done and dropped, or start a draft plan |
| `lk plan after <key> [add\|rm <ref>]` | The owner's sequencing: the plan's tasks wait until each <plan>, <plan>:<phase> or <id> it is after is over; without add or rm, list the entries |

## Items

| Command | What it does |
| --- | --- |
| `lk new <task\|question\|plan> --title <text> [--id <slug>] [--plan <key>] [--phase <p>] [--phases a,b] [--depends a,b] [--waits-on <who>] [--lane dev\|server\|any] [--stamp <s>] [--role <word>] [--tier <t>] [--effort <e>] [--paths a,b] [--needs a,b] [--closes a,b] [--exit <s>] [--priority <n>] [--estimate <points>] [--summary <text>] [--internal] [--body <text>]`<br>`lk new --batch <file.json>` | Create an item, or many with --batch |
| `lk show <id>` | Print an item file |
| `lk set <id> <key>=<value>...` | Edit frontmatter keys; an empty value removes the key |
| `lk id <PREFIX> [-n N]` | Allocate N ids for a prefix |
| `lk check` | Validate the whole store; warn about stale claims and reviews |

## Review work

| Command | What it does |
| --- | --- |
| `lk accept <id> [--force]` | Inside a dev lane, or anywhere in the first free one: land the work the runner published for review |
| `lk reject <id> --note <text>` | Send a task in review back to open with a note |
| `lk bundle [--plan <key>] [--dry-run] [--stop]` | Inside a free dev lane: merge every ready task in review into the work branch as one gated bundle commit; --stop ends the bundle that runs in the lane |
| `lk reconcile [--into <branch>]... [--apply] [--accept <ids>]` | Land the tasks in review whose work git shows as merged; a dry run without --apply |

## The worker

| Command | What it does |
| --- | --- |
| `lk run [--once] [--until-empty] [--lane <name>] [--project <name>]... [--plan <id>]... [--tasks <n>] [--for <duration>] [--until <time>]` | The worker of this machine: for every project registered here it fills the free lanes by priority and takes each task through implement, review, gate and publish for review; --lane or a lane's folder narrows it to one lane, --project and --plan to some projects or plans, --tasks, --for and --until bound the run |
| `lk worker install\|uninstall\|start\|stop\|status\|logs [--now] [--dry-run] [--lines <n>] [--no-follow]` | Run the worker as a service of this account, a systemd user service or a launchd agent: install, uninstall, start, status, logs; stop lets the running tasks finish, stop --now parks them with their work |
| `lk pause [--machine <name>] [--until <ISO time>] [--reason <text>]` | Pause the worker of a machine (default: this one) until resumed or the given time: for all its projects through the portfolio, without one in this project |
| `lk resume [--machine <name>]` | Resume the worker of a machine (default: this one) |

## Hosts

| Command | What it does |
| --- | --- |
| `lk host list [--project <p>]`<br>`lk host pause\|resume <host> [--project <p>] [--until <ISO time>] [--reason <text>]`<br>`lk host assign\|unassign <host> --project <p> [--lanes <n>] [--kind dev\|server]`<br>`lk host lanes <host> <n> --project <p>` | The hosts of the portfolio: list them with their state and projects, pause or resume a host or one project on it, assign a project to a host or take it off, set the lanes a host works a project with; each change is one portfolio commit |
| `lk project priority <project> <n\|none> [--host <host>]` | Set a project's priority in the portfolio, or with --host that host's own priority for it (none removes it); lower is more important |

## Setup and lanes

| Command | What it does |
| --- | --- |
| `lk demo [<dir>] [--remove]` | Make a throwaway workspace with a local store, a sample plan of a dozen tasks in every state and two lanes of a sample repository; --remove deletes it |
| `lk init [--yes] [--machine] [--repo <remote>] [--workspace <dir>] [--project <name>] [--prefix <PFX>] [--store branch\|<remote or path>] [--base <branch>] [--priority <n>] [--group <label>]` | Set a project up: detect its settings and ask for each, make the workspace, the store and its settings, register this machine and create the first lane; --machine joins a store that exists |
| `lk lane create <name> [--kind dev\|server] [--path <dir>]` | Clone the project, run lane setup, register the lane |
| `lk lane add <name> [--path <dir>] [--kind dev\|server] [--own [--worker]]` | Register an existing checkout as a lane; --own for the project's own checkout, --worker to let lk run work in it |
| `lk lane list` | List the lanes of this project |
| `lk lane free` | Print the first free lane: no claim, a clean tree, no unpushed commits |
| `lk lane remove <name>` | Unregister a lane (the directory stays; a folder under lanes/ is marked ignored) |
| `lk machine sync [--portfolio <remote>] [--branch <branch>] [--root <dir>] [--name <machine>]` | Set this machine up from the portfolio: a workspace and lanes for each project it assigns here, recorded as the host's workspaces |
| `lk up [<id>]` | Run services.up and record the active project; with an id, in the lane that holds that task's claim |
| `lk down [<id>]` | Run services.down and clear the active project; with an id, in the lane that holds that task's claim |

## Settings and the store

| Command | What it does |
| --- | --- |
| `lk config get [--machine <name>] [<key>]` | Print the project settings, or with --machine that machine's profile, or one key of them, and where they are read from |
| `lk config set [--machine <name>] <key> <value> \| lk config set [--machine <name>] <key> --unset` | Change one project setting in the store by dotted key, or with --machine one key of that machine's profile; the value is JSON, or a plain string |
| `lk config migrate [--workspace <dir>]` | Move the settings of lanekit.json into the store; write the workspace lanekit.json that finds the store |
| `lk workspace sync [--force]` | Convert the old .lanekit/workspace.json to lanekit.json and move the machine file's lanes into it; write the workspace AGENTS.md from the store's guide, and a CLAUDE.md with the same text |
| `lk sync` | Sync the store checkout with its remote; rewrite the workspace guide when it changed |
| `lk store init` | Create the store layout in an empty remote |
| `lk agent-guide [--format md] [--hook]` | Print the guide for an agent working in a lane; --hook prints the session hook that shows an agent the status |

## Gaps

| Command | What it does |
| --- | --- |
| `lk gap new --sev <s> --surface a,b --title <text> [--safe <text>] [--closed-by <text>]` | Allocate a gap id in the store and write the gap file in the working tree |
| `lk gap list [<path>...] [--sev <s>] [--all]` | Open gaps whose surface overlaps the paths, most severe first |
| `lk gap show <id>` | Print a gap file, open or closed |
| `lk gap close <id> [--note <text>]` | Move an open gap to closed/, stamp closed, record what proved it |
| `lk gap verify <id>` | Set verified to today: you confirmed the gap against the code |
| `lk gap check` | Validate every gap file of the project register |

## More commands

| Command | What it does |
| --- | --- |
| `lk migrations list [--all]` | The migration chains of this checkout: per chain its ledgers and the units that are kept, new (on no protected ref) or colliding (a new file under a protected key); --all every unit |
