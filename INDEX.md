# Map: Crew Framework

Crew is a portable Node.js framework for agent teams: a CLI, a reusable protocol and a dashboard that runs task flows. Project state stays private in each project's `.crew/`. Read this map before working. [AGENTS](AGENTS.md) says when to update it and [README](README.md) covers the CLI.

## Pieces

Status is `live`, `experiment` (not part of the product) or `missing` (planned, the path does not exist yet).

| Piece | What it does | Entry | Status |
| --- | --- | --- | --- |
| `crew.mjs` | CLI; dispatches to `tools/` and `crew-ui/` | `crew.mjs` | live |
| `core/` | Reusable protocol, role contracts and history report | `core/INDEX.md` | live |
| `crew-ui/` | Dashboard, scheduler, Dagu flows, project operator, MCP and audit | `crew-ui/server.mjs` | live |
| `tools/` | Modules behind the CLI, evolution queue and standalone maintenance scripts | `tools/INDEX.md` | live |
| `skills/` | Procedures shared by projects | `skills/INDEX.md` | live |
| `templates/` | Prompts and flow templates that projects adapt | `templates/INDEX.md` | live |
| `docs/` | Operator guides, designs and measurements | `docs/INDEX.md` | live |
| `docs/mockups/` | Interface prototypes with simulated data | `docs/mockups/INDEX.md` | experiment |
| `tests/` | CLI, tools and package tests; dashboard tests live in `crew-ui/` | `tests/INDEX.md` | live |
| `.crew/` | This repository's own Crew project configuration | `.crew/INDEX.md` | live |
| `.github/` | CI: runs `npm test` with Dagu | `.github/workflows/ci.yml` | live |
| `debug.mjs` | Read-only Codex turn with private tracing | `debug.mjs` | live |
| `watch` | Shows public agent messages or a private session trace | `watch` | live |

## Flow

1. `crew ui` starts `crew-ui/server.mjs`. A saved flow, a requirement or the operator creates a run.
2. `crew-ui/scheduler.mjs` claims authorized work. Dagu holds the graph and releases each stage.
3. `crew-ui/launch.mjs` starts the agent. Crew checks its evidence and approvals before the next stage.
4. Results stay in the project's private state, where the dashboard, `crew insights` and `crew audit` read them.

## Rules

- Reusable behavior goes in `core/`, `skills/`, `tools/` or `templates/`. Project data goes in `.crew/` and is never packaged.
- Dagu orders the stages. Crew decides permissions, evidence and approvals.
- `package.json` lists what ships. A new guide or runtime file outside its patterns must be added there.

## Open

- The interface direction in `docs/mockups/` is undecided.
- `docs/wip.md`, `docs/github-project.md` and `docs/task-status.md` are not linked from any other guide.

## Abandoned

| What | Replaced by | Leftovers |
| --- | --- | --- |
| Flow execution before Dagu | `crew-ui/dagu.mjs` | Code removed. Old records stay on disk and never run; `crew-ui/flows.mjs` lists them and lets a person discard a blocked one |
| Single project conversation and per-ticket chats with the operator | Independent threads in `crew-ui/operator-jobs.mjs` | Code removed. `crew-ui/operator.mjs` still reads the old session ids, only to refuse them as agent sessions |
| Deep Chat component | The dashboard's own operator panel in `crew-ui/index.html` | None |
