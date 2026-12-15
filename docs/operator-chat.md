# Operator chat (Crew UI sidebar)

Scope today: **Claude only**. Codex is not implemented; the sidebar and the `data-operator` attribute exist only for `crew ui --claude` in the Etendo adapter (`bin/crew ui --claude`).

## Local usage

1. `bin/crew ui --claude`, then open a ticket (`#ticket=ETP-n`). The right-hand chat appears.
2. Messages run the native `claude` CLI (`-p`, configured CLI auth; `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` are stripped). `CREW_CLAUDE_BIN` overrides the binary (tests).
3. The CLI gets a strict per-process MCP config (`--strict-mcp-config`) with only the Crew MCP and `--tools ""` (no shell/file tools), run from the ticket worktree (`schema-forge` when it exists, else the worktree).

## MCP tools

| Tool | Effect |
|---|---|
| `crew_status` | ticket state, running task, resumable sessions, `bin/crew <ticket> status` output |
| `crew_start_session` / `crew_continue_session` | launch/continue a development session. Needs `agent` (a `.crew/agents/*.md` role), `model` (`opus|sonnet|haiku|fable|claude-…`) and `prompt` |
| `ui_snapshot` | selection, live toggle and resumable Claude threads the page reports (fresh < 20 s; the operator's own session is excluded) |
| `ui_select_session` | ask the page to open a thread of this ticket, or `none` to close |
| `ui_set_live` | ask the page to toggle live follow |

Development launches always go through `bin/crew <ticket> run -- claude-<id8> <claude> …` (logs in `.crew/sessions/<ticket>.log`), with `CREW_AGENT`/`CREW_MODEL` set, the executable fixed by the server, and the prompt on stdin. Only one development task and one chat per ticket can run (pid locks). Resume is allowed only for sessions in the registry or visible in the page feed. The developer child receives the same MCP in **read-only mode** (`crew_status` only), so it cannot recurse.

## Browser bridge

The MCP is a separate process, so it talks to the page through files under `<state>/operator-chat/`: the page POSTs its state to `/operator-ui/state`; the MCP queues at most 8 actions (60 s TTL); the page pulls them from `/operator-ui/actions`, re-validates each one and applies it with its existing select/follow functions (no DOM or script access), reporting acks. All routes: loopback, same-origin, `x-crew-request: operator`, `text/plain`, bounded bodies.

## Limits

- Needs the page open and fresh for `ui_*` tools.
- Development sessions run detached with `--permission-mode acceptEdits`; shell permissions depend on project settings.
- Resumable sessions come from the Claude feed, so a session must already appear there.
- Codex not supported.
