# Task flows

The operator reads `ui_snapshot.flowTemplates` and uses `crew_save_flow` with an explicit template name (`flow`), `mode` (`create` or `update`) and the full ordered `steps` array. Saving changes only the named template in `.crew/flows.json`. It queues no work. Example file:

```json
{
  "development": [
    {"status":"dev","agent":"developer","instruction":"Report the changed files and verification evidence."},
    {"status":"review","agent":"reviewer","onRejected":"dev","maxReturns":1},
    {"status":"qa","agent":"qa"},
    {"status":"docs","agent":"doc","retryable":false}
  ]
}
```

Use 1–12 distinct stages. Each step has a configured project development role, workflow status and optional instruction of 1–500 characters. Instructions are worker context, never shell commands interpreted by the flow engine. Roles and transitions must match the project workflow. The first transition is checked against the task at launch. Only explicit rejection routes may go backwards. The flow grants no new permissions and has no merge step.

Use `crew_start_flow` with `flow`, an explicit task key such as `app-42`, a prompt of up to 1800 bytes and optional `model` (default `sonnet`). This pins the template in private project state under `.crew/flows/` and queues the first stage. One run per task key is retained, including terminal outcomes. Reusing a key is refused. The scheduler must be running for dispatch. Each pass uses Crew's durable jobs, atomic claims, capacity checks and busy retry policy. Every stage, manual retry and rejection return keeps the same Crew session (`CREW_SESSION=app-42`). Each new job starts a fresh Claude conversation. Its UUID is reserved alongside the job ID and stays fixed while waiting for capacity. The worker receives only its assigned context and bounded handoff.

The worker receives the task, its stage instruction and a bounded excerpt of the prior handoff. It must finish its own output with exactly one standalone result line. Only `CREW_RESULT: OK` with a matching launch record, successful execution and unchanged task stage advances. `CREW_RESULT: BLOCKED`, missing or ambiguous evidence, invalid transitions, and uncertain dispatch stop the flow. Check the stage logs before any manual recovery. A reservation interrupted before queue publication is never automatically submitted again.

Inspect `ui_snapshot.flows` for the task, pinned stage list, one-based step, session, reason and state (`queued`, `running`, `blocked`, `completed`). Completion leaves the task at its final stage. External approval, merge and closure remain separate decisions.

Launch with the canonical task key. Existing published jobs keep their original Crew name and provider identity. Historical names such as `app-42-qa` resolve to the same task alongside recorded custom aliases. The next stage always uses `app-42`. Live or uncertain locks prevent overlapping work. Planned steps never create placeholder sessions.

## Outcomes and manual retries

```mermaid
flowchart LR
  dev -->|OK| review -->|OK| qa -->|OK| docs -->|OK| completed
  review -->|REJECTED with evidence, once| dev
  review -->|REJECTED again| blocked
  review -->|BLOCKED or uncertain| blocked
```

Every step can stop. A verified `CREW_RESULT: REJECTED` returns to the earlier status named by `onRejected` only if the handoff contains evidence and workflow policy permits the transition. Each rejection edge may be taken `maxReturns` times across the entire run (1–3, default 1). A manual retry does not reset that counter. Missing routes, missing evidence, exhausted returns and workflow escalations stop the flow.

Only an explicit, unambiguous BLOCKED or REJECTED result from a successfully exited worker permits a manual retry. Set `retryable: false` to disable it. A configured rejection route is a separate transition to another stage. Retry only after a user requests it, with the current task and attempt ID. The operator calls `crew_retry_flow` with `confirmed: true`. The engine rechecks the frozen step, project policy and task status under the run lock, then issues a fresh job ID. Uncertain dispatch, failed launches and missing or conflicting result lines never authorize a retry.

## Audit

Compare `ui_snapshot.flowVersions` with each run's `version`, a SHA-256 digest of the canonical pinned steps including instructions and defaults. The task record keeps the original template even after edits. Its public view exposes `createdAt`, `updatedAt`, `attemptId`, `canRetry`, `retryReason` and a timeline of queued, running, succeeded, rejected, returned, blocked, retry and completed events. New stage events carry the one-based step, workflow status, role, Crew session, scheduler job ID and native Claude session ID. Older entries keep their recorded fields. Manual retries also record their source. Prompts, handoff text and step instructions are omitted from run views. Legacy runs show the matching job timestamp if available, without reconstructing unobserved events.

## Completion analyses

A successful final step schedules one independent Sonnet conversation for each selected project role. The defaults are `mejora-continua` and `token-saver`. Each uses the role name as its session name. Missing roles are skipped. These jobs receive the task key, flow name, pinned version and stage session names, without the original prompt or handoffs. They use the restricted Crew tool set and instructions to analyze local evidence only.

Existing arrays retain both defaults. Alternatively store a template as an object:

```json
{
  "review": {
    "steps": [{"status":"review","agent":"reviewer"}],
    "after": ["token-saver"]
  }
}
```

Use `after: []` to disable both. A supervisor can use `crew_set_flow_after` with an existing flow name and an explicit role list. Updating the steps without specifying `after` preserves the selection. Nondefault selections affect the version hash. Changes apply to future runs. In-flight legacy runs use both defaults and previously completed runs are never backfilled.

Crew saves the successful outcome and the follow-up requests together. It records each prepared job ID before exposing that job to the scheduler. A full queue leaves the request pending. Recovery moves the same prepared file into the queue once. Uncertain dispatch is never replayed.

Inspect `completionJobs` and the timeline for pending, queued, dispatched, skipped, failed or unknown outcomes. Dispatched means Crew launched the conversation. It says nothing about the analysis result. Follow-up failures do not reverse flow completion.
