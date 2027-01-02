# Scheduled tasks

A Crew agent can schedule one run or a finite series of new conversations. Jobs are stored in the project and survive restarts.

| Tool | CLI | Effect |
|---|---|---|
| `crew_schedule_current {at, prompt?}` | `crew schedule current --at <time> [--prompt <text>]` | resumes the caller's own conversation |
| `crew_schedule_new {at, agent, prompt, model?, session?, recurrence?, onlyIfBoardChanged?}` | `crew schedule new --at <time> --agent <role> --prompt <text> [--model <model>] [--session <name>] [--repeat daily\|weekly --until YYYY-MM-DD] [--only-if-board-changed]` | starts a new Claude conversation with a configured role |
| | `crew schedule list`, `crew schedule cancel <id>` | inspect outcomes, cancel a pending job or future runs in a series |

- `at` is ISO 8601 with an explicit timezone (`Z` or `±hh:mm`), in the future. A series uses the fixed UTC offset in its first `at` for every occurrence.
- `current` without `prompt` asks the conversation to check the current state and continue its pending work.
- `recurrence` takes `{frequency: "daily" | "weekly", until: "YYYY-MM-DD"}`. The end date is inclusive in the same offset as `at`. A weekly series uses the weekday of `at`.
- A series occupies one queue slot and has a stable ID. Use that ID with `crew schedule cancel` to cancel its future runs. A conversation that already started keeps running.
- With `onlyIfBoardChanged` (CLI `--only-if-board-changed`), Crew refreshes the configured board before starting a conversation. A series compares the board revision against its own last successful dispatch. When no board integration is enabled or the revision is unchanged, Crew skips the occurrence. A board check failure leaves the prior revision in place.
- `new` needs a role from `.crew/agents/`. `model` defaults to the caller's Claude model when known. `session` defaults to `scheduled-<8 hex>`.
- Prompts are limited to 4000 bytes, and a project to 50 pending jobs.
- The project operator and ordinary launched sessions can use the scheduling tools. A project with monitoring enabled also offers `crew_board_snapshot` for read-only board queries. Flow stages keep their own restricted tool set.
- `tool-maker` turns, delegated reviewers and supervised (`evolve`) turns cannot schedule from the CLI.

For a daily review at 09:00 UTC−03:00 from December 22 through December 24, configure the [board monitor](board-operations.md) and save the [PM template](../templates/board-pm.md) as `.crew/agents/board-pm.md`. Choose future dates for the project.

```sh
crew schedule new --at 2030-12-22T09:00:00-03:00 --repeat daily --until 2030-12-24 \
  --agent board-pm --model sonnet --prompt "$(cat .crew/agents/board-pm.md)" --only-if-board-changed
```

The first check starts from the current inventory. Subsequent checks compare with the last revision that started a session. A manual refresh between two runs leaves this comparison intact. If another refresh replaces the triggering revision before the PM reads it, the PM reports the mismatch. A subsequent check still compares against the revision that triggered the earlier dispatch.

When a new board-gated session uses the configured `reviewAgent` (default `board-pm`), its Crew tools are limited to the cached snapshot, the advisory review and proposing a [human action](human-actions.md). The operator can inspect the accepted JSON in **Tablero**. A dispatched session can finish without submitting a report. Human actions cannot be scheduled for execution.

## Which conversations can be resumed

Identity is never taken from an argument or an environment variable. A legacy operator MCP uses the session id its server configured. For concurrent operator threads, Crew additionally checks process ancestry, start time and project queue membership. Dispatch rechecks membership and queues a child turn in the same thread. A missing thread fails dispatch. Successful dispatch returns an `operatorJobId` for tracking the turn separately through `GET /operator-chat`. Any other caller must be a descendant of the exact process (pid and start time) that Crew recorded when it launched the conversation.

| Caller | `current` | `new` |
|---|---|---|
| Named project session or Etendo ticket session launched by Crew (Claude) | yes, `claude --resume` through the same launch path | yes |
| Operator chat (Claude) | yes, a new turn in the same thread | yes |
| Codex workers (`crew run codex ...`) | **no**: Crew does not record their sandbox and approval settings, so a resume could change permissions | yes (CLI), starts a **Claude** conversation |
| Claude or other agents that Crew did not launch | no | yes (CLI) |
| Custom launch adapters | resume follows the adapter's `resume`; the server needs the same `CREW_LAUNCH_ADAPTERS` | yes |

A sandboxed caller can only use the CLI if it can write `.crew/` (and, for `current`, run `ps`).

## Who runs the jobs

`crew ui --claude` (single project or `--global`) and the Etendo `--claude` server run the scheduler on start and every 5 seconds. The regular global server covers every saved project, including those without an open tab. Other UI modes never dispatch. `CREW_SCHEDULER=0` turns it off.

A server scans for due work one pass at a time: a tick that arrives while a scan is in flight starts nothing. Dispatches that are still running do not hold up later scans. This guard is per server; atomic claims keep several servers from dispatching the same job.

In DEV, enable the scheduler separately for each project. Inspect **Flujos** for overdue work and steps without an active reservation before choosing **Iniciar programador**. Use `crew schedule cancel <id>` to withdraw a specific pending job when authorized. A server reload under the same DEV supervisor keeps the project's setting. Restarting the supervisor resets it to paused. Jobs remain on disk.

