# Task status

Each project can define its own workflow in `.crew/workflow.json`. With no file Crew uses its built-in labels and allows all transitions. The UI and the operator share one stored status for numbered sessions such as `app-42-dev`, `app-42-review`, `app-42-qa` and `app-42-doc`. Outside Etendo, sessions that declare the same [task](launch-adapters.md#task-and-stage) share its status under any name. Other session names keep their own status.

```json
{
  "labels": {
    "planned": "Backlog",
    "dev": "In progress",
    "done": "Complete"
  },
  "transitions": {
    "unset": ["planned"],
    "planned": ["dev"],
    "dev": ["planned", "done"],
    "done": ["dev"]
  }
}
```

- Omit `labels` to use the defaults. Providing it replaces the list. Crew always includes `unset` for unassigned tasks. Codes start with a lowercase ASCII letter and may contain lowercase letters, digits, underscores and hyphens up to 40 characters. Labels must be nonempty and at most 80 characters.
- Omit `transitions` for unrestricted changes. When supplied, each array lists allowed destinations. Missing stages have no outgoing transitions except `unset`, which defaults to all initial stages. Include `unset` as a destination to allow clearing. Repeating the current status is harmless.
- The operator reads `ui_snapshot.taskStatuses[session]` and `taskTransitions[currentStatus]` before calling `ui_set_task_status` with explicit `session` and `status`. Changes are local to Crew and do not update external trackers or run agents.
- Keep the file below 64 KiB. Invalid configuration leaves the feed readable and disables writes until corrected. Removed status codes remain visible and can be cleared to `unset`.

## Responsibilities and returns

Projects may add these fields to a workflow with the built-in labels.

```json
{
  "roles": {"dev":"developer","review":"reviewer","qa":"qa","blocked":"owner"},
  "retry": {"from":["review","qa"],"to":"dev","limit":3,"escalate":"blocked"}
}
```

Both target stages must be reachable from every listed source. The third and subsequent requests to return this task to development record the requested destination and route it to the escalation stage. Counts use the shared task's local history, including manual changes. Repeating the current status does not count. The one exception to the limit is the [last round for small findings](flows.md#one-last-round-for-small-findings) of a flow stage that sets `smallFixes`: that return is recorded and counted, but not escalated. Roles describe responsibility and grant no permissions.

## Operator handoff

Read `ui_snapshot` for the task key, current status, transitions, stage roles and retry policy. Send a verified handoff to `ui_set_task_status` even if the stage is unchanged.

```json
{
  "session":"app-42-review",
  "status":"waiting",
  "handoff":{
    "summary":"Review approved. Build pending.",
    "evidence":"PR 42, commit abc1234, build 12 running",
    "next":"PM checks build 12 at the next scheduled review.",
    "role":"pm"
  }
}
```

Use `waiting` for a pending dependency with a known follow-up. Use `blocked` for required intervention and include `handoff.blocker`. Neither schedules work. Check the returned status for escalation. All handoff fields are optional. Omit unknown facts and secrets. Status changes and handoffs share an atomic write to the existing version 1 status file. **Entrega**, in the ticket's **⋯** menu, and `ui_snapshot.taskHistory[taskKey]` show up to ten recent entries with timestamps. Earlier entries remain on disk.

Use `"requireEvidence":["done"]` to require a nonempty operator handoff evidence field when entering a stage, including initial assignment. These destinations are disabled in the manual selector. The framework stores the citation. The operator must verify the external record and applicable approvals independently.

For projects that reconcile already merged changes, allow direct completion with verified evidence. A correction back to documentation requires an owner decision under the project protocol. Record that decision in the correction handoff. Crew does not authenticate the owner's role.

```json
{
  "requireEvidence": ["done"],
  "transitions": {
    "planned": ["dev", "done"],
    "dev": ["review", "done"],
    "review": ["qa", "dev", "done"],
    "qa": ["docs", "dev", "done"],
    "docs": ["done"],
    "done": ["docs"]
  }
}
```
