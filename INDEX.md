# Map: Crew Framework

Crew is a portable Node.js framework for agent teams: a CLI, a reusable protocol and a dashboard that runs task flows. Project state stays private in each project's `.crew/`. Read this map before working. [AGENTS](AGENTS.md) says when to update it and [README](README.md) covers the CLI.

## Pieces

Status is `live`, `experiment` (not part of the product) or `missing` (planned, the path does not exist yet).

| Piece | What it does | Entry | Status |
| --- | --- | --- | --- |
| `crew.mjs` | CLI; dispatches to `tools/` and `crew-ui/` | `crew.mjs` | live |
| `core/` | Reusable protocol, role contracts and history report | `core/INDEX.md` | live |
| `crew-ui/` | Dashboard, Factory configuration and task queue, scheduler, Dagu flows, autopilot, project operator, MCP and audit | `crew-ui/server.mjs` | live |
| `factory/` | Crew Factory development core, stages, opt-in GitHub webhook and CLI | `factory/README.md` | live |
| `factory/evals/lab/` | Paired revisions, batch execution with deferred evaluation, memory experiments, inventory chains with HTTP and SQLite checks, and private Gitea repositories with verified merges | `factory/evals/lab/README.md` | experiment |
| `changes/` | Unreleased release notes, one file per change; `tools/changelog.mjs` assembles them | `changes/README.md` | live |
| `tools/` | Modules behind the CLI, portable project profile, evolution queue and standalone maintenance scripts | `tools/INDEX.md` | live |
| `skills/` | Procedures shared by projects | `skills/INDEX.md` | live |
| `templates/` | Prompts and flow templates that projects adapt | `templates/INDEX.md` | live |
| `docs/` | Operator guides, designs and measurements | `docs/INDEX.md` | live |
| `tests/` | Test selection, shared fixtures, CLI, tools and package tests. Dashboard tests live in `crew-ui/` | `tests/INDEX.md` | live |
| `.crew/` | This repository's own Crew project configuration, with its flow, roles and [build records](.crew/built/INDEX.md) | `.crew/INDEX.md` | live |
| `.github/` | CI runs the full Framework and Factory suites on pull requests and pushes to main | `.github/workflows/INDEX.md` | live |
| `debug.mjs` | Read-only Codex turn with private tracing | `debug.mjs` | live |
| `watch` | Shows public agent messages or a private session trace | `watch` | live |

## Flow

1. `crew ui` starts `crew-ui/server.mjs`. With `--claude`, the [global operator](docs/operator-chat.md#global-operator) answers from evidence and follows a delivery through its durable flow. Owners can [restrict Global to Factory delivery](docs/flows.md#restricted-factory-delivery) and require [integration inside each task's flow](docs/flows.md#integrating-each-task-inside-its-flow). A saved flow, a requirement or the operator creates a run.
2. `crew-ui/scheduler.mjs` claims authorized work. Dagu holds the graph and releases each stage.
3. `crew-ui/launch.mjs` starts the stage, including [Crew Factory runs](docs/flows.md#running-a-stage-with-crew-factory). Crew checks evidence and approvals before the next stage.
4. Results stay in the project's private state, where the dashboard, `crew insights` and `crew audit` read them.

The [Markdown memory experiment](factory/evals/lab/README.md#markdown-memory-experiment) checks project-scoped QMD recall, promotion and archival.

## Rules

- Reusable behavior goes in `core/`, `skills/`, `tools/` or `templates/`. Project data goes in `.crew/` and is never packaged.
- Dagu orders the stages. Crew decides permissions, evidence and approvals.
- `package.json` lists what ships. A new guide or runtime file outside its patterns must be added there.

The dashboard uses `crew-ui/dashboard-source.mjs` to assemble scripts and styles. Factory’s `counter` and `view` CLI templates can scaffold Mi Crew UI changes. See the [development notes](crew-ui/INDEX.md#mi-crew).

## Abandoned

| What | Replaced by | Leftovers |
| --- | --- | --- |
| Deep Chat component | The dashboard's own operator panel in `crew-ui/index.html` | None |
| Static interface prototypes | The live dashboard in `crew-ui/` | None |
| Native Factory monitor | The terminal view in `crew-factory monitor` | `--defrag` remains a compatible option |
