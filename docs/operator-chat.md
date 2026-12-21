# Operator chat (Crew UI sidebar)

Scope: **Claude only** (`crew ui --claude`). Codex and the normal/non-Claude modes have no operator.

The operator is a **project agent**. It starts in the project root, not in a ticket checkout, and there is **one resumable thread per project** (`<state>/operator-chat/project-chat.json`, stamped with the workspace realpath; a record found under another workspace is ignored, and an unknown session id is a 404). It works on the project overview, with a ticket selected, and with a selected ticket that has no worktree.

Available for the Etendo project and for every project opened through the global picker in `--claude` mode. Auth is the CLI's own subscription login (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` are stripped). `CREW_CLAUDE_BIN` overrides the binary (tests). The CLI gets a strict per-process MCP config with only the Crew MCP.

The operator acts as the **project supervisor**. See [Goal, system prompt and SOUL](../core/roles/README.md) for the decision protocol, what is attached on each turn and which safeguards are instructions rather than enforcement.

## YOLO mode

The project operator (the project thread and earlier per-ticket chats) always runs with `--dangerously-skip-permissions` and `--settings '{"sandbox":{"enabled":false}}'`, with Claude's native shell and file tools available. There is no toggle and no approval prompt. It starts in the project root, but **nothing confines it to that directory**: it can do whatever the user running `crew ui` can do, including reading that user's files and credentials. Staying inside the project is an instruction in its system prompt, not an enforced boundary. Managed (organization) settings, deny rules and hooks of the Claude installation are not overridden by Crew.

Ticket and session workers are unchanged: they keep `--permission-mode acceptEdits`. The loopback, `Host`, same-origin and `x-crew-request` checks are unchanged; they stop other web pages, not other local processes, which can now reach a shell through this route.

## MCP tools

| Tool | Projects | Effect |
|---|---|---|
| `crew_status` | all | no args: project status (Etendo: ready tickets, page state). `ticket` (Etendo only): that ticket's task, resumable sessions, `bin/crew status`; every session carries `lastState` and a one-line `lastError` (for registry-vouched sessions it includes the latest tool/permission error found in the recent transcript tail, even when the run completed; otherwise null) |
| `crew_start_project_session` / `crew_continue_project_session` | all | explicit session, configured role, model and prompt; continuation needs a known session ID. Inspect it with `crew_status` using `session`, not `ticket`. |
| `ui_snapshot` | all | selected ticket (empty on overview), conversation, live toggle, known tickets, Claude threads of the selected ticket, pending human actions |
| `human_action_propose` | all | prepare an item in the [human actions queue](human-actions.md) for the owner to review |
| `ui_select_ticket` | all | ask the page to open a known ticket, or `none` for the overview |
| `ui_select_session` | all | open a Claude thread of the ticket the page shows, or `none` |
| `ui_set_live` | all | toggle live follow |
| `crew_schedule_current` / `crew_schedule_new` | all | resume this thread, or start a new conversation, once at a later time: see [scheduled tasks](scheduled-tasks.md) |
| `crew_read_session` | Etendo only | read-only diagnosis of one session: `ticket` (ETP-n) and the full `session_id` UUID are required and never inferred from the page. Refused unless the registry, launch record, run binding or a native transcript recorded in that ticket's worktree folder tie the UUID to that ticket; foreign, ambiguous and operator-conversation ids are refused. Works when the worktree is gone and a missing transcript is an `isError` result with `error.code` `transcript_missing` and the bounded status/lifecycle (no empty message or tool lists). `tail` (default 20, max 50) final messages, `include_tools` (default false) bounded tool calls. Lifecycle: running / completed / failed / interrupted (signal exit codes 129/130/143, or no END/FAIL with no live process); causes are only what the logs record. Redacted, ~30k characters max |
| `crew_clear_stale_task` | Etendo only | releases the task locks of an explicit `ticket` whose process is proven gone (`crew_status` `locks[].state` `stale`: `pid_not_found`, `pid_reused`). Alive or unprovable (`unknown`) locks are denied and no process is ever signalled. `dry_run=true` changes nothing. Releases are audited in `operator-chat/task-lock-audit.jsonl` and acknowledge the record in `operator-chat/stale-tasks/`. The page shows an "Obsoleta" badge and a "Liberar" button (same-origin `POST /ticket-actions/clear-stale`). A new launch never waits for this: a proven stale lock is reclaimed by the launch itself. |
| `crew_start_session` / `crew_continue_session` | Etendo only | need an **explicit** `ticket` (ETP-n); its worktree is revalidated at call time in this workspace. No worktree: refused, never guessed. Resume only for known dev sessions or threads the page shows for that same ticket |
| `crew_create_worktree` / `crew_relocate_session` | Etendo only | preview creation with `dry_run=true` and relocation with `apply=false`. Confirm the explicit ticket and proposed side effects before applying. |

