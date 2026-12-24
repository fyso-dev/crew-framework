# MCP for outside agents

An agent that Crew did not launch, such as another tool's bot, can read this project's flow status and start a saved flow:

```sh
crew mcp --state-root <project>
```

It is a stdio MCP server. It takes the state root and nothing else. No argument or environment variable adds a tool or changes what it may do, and it needs no caller ancestry: anyone who can run the command as the Crew user can use it. As elsewhere in Crew, this limits mistakes and does not stop a hostile process of the same user, which can edit the project's files directly.

## Tools

These two are the whole list. Every other name is refused.

| Tool | Arguments | Answer |
|---|---|---|
| `crew_flows` | `task`, optional | Up to 50 saved flows with their stages and roles, and up to 30 runs, unfinished and newest first, with status, step, stage, role, reason, update time and `startedBy` for outside starts. `omittedFlows` and `omittedRuns` count the rest. |
| `crew_start_flow` | `flow`, `task`, `prompt`, optional `model` | The reserved run. |

Answers never include prompts, handoffs, evidence, instructions, logs, session ids, paths, credentials or approval contents. A run that waits for approval only shows the `approval` status. People decide approvals and retries in the Crew page or their terminal.

## Starting

The start is validated like the operator's [`crew_start_flow`](flows.md): the same template, role, task key, prompt size, model and project policy checks. There is no `board` argument, so a project whose policy requires a board item refuses it. In an Etendo workspace the ticket's worktree is checked too. A refusal that could name a path or file content is answered with a general message.

A flow with an interactive stage is a design, and two refusals apply to it. In a project with an `issues` block it starts from a requirement, so the agent is told to ask the project owner to use **Nueva tarea** on the Crew page. Where the project's [hosted](hosted.md#browser-decisions) server takes no decisions from the browser, no design starts, and the refusal names `CREW_UI_APPROVALS`. Neither refusal writes anything. This server has no tool to answer, approve or discard a design.

This server only reserves the run. It answers `starting` and never calls Dagu or reads its credentials. The project scheduler of a running `crew ui --claude` server records which Dagu the project uses, starts the run there and queues the first stage. Without that server the run stays `starting`. This is the same with [hosted mode](hosted.md) and with an [external Dagu](dagu.md#external-dagu) configured only in the UI process.

The run records `source: outside-agent`, and the first event of its timeline shows it.

## Limit

A project has at most 3 unfinished flows started this way. Further starts are refused and nothing is written. Every status except `completed` counts, including `blocked`: the place is freed when a person resumes the blocked run and it completes, or [discards it](flows.md#discarding-a-blocked-flow) on the Crew page. This server has no tool for either. Flows started by the operator or the page do not count.
