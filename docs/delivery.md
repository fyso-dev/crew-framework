# Verify pull request delivery

Open a task in Crew and select **Revisar entrega**. Crew uses the GitHub PR links already associated with the task in the selected project. Each PR has its own result, current GitHub head, base tip and CI status, plus the Review and QA evidence found for that PR. The report is a point-in-time read.

Crew combines PR links from the last published conversation feed with current local task records and reads GitHub anew for each requested report. If the task or its PR links change during a check, request a fresh report.

A PR is ready if it is open, ready for review, targeting the configured branch, mergeable with clean GitHub merge status and successful checks on its current head. Review and QA must both pass for that exact head SHA. A green CI result is required even if the same check also fails on the base. A merged PR is shown as merged from its GitHub state.

Configure the repository and expected target branch in `.crew/repositories.json`. `requireCurrentBase` defaults to `true`. Crew compares the immutable PR head SHA against the immutable SHA observed at the base tip when this policy is enabled. Crew checks the GitHub PR and base again before reporting readiness, including when `requireCurrentBase` is `false`. GitHub's own integration requirements always apply. In Etendo, `.crew/tools/pr-batch.repos.json` supplies the policy when `.crew/repositories.json` is absent.

## Record Review and QA

Strict flows linked to a GitHub Projects PR supply evidence automatically when `review` requires `verdict` or `qa` requires `tests`. After checking the linked PR and head on exit, Crew keeps each result in its private flow record as the pipeline advances. A new attempt at the same or an earlier step invalidates prior proof until that stage completes again. Manual evidence cannot replace a pending or rejected result from the current strict flow. An older stage with a recorded success can use explicit manual evidence when its structured result is no longer available and the flow records no later attempt that supersedes it.

For evidence recorded outside a strict flow, use a private project file `.crew/delivery/<task>.json`. The `task` must match the task shown in Crew. The same file can contain multiple PRs, each identified by its full `owner/repo` and PR number. Add each stage's verdict and full SHA after that stage has checked the revision. Replace the previous record for that PR when the stage runs again. Write the file as UTF-8.

```json
{
  "version": 1,
  "task": "TASK-17",
  "pulls": [
    {
      "repo": "example/app",
      "number": 42,
      "review": { "verdict": "approved", "sha": "1111111111111111111111111111111111111111" },
      "qa": { "verdict": "passed", "sha": "1111111111111111111111111111111111111111" }
    }
  ]
}
```

Review accepts `approved` or `changes-requested`. QA accepts `passed` or `failed`. Omit or set a stage to `null` while awaiting its evidence. Duplicate rows for one PR, abbreviated SHAs, stale evidence and unavailable GitHub data prevent a ready result. A report can verify up to twelve unique PRs in one request.

For Etendo tickets, Crew also reads `worktrees/<task>/.crew-ticket/handoff.md` as written by `ticket-handoff`. The stage header carries the verdict. The stage's opening line must identify one PR, such as `Review APPROVE SF#465, SHA <full SHA>`, or `QA PASS go#213` followed by `QA'd SHA: <full SHA>`. A local handoff can instead state `Head reviewed: <full SHA> (modules/com.etendoerp.go, feature/ETP-17)` or `Head tested: ...` in its opening lines. This binds only when the checkout path maps to exactly one linked PR and GitHub confirms its head branch. The latest legacy verdict for each stage takes precedence over the manual JSON for that PR. When a strict flow and the legacy handoff both cover the same stage, Crew requires their verdict and SHA to agree before accepting the stage. Later unscoped legacy records prevent earlier evidence for that stage from declaring readiness. GitHub SHA mentions in findings, base references and CI notes do not bind a stage to a revision.
