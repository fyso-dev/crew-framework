# Board monitoring

Crew can inspect a single GitHub Projects board for a project with `.crew/board-monitor.json`. Create the file locally. Leaving it absent or setting `"enabled": false` disables monitoring. The GitHub credentials used to read the project must already have access to the configured board and its repositories.

```json
{
  "owner": "example-org",
  "number": 41,
  "assignee": "example-user",
  "statusField": "Status",
  "ticketField": "Tarea",
  "ticketPrefix": "EX",
  "reviewAgent": "board-pm",
  "goal": {
    "openStatuses": ["Pendiente", "Completado"],
    "baseline": 20,
    "target": 8,
    "dueDate": "2027-01-31"
  },
  "rules": {
    "owner": "project-owner",
    "deliveryBranches": ["develop", "main"],
    "runStatuses": ["Completado"],
    "boardStateFormat": "etendo"
  }
}
```

Use exact board status names in `goal.openStatuses`, or omit that list to count every open item in the configured board scope. The baseline, target and due date are the operator's goal, and the observed open count comes from the board. The unresolved count measures open items awaiting verified delivery. The unevidenced count measures open items without a linked ticket, verified delivery or current scoped Datadog proof. A linked ticket establishes traceability. Verified delivery requires an issue-to-PR relationship established by GitHub, a dated merge and successful checks on a configured delivery branch, with no other unresolved PR evidence. PR links discovered only in editable mirror text remain leads for review. A run in a status such as `Completado` still needs delivery evidence.

Monitoring and human review cover every open board item returned for the assignee. Set `rules.decisionStatuses` to a list of exact status names when only those statuses should be eligible for decisions. The report dates a ticket link at its first verified observation in the current snapshot history.

## Local evidence

Keep the optional `.crew/board-evidence.json` file private. Record operator-verified observations with exact item ID and repository from the report. Times are UTC ISO 8601. Crew uses these observations as evidence, preserves their original dates, and evaluates expiration at each refresh.

```json
{
  "version": 1,
  "observations": [
    {
      "kind": "datadog",
      "itemId": "PVTI_example",
      "repo": "example-org/example-repo",
      "at": "2026-12-21T12:00:00Z",
      "url": "https://app.datadoghq.com/logs?query=example",
      "scope": "production example-repo incident EX-123",
      "windowStart": "2026-12-07T12:00:00Z",
      "windowEnd": "2026-12-21T12:00:00Z",
      "occurrences": 0,
      "expiresAt": "2026-12-22T12:00:00Z"
    },
    {
      "kind": "dagu",
      "itemId": "PVTI_example",
      "repo": "example-org/example-repo",
      "at": "2026-12-20T08:00:00Z",
      "url": "https://dagu.example.com/dags/cleanup",
      "outcome": "succeeded",
      "expiresAt": "2026-12-22T08:00:00Z"
    }
  ]
}
```

By default a stale-candidate recommendation requires a current, scoped Datadog observation covering at least 14 days with zero recurrences and an item with no linked PR. Datadog expiry must be within 24 hours of the observed window end. Record a failed query with `"outcome": "failed"` and omit `occurrences`. Crew dates substantive edits at detection when the board does not identify when the text changed. A Datadog window must cover that observation before the item can be recommended based on zero recurrences. Mirror housekeeping does not move this date.

Projects that use inactivity as a separate review signal can set `rules.staleAfterDays` to a positive integer. Crew proposes owner review after more than that many days since the last observed activity, if there is a dated activity record and no linked PR or contradictory Datadog observation. An inactivity proposal does not satisfy the evidence or delivery count. A Dagu run observation documents a run result.

## Report and decisions

The report records added, changed, removed and unchanged IDs, open items, items without evidence, pending decisions, and an annex with links and dates. Crew keeps the last verified snapshot under `.crew/scheduler/board-monitor/` with private file permissions. Failed fetches leave it available. An unchanged poll keeps the same evidence revision. Relevant changes include PR head, check result, activity and evidence expiry.

The cleanup audit proposes a Spanish action and names a responsible owner for each open issue awaiting an eligible human decision. It covers verified delivery, guarded stale candidates, missing ticket links, work in the pipeline, and evidence that needs owner review. The Markdown annex includes the issue ID, key evidence and dates, and up to six other open issues that share a configured ticket or a verified PR relationship. Those links are leads for human review. The audit uses the report's existing snapshot and leaves decisions and external updates to the operator.

An eligible issue already visible on a `crew_board_snapshot` page includes `audit` with its kind, owner, and action. The MCP applies its existing redaction and length limits, and related issue links stay in the report annex.

Confirm individual items or batches in the operator UI. Crew verifies the current board evidence before recording a decision and returns the latest report if the selected view has gone stale. Every decision names concrete items and is bound to the observed evidence. Updating the baseline, target or due date preserves decisions for unchanged items. Crew appends decisions to local `.crew/board-state.md`, preserving previous entries and manual sections. `rules.boardStateFormat: "etendo"` uses the seven-column table under a distinct heading outside the dispatcher's executable batch format. A rejection uses a separate decision list. An approval records acceptance of the recommendation for owner review and leaves external decisions to the operator.

Recurring checks compare the current evidence revision against the series cursor. Crew retains item IDs and evidence identifiers for the last 16 previous revisions in the same configuration. A report compared with the last dispatched revision includes changes across intervening manual checks. If that revision is unavailable, the report identifies the missing baseline and includes the current inventory. Evidence collection and human decisions use the project's local state. Only the schedule's own settings determine whether a changed revision should start a conversation.

## Advisory PM review

A scheduled board check can ask a project role to explain ambiguous changes. Configure `reviewAgent` if the project uses a role other than `board-pm`, and define that role in `.crew/agents/`. The role submits a summary, reasons tied to item IDs and any unverified facts through `crew_board_submit_review`. Crew checks the role, the verified launch and revision, and the scope of each item. A first review describes an initial inventory. Removals retain their IDs, and deterministic delivery and zero-recurrence classifications come from the board report.

The validated result is available as `review` in the board report. Crew builds its counts, action, owner, links and dates from the cached evidence and keeps the latest submission in the private board monitor area. A different revision or expired referenced evidence hides the previous review. When the operator records a decision, its proposal leaves the live advisory list. The board report and its Markdown annex remain available independently of the PM, and the operator UI records all actual decisions.
