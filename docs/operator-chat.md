# Operator chat (Crew UI sidebar)

Scope: **Claude only** (`crew ui --claude`). Codex and the normal/non-Claude modes have no operator.

The operator is a **project agent**. It starts in the project root, not in a ticket checkout, and there is **one resumable thread per project** (`<state>/operator-chat/project-chat.json`, stamped with the workspace realpath; a record found under another workspace is ignored, and an unknown session id is a 404). It works on the project overview, with a ticket selected, and with a selected ticket that has no worktree.

Available for the Etendo project and for every project opened through the global picker in `--claude` mode. Auth is the CLI's own subscription login (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` are stripped). `CREW_CLAUDE_BIN` overrides the binary (tests). The CLI gets a strict per-process MCP config, `--tools ""`, and only the Crew MCP.

## MCP tools

| Tool | Projects | Effect |
|---|---|---|
| `crew_status` | all | no args: project status (Etendo: ready tickets, page state). `ticket` (Etendo only): that ticket's task, resumable sessions, `bin/crew status` |
| `ui_snapshot` | all | selected ticket (empty on overview), conversation, live toggle, known tickets, Claude threads of the selected ticket |
| `ui_select_ticket` | all | ask the page to open a known ticket, or `none` for the overview |
| `ui_select_session` | all | open a Claude thread of the ticket the page shows, or `none` |
| `ui_set_live` | all | toggle live follow |
| `crew_start_session` / `crew_continue_session` | Etendo only | need an **explicit** `ticket` (ETP-n); its worktree is revalidated at call time in this workspace. No worktree: refused, never guessed. Resume only for known dev sessions or threads the page shows for that same ticket |

Development launches go through `bin/crew <ticket> run -- ...`; the developer child gets a read-only MCP bound to its ticket.

## Browser bridge

State and actions are per project files (`ui.json`, `ui-actions.json`) stamped with the workspace id; the page refuses actions for another id. The page POSTs state to `operator-ui/state`, the MCP queues at most 8 actions (60 s TTL), the page pulls them from `operator-ui/actions`, revalidates each and applies it with its own select/live functions. All routes: loopback, same-origin, `x-crew-request: operator`, `text/plain`, bounded bodies. The `ticket` query is optional context.

## Limits

- `ui_*` tools need the page open and fresh (< 20 s).
- To open a thread of another ticket: `ui_select_ticket`, wait for `ui_snapshot`, then `ui_select_session`.
- Earlier per-ticket chat sessions still resume from their worktree; new chats use the project thread.
- Chat bubbles are restored from `sessionStorage` after a reload (last 40); the server thread itself persists.
