# Delegation and delivery

Use Luna for routine implementation, execution, testing, and review. Use Sol when implementation complexity warrants. Astra aligns the goal with the human and helps resolve material risk or scope questions, or joins when explicitly requested. Do not wait for Astra to make routine implementation choices.

A worker may select the smallest evidence-backed next step within the active goal and its assigned scope. Verify each iteration, inspect the result, and continue while the evidence supports progress toward the goal. Stop when the goal is reached or no further supported step remains. Reuse active workers where practical.

Give each worker a defined outcome, file ownership, limits, and verification criteria. Avoid overlapping edits. Share concise progress, blockers, and results in the active project session. Do not forward private conversation or hidden reasoning.

Before an authorized push, use the repository's check commands to catch failures in the changed scope and known pre-push checks. Prefer a targeted preflight when it covers those checks. Run a broader preflight when the repository lacks a suitable targeted check. Leave configured hooks and CI in place. Record failed push attempts and the checks that caught problems before pushing.

Before proposing a merge, independently verify the exact diff and head, target branch, relevant test results, and required pull request checks. Distinguish local commit evidence from remote publication. Push, merge, or publish only when authorized by the human.

## Supervised local review

From an initialized project such as Fyso, a trusted operator with an assigned `CREW_SESSION` can run one read-only delegation using the tool in a compatible Crew source checkout.

```sh
node /absolute/path/to/crew-framework/tools/delegate.mjs \
  --state-root "$PWD" \
  --cwd /absolute/path/to/review-worktree \
  --goal 'Review commit <SHA> for invoice rounding regressions. Cite findings and report which checks ran.'
```

The state root selects the private Crew project and session logs. The operator supplies the goal, chooses the starting worktree and authorizes the read-only review. Pick a specific commit or range when reviewing an existing change. Run checks that work within the sandbox and report checks that require writes or broader access as pending.

Both supervisor turns and the worker turn use local Codex through `crew run` with `gpt-6.2-sol`, medium reasoning and a read-only sandbox. Each turn has its own thread and uses the operator's session. The two supervisor turns use the `supervisor` role, so Crew delivers pending inbox questions through its normal private stdin path. Nested delegation is disabled.

Set `CREW_REVIEW_VERDICT=1` when the local caller needs a machine-readable review result. The tool prints exactly one JSON object with `update` and `verdict`, where the verdict is `approved`, `changes-requested` or `waiting`. This records a local review result and grants no permission to merge. Missing, malformed or unsupported results fail closed.

Code-written notices and blockers are signed by `autopilot`, shown in the dashboard as "Piloto automático".

The supervisor chooses one existing reviewer from the Markdown profiles in `.crew/agents`. If a role is missing, it may supply an English profile that describes a read-only specialty and the gap it fills. The tool creates that profile exclusively with mode `0600` inside the operator-owned private agents directory. Role IDs start with a lowercase letter and contain up to 48 lowercase letters, digits or single hyphens. Profiles describe review scope. Permissions and execution settings come from the operator and the runner.

The session displays the supervisor's Spanish delegation notice, the worker's Spanish findings and the supervisor's Spanish closing update. Crew records thread links and usage when Codex emits them. Selection JSON, prompts and intermediate messages stay out of the Crew chat. If a turn fails, the tool exits nonzero with a diagnostic and posts a Spanish blocker in the same session. Any specialist profile already created remains available for later reviews.

### Waiting for CI

In a managed stage, use the [flow CI wait contract](../docs/flows.md#waiting-for-a-pull-request-check).
End the successful turn with the structured request followed by `CREW_RESULT: WAIT_CI`.
The scheduler polls on behalf of the stage and resumes its conversation with the observed outcome.
The worker supplies the usual stage result and evidence after resuming.

When a verified PR requires a CI result, the supervisor can schedule a local
background check from the assigned session.

```sh
node "$(dirname "$CREW_CLI")/tools/wait-ci.mjs" schedule \
  "$CREW_STATE_ROOT" "$PWD" owner/repository PR_NUMBER FULL_SHA "CHECK_NAME" 30
```

The watcher checks GitHub every 30 seconds and reports the outcome in the
task as Autopilot. A terminal result, changed head or timeout starts a
read-only supervisor follow-up. Use the exact GitHub check name and full head
SHA. One watcher can run per session. The local computer must stay running.
