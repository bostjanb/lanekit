# Agents

The unattended runner (`lk run`) does not know how to talk to a coding agent. It talks to an
adapter: a plain object in `src/agents/`. The runner decides what to do (which task, which
phase, when to retry, when to pause). The adapter knows only how to start the agent, how to
resume it, and how to read what came back.

Only one adapter exists and has been exercised: `claude-code`, for the Claude Code CLI. The
interface was derived from what the runner needed from that one CLI. It has not been tested
against any other agent, so treat it as a description of one working integration, not as a
proven standard.

## Selecting an agent

Machine file, `runner` block:

| Key | Default | Meaning |
| --- | --- | --- |
| `agent` | `claude-code` | the adapter name. An unknown name is a usage error that lists the known names |
| `bin` | the adapter's `defaultBin` | the agent executable (tests point it at a fake) |
| `claude` | none | deprecated alias of `bin`. If both are given and differ, that is a config error |

The project file `run` block is unchanged. `models` (stamp to model name), `maxTurns` and the
prompt files are passed to the adapter as they are; the runner does not interpret model names.

## The contract

```js
{
  name,                       // string, the key in the registry
  defaultBin,                 // string, the executable name when runner.bin is not set
  costUnit,                   // string or absent, the unit of `cost` (for claude-code: "usd")
  envFile,                    // string or absent, the variable through which the agent sources a file before each shell command
  newSession(),               // -> string
  command({ bin, session, resume, prompt, model, maxTurns }), // -> { argv }
  classify({ code, stdout, stderr }),                         // -> result
}
```

- `newSession()` returns an opaque token. The runner writes it to the journal before the first
  start and passes it back as `session`. It makes a new one when a round starts and when
  `classify` reports a lost session.
- `command(...)` returns the process to spawn, as `{ argv }`. `resume` is false for the first
  start with a session and true for every later start with the same session. The runner puts
  the machine's `wrap` prefix in front of `argv` and runs it in the lane directory. The agent
  gets no standard input. All flags of the agent CLI live here and nowhere else.
- `envFile` (optional) names the environment variable through which the agent sources a
  shell file before each shell command it runs (for claude-code: `CLAUDE_ENV_FILE`). When it
  is set and the machine has heavy prefixes, the runner writes `<lane>.shim.sh`, which sources
  the agent's own file of that variable if one was set and puts the heavy shim first on `PATH`
  again, and points the variable at it (SPEC 13.5). Without it the shim is only first on the
  `PATH` the agent starts with, which a shell profile may reorder.
- `classify(...)` reads the finished process and returns:

| Field | Meaning |
| --- | --- |
| `ok` | the run succeeded |
| `limit` | the run failed because of a usage or rate limit; never true when `ok` |
| `turnLimit` | the agent stopped because it reached `maxTurns`; the runner resumes the session once when the tree holds changes (SPEC 8.4) |
| `lostSession` | the run failed because the agent no longer has the session; never true when `ok` |
| `retryAt` | ISO time at which the limit resets, when the output states one in the future; else `null` |
| `errorText` | the text of the failure; empty when `ok` |
| `summary` | short text of the result, for the run log |
| `turns`, `cost` | numbers for the run record; `0` when the output has none |
| `costReported` | whether the output stated a cost at all (false: `cost` is a placeholder 0, not a measurement) |

How the runner uses the result: a limit pauses the machine until `retryAt`, or `limitSleepSec`
when it is `null`, and never counts as an attempt. A lost session on a resume makes a new
session. Any other failure counts as an attempt. Whether the work is done is not the adapter's
business: the agent reports that in the outcome file, which the runner reads.

The agent has two ways to ask a person: write `{"status": "blocked", "question": "..."}` to
the outcome file, or run `lk block <id> --question ...` itself (with options, as
`lk agent-guide` describes). After every agent exit, before it looks at the exit code or the
outcome file, the runner reads the item: when it is `needs-input`, the run ends there, the
work is parked on its `wip` ref and the runner moves on to the next eligible task. Neither
way counts as a failed attempt.

## Cost of a run

The runner records what a task cost on the item, appended across runs: `agent_runs` (published
runs), `agent_turns` (sum of `turns`), `agent_cost` (sum of `cost`), `agent_cost_unit` (the
adapter's `costUnit`; `mixed` if two adapters with different units worked on the item) and
`agent_tier` (the tier of the task). **Cost is adapter-reported and may be absent.** When the
adapter's `classify` says `costReported: false` for every agent run of a published round, the
item gets no `agent_cost` and no unit, and the team report says `not reported by the agent`;
lanekit never assumes a currency and never turns a missing cost into 0. An adapter without
`costUnit` records no unit. The figures are what the agent CLI reports, not a bill: they do not
include work outside the runner (a person in a lane) and may differ from what is charged.

## Journals

The journal records the adapter name in `agent`. A journal without the field was written
before adapters existed and is read as `claude-code`. A journal written by one adapter is
never resumed by another: the runner refuses, names both agents and leaves the journal as it
is. Select the old agent again to finish that run, or delete the journal to discard it.

## Worked example: `claude-code`

`src/agents/claude-code.mjs`.

- `envFile` is `CLAUDE_ENV_FILE`, which Claude Code sources before each Bash command, after
  the shell profile.
- `newSession()` is a random UUID.
- `command(...)` builds `<bin> -p <prompt> --model <model> --max-turns <n> --output-format json
  --permission-mode auto`, then `--session-id <session>` on a start or `--resume <session>` on
  a resume.
- `classify(...)` parses standard output as JSON (the last entry when it is a list). The run
  failed when the exit code is not 0 or the result has `is_error: true`. The error text is the
  result text, the raw output when it did not parse, and standard error. It is a limit when the
  text matches `usage limit|rate limit|limit (will )?reset|overloaded|529|429`, and a lost
  session when it matches `no conversation found|session .*not found`. The reset time is the
  first future time in the text, as epoch seconds or an ISO timestamp. `turns` and `cost` come
  from `num_turns` and `total_cost_usd` (or `cost_usd`).

## Writing another adapter

1. Add `src/agents/<name>.mjs` exporting an object with the members above
   (`costUnit` and `envFile` are optional).
2. Register it in `src/agents/index.mjs`.
3. Test it in isolation like `test/agents.test.mjs`: the argument vector for a start and a
   resume, and `classify` for success, a plain failure, each limit phrasing, a stated reset
   time and a lost session. Make each guard fail once on purpose.

From tier to model: a task carries `tier` (and `role`, `effort`). The runner looks the tier up in
the project key `agent.models` and passes the model name to `command({ model })` unchanged;
the adapter never sees the tier. A tier with no model means the task is not started (the runner
logs `not starting <id>: no model for tier <tier>` and the dashboard shows it). Tasks without a
tier use the older `run.models` keyed by role or by the first word of the `stamp`, then the
`default` entry of `run.models` or `agent.models`. `run.reviewModel` stays the model of the review
step. Tier names, effort names and the mapping are project data; no adapter knows them.

Things the contract does not do, because nothing has needed them yet: standard input, an
agent that has no sessions, a model-name mapping, and agent-specific project settings. If your
agent needs one, that is a change to the contract, not to the runner's special cases. The
runner tests drive the fake agent `test/fake-claude.mjs` through the Claude Code adapter, so
a new adapter needs a fake of its own to be proven end to end.