**Without such a server nothing runs.** Overdue one-shot jobs are still eligible when a server next starts. For a series within its date range, Crew uses the latest overdue occurrence and skips older ones. Once the inclusive end date has passed, no new conversation starts for the series.

## Outcomes

| status | meaning |
|---|---|
| `pending` | waiting for its time, or for a busy target (retried with backoff, 30 s to 5 min; see `error`) |
| `dispatching` | claimed by one server |
| `dispatched` | a session was started (`result.sessionId`), or an operator turn returned (`result.reply`). It does not mean the session's work succeeded: check `crew_status` |
| `failed` | refused or broken; not retried. An operator turn that timed out may have partially run |
| `expired` | target stayed busy or unavailable for 24 h after the first attempt |
| `cancelled` | cancelled while pending |
| `skipped` | an occurrence was skipped because the board was unchanged or unavailable by configuration |
| `completed` | a series reached its final occurrence or end date |
| `unknown` | the server stopped during dispatch; not retried |

A job is claimed by an atomic rename, so several servers on one project do not dispatch it twice. Delivery is at most once. A busy session is never interrupted. Each series occurrence has its own outcome. A failed occurrence or uncertain dispatch does not prevent later occurrences. Busy retries apply until the next occurrence or the end of the series.

A damaged job file (not a JSON object) is never run. The server that claims it keeps it as `.crew/scheduler/pending/<id>.json.bad-<timestamp>` and logs an error; it no longer counts towards the queue limit. A damaged outcome receipt is kept the same way under `done/`, and its job or occurrence ends as `unknown` when its claim is recovered. Crew never deletes these copies or restores from them.

## Retention

The scheduler limits what it keeps when it starts and then every hour. Change the limits in `.crew/config.json`; every value is a positive integer and each one is optional.

```json
{"retention": {"doneJobs": 500, "doneDays": 30, "logBytes": 16777216, "backupCopies": 10, "backupDays": 30}}
```

| Key | Default | Limit |
|---|---|---|
| `doneJobs` | 500 | outcomes kept in `.crew/scheduler/done/`, oldest removed first |
| `doneDays` | 30 | age of the oldest outcome |
| `logBytes` | 16777216 | size at which `live.log` and the task lock audit rotate and the task ledger is compacted |
| `backupCopies` | 10 | newest copies of each file kept in `.crew/backups/` |
| `backupDays` | 30 | age under which a copy is kept whatever their number |

Backups of project configuration live only in `.crew/backups/<path of the original>/`, which Git ignores. `crew backup FILE` makes one and prints its path; saving a flow template and `archive-log --apply` make one of the file they replace. A copy is removed only when it is both beyond `backupCopies` and older than `backupDays`, counted from when it entered the directory. The same pass moves `*.bak*` files left beside `board-state.md`, `flows.json` and `workflow.json` in `.crew/`, and directly in `.crew/agents/` and `.crew/knowledge/`, once they are an hour old. Symlinks and files elsewhere stay. A `.bak` file that Git tracks shows as deleted after the move.

Pruning never removes an outcome that an unfinished flow refers to, one whose job or series is still claimed, one finished less than an hour ago, or a file it cannot recognise. If a flow record cannot be read, nothing is pruned. Older history views of a finished flow show the short evidence once its jobs are gone.

`live.log` keeps one previous segment in `.crew/history/live.log.1`, and `operator-chat/task-lock-audit.jsonl` one in `task-lock-audit.jsonl.1`. A file can exceed `logBytes` by what is written between two passes. `live.log` also waits to rotate while a stage that is neither blocked nor stopped still needs the previous segment, and while that segment holds the start of a run that is still alive (no end recorded and a fresh heartbeat), so the run keeps counting against the capacity limits. A blocked or stopped stage does not hold it: after two rotations, a retry that depends on its log can no longer prove how the stage ended, so launch it again or discard the flow.

`history/tasks.jsonl` is the evidence ledger. Once it reaches `logBytes`, a pass moves its oldest records to `.crew/history/tasks.jsonl.1` until about half of the limit is left. Each compaction replaces that segment, so records moved two compactions ago are gone, and `crew report` totals cover only the current ledger. These records are never moved: queue records, records with a lesson, evolution records (except blocked ones older than the newest two of their session and goal), and any record that a kept one names in `reuses`. If they alone exceed the limit, the ledger stays above it, and the others move only once they add up to a quarter of the limit. Nothing changes while a line is not a JSON object or an evolution run holds its lock. A line appended by hand during a compaction is copied to the new ledger, ahead of any record there that already reuses it; a writer that keeps the old file open for longer than a moment afterwards can lose that line.

The 5-second pass reads only the flows marked in `.crew/flows/active/`. A full scan rebuilds those marks when a server starts and every 10 minutes.

## Permissions and trust

A scheduled session gets the same flags as any launch (`acceptEdits`). A scheduled operator turn runs like any operator turn, which is **without approval prompts or sandbox**, and unattended.

Files under `.crew/scheduler/` are trusted like other Crew state. Anything that can write them, including a launched session with file-edit access to the project, can create a job, including an operator job.

## Extending

`createDispatcher({kinds})` adds or replaces how a target kind is dispatched; `startScheduler({state, dispatch})` accepts any dispatcher. A handler that could not start anything throws an error with `code` `busy` or `unavailable` to be retried; any other error is final. Both are in `crew-ui/scheduler.mjs`.