Ticket sessions use `bin/crew <ticket> run -- ...`. Both named project and ticket sessions receive bound `crew_status` without operator controls. If the server also lists scheduling tools, using them requires explicit authorization.

When reporting status, list pending human actions for the relevant task and point the owner to **Acciones**. Read `humanActions` from `crew_status` or `ui_snapshot`. Count proposals awaiting a decision separately from approved or running actions. Verify the recorded result and the requested evidence before reporting completion. Opening a terminal only starts a review. A successful launch tells you that Crew started or queued the requested work.

## Browser bridge

The operator cannot queue a click on a human action. The owner opens one decision from **Acciones** and confirms it in a terminal. This route is separate from the following page navigation controls.

State and actions are per project files (`ui.json`, `ui-actions.json`) stamped with the workspace id; the page refuses actions for another id. The page POSTs state to `operator-ui/state`, the MCP queues at most 8 actions (60 s TTL), the page pulls them from `operator-ui/actions`, revalidates each and applies it with its own select/live functions. All routes: loopback, same-origin, `x-crew-request: operator`, `text/plain`, bounded bodies. The `ticket` query is optional context.

## Limits

- A turn is stopped by killing the Claude process when it stops progressing. Commands it started may keep running. The limits, in milliseconds (1 s to 1 h), are read from the environment of `crew ui`:
  - `CREW_OPERATOR_IDLE_MS` (default 180000): silence with nothing pending. Progress means streamed model output, a tool call or result (subagents' too), or a background task starting or ending. Heartbeats, status rows and stray output do not count.
  - `CREW_OPERATOR_TOOL_MS` (default 660000): silence while a tool or background task is pending.
  - `CREW_OPERATOR_MAX_MS` (default 1800000): the whole turn.
- A CLI still running 10 s after its final result, with nothing pending, is stopped and the reply is delivered. A reply already produced is also delivered when a later limit is reached.
- The message is never sent to Claude twice. A turn longer than 60 s answers HTTP 200 early so the browser keeps waiting; a later failure arrives as `error` in the body.
- `ui_*` tools need the page open and fresh (< 20 s).
- To open a thread of another ticket: `ui_select_ticket`, wait for `ui_snapshot`, then `ui_select_session`.
- Earlier per-ticket chat sessions still resume from their worktree; new chats use the project thread.
- The visible transcript is stored server-side in the same private record (`project-chat.json`: last 100 messages / 400k chars, plus the authoritative current Claude session id). Reloads, new tabs and UI restarts read it with `GET operator-chat` (loopback, same-origin, `x-crew-request: operator`, no body/query; never starts Claude). The browser keeps nothing; tabs poll every 3 s and show a turn running in another tab.
- Every project turn resumes the stored session under the chat lock; a session id sent by the page never forks it. A failed resume returns an error and changes nothing (no reset, no new session). A first turn reserves its id before Claude runs, so a retry reuses it. If the CLI reports a different session id for a turn, that id becomes current.
- A record written before transcripts existed is filled once from the Claude transcript (`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<workspace path with non-alphanumerics as ->/<id>.jsonl`): each user message with the last assistant text that answered it. Earlier per-ticket conversations are not recovered. UI notices ("Ticket abierto por el operador…") are per tab and not stored.
- Any project can start and continue a named session (`crew_start_project_session`, `crew_continue_project_session`) from its root; see [launch adapters](launch-adapters.md).
