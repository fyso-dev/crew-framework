# Changelog

## Unreleased

- Operator chat reads the Claude CLI's `stream-json` output and stores, per response, the Crew MCP tools it reported (name and outcome) and its reported input/output/cache tokens. A collapsed "Detalles por respuesta" panel beside the chat shows them; earlier messages and missing usage are stated as missing. Tools of a running turn follow the existing 3 s thread poll (not real time). No quota, cost or totals are computed.
- Etendo launches validate the ticket worktree (real git checkout, no symlinks, no fallback) before `bin/crew run`; `crew run` refuses a real directory outside `CREW_REQUIRE_CWD_WITHIN` and records the real directory in `.crew/sessions/run-cwd.jsonl`.
- `crew_status` and the UI show each session's placement (inside, outside with its real path, or unknown for sessions without evidence).
- New `crew_create_worktree` MCP tool and UI button run the workspace `bin/worktree <ticket>` (idempotent, never overwrites a partial worktree).
- New `crew_relocate_session` MCP tool and UI action: scoped stop of the exact launched process, hashed recovery artifact, provable changes carried without overwriting, and a verified context handoff to a new session in the worktree.

- New read-only `crew_read_session` MCP tool (operator, Etendo only): explicit ticket plus full session UUID, authorized only by Crew's own records for that ticket (never by page state); returns agent, model, real directory, run count, final lifecycle (running/completed/failed/interrupted with exit code or cause), the latest recorded error and the last redacted messages, capped near 30k characters. `crew_status` sessions now carry `lastState` and a one-line `lastError`.

## 0.4.0

- Finish one verifiable outcome per evolution turn, record it in task history, and reuse that checkpoint on the next turn.
- Detect repeated blockers and give the supervisor evidence to change approach.
- Record elapsed time and available provider token counts in the private history.
- Allow projects to select the development model and name a separate visual QA model.

## 0.3.0

- Select a project state root explicitly across worktrees with `--state-root`.
- Set the code directory separately with `crew run --cwd` and forward child arguments unchanged.
- Keep sessions, reports, contribution drafts, and evolution evidence in the selected project.

## 0.2.1

- Display recorded USD for each task agent and label null values as USD unknown. Do not infer dollar costs from Codex token telemetry.

## 0.2.0

- Package the reusable protocol and commands separately from the team that maintains them.
- Pin a project's version in .crew/config.json and keep its purpose, specialists, skills, lessons and task history local.
- Add status, explicit upgrades and local contribution drafts. Keep the prior history and project settings during migration.

## 0.1.0

- First local Crew checkout with reporting, lesson recall, session logs and Git evidence.
