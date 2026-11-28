# lanekit documentation

Each page answers one question. Start with the first two; read the rest when you need them.

| Page | The question it answers |
| --- | --- |
| [Getting started](getting-started.md) | How do I install it, try it, and set up my own project with a first plan and a first task? |
| [Working through an agent](with-an-agent.md) | How do I let a coding agent do the typing: set up, plan, work the next task, tell me what is blocked? |
| [Concepts](concepts.md) | What are a store, a lane, a task, a question, a plan, a claim and a gate? |
| [The daily loop](daily-loop.md) | What do I run each day, which branches does the work move through, and how do bundles land review work? |
| [The worker](worker.md) | How does a machine work tasks by itself, and how do I say what each machine may take? |
| [The console](console.md) | How do I steer plans and answer questions from a terminal, without an agent? |
| [Configuration](configuration.md) | Which settings exist, where do they live, and what is each default? |
| [Commands](commands.md) | What does each command take and do? Generated from the commands themselves. |
| [Gaps](gaps.md) | Optional: how do I keep a register of known shortcomings next to the code? |
| [Agent adapters](agents.md) | How does the worker talk to a coding agent, and what would another agent need? |
| [The agent guide](agent-guide.md) | The text `lk agent-guide` prints for an agent that works in a lane. |

[SPEC.md](../SPEC.md) is the normative reference: when a page here and the specification disagree, the specification is right and the page has a defect. [CHANGELOG.md](../CHANGELOG.md) says what changed between versions.

The sample outputs on these pages come from the workspace that `lk demo` makes. `npm run docs:samples` writes them and a test fails when they drift, so what you read is what the commands print.
