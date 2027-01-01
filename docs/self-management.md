# Self-management and learning in Crew

A queue can deliver the wrong answer with a valid receipt. In the [controlled example](#a-check-that-misses-the-requirement), the check and the reviewer accept uppercase text for a lowercase requirement. A reference supplied by the operator catches the error before delivery. A second [experiment](#compare-learning-policies) separates the effect of choosing a worker from that of running a check earlier.

Use this guide to decide what Crew can do by itself, what it can remember and where an operator must intervene. The examples use the real CLI with temporary projects and a simulated provider.

**Authority boundary.** Here, operator means the person or trusted project owner who controls policy. The `operator` in test logs is the scripted coordinator. The [Claude project chat](operator-chat.md#yolo-mode) is a separate execution path. It can access files and run commands with the local account's privileges. The queue's staging and review guarantees apply to queue deliveries. Keep authority files outside the reach of untrusted processes and isolate real workloads at the OS level.

## Choose the acceptance contract

| Entry point | Owner of the success condition | What a successful exit means |
| --- | --- | --- |
| `crew evolve` with or without `--supervise` | The operator pins the goal and approved output hashes in `evolution.acceptance`. | The model reported completion and the host checked the exact files. Replaying the same goal and session checks the files again. |
| `crew plan … batch` | The external project supplies policy and trusted tests. The request declares criteria, inputs and outputs. | Crew could form a plan with assigned workers. Nothing has been delivered. |
| `crew evolve … --queue batch --supervise 6` | The host runs the declared checks and a separate read-only reviewer decides on the exact attempt. | All tasks are done and their files still match. A manual queue works in place. A planned queue stages each result before delivery. |
| `crew plan … batch report` | The host replays the current plan and inspects dependencies and files. | Every criterion in this plan still has a valid delivery. A historical outcome alone cannot confer this status. |
| `crew plan … batch pilot` | The operator supplies expected bytes or evaluates each delivered proof and records coverage. | The report can verify current products and observations. Read the counts to assess autonomy. |

In simple evolution, `verified` records a checkpoint. An unfinished goal, exhausted budget or blocker returns 2. Provider or parsing errors return 1. The queue records provider failures as blockers and returns 2. Treat any nonzero outcome as unfinished and read the reason before acting. A plan, process exit, merge or message alone cannot stand in for product verification. See [simple acceptance](../tools/queue-check.mjs), [supervision](../debug.mjs) and [current reports](../tools/queue-report.mjs).

## How the team forms

Use the [request and policy example](../README.md#plan-from-acceptance-criteria). Start with an initialized state root outside the working directory. Keep its goal, configuration and executable checks under operator control. Supply the assigned `CREW_SESSION`, `CREW_AGENT` and model. The coordinator needs `start`, `review`, `complete`, `block` and `plan` for a planned queue. Additional grants such as `retry`, `substitute`, `revise`, `propose-tool` and `use-tool` have distinct effects.

The [compiler](../tools/queue-plan.mjs) matches each input with its producer. Unproduced inputs must already exist. Cycles, overlapping paths, ambiguous outputs and unapproved checks fail before dispatch. The next ready criterion follows ID order. Roles must have the check capability, read access to every input and write access to the output. The first eligible role by name is the cold-start choice. A verified prior correction may favor a different eligible role.

For example, the request can list `total` first. Crew still runs `line` first because `total` reads `clean.txt`, which `line` produces. With input `"  MIXED CASE   "` the reference files contain `"mixed case\n"` and `"10\n"`. The count excludes the terminal newline. A missing capability can produce an inactive specialist proposal. An unauthorized step blocks its dependents while unrelated steps remain eligible. A human controls any scope change.

## A check that misses the requirement

In the [format-only control](../tests/queue-references.test.mjs), the writer returns `"MIXED CASE\n"`. The trusted check tests only the final newline. The scripted reviewer makes the same mistake. The queue reports `complete` and the first file is wrong. The character count still passes.

For a deterministic task, derive the expected output independently, before dispatch. Add these fields to `evolution.queue` alongside the [roles and checks](../README.md#plan-from-acceptance-criteria). These lower-case SHA-256 values cover exactly `"mixed case\n"` and `"10\n"` encoded as UTF-8. Do not compute expected hashes from the candidate under review.

```json
{
  "references": {
    "batch": {
      "clean.txt": "3695865840ad0cfc6d9c6d25e7b6b85448a41a7222f25000e78f6b10e848927b",
      "total.txt": "917df3320d778ddbaa5c5c7742bc4046bf803c36ed2b050f30844ed206783469"
    }
  },
  "reuse": {"mode": "both", "draftOnly": ["normalize"]}
}
```

Both options are independent. Once `references` is present it must cover every output of the requested plan exactly. Register each new queue by name. Either option requires a planned queue. An in-place manual queue is refused under this policy. Requests cannot set these controls. Changes to an effective reference or reuse policy require an explicit revision.

The host validates the checked copy against its staged revision and compares the output digest with the pinned reference before review. A mismatch records `reference-mismatch` even if the test ran successfully. With retry permission the writer gets one diagnosed correction. A second mismatch blocks the step, leaves the destination alone and prevents dependents from starting. An exact match still needs a separate review. A reference mismatch alone cannot teach a preflight strategy.

For outputs with several acceptable forms, leave `references` out of that project. Use behavioral checks, independent review and a separate [product assessment](#measure-a-pilot) before drawing conclusions about quality. Post-run observations can reveal an incorrect delivery and suppress its lesson. They cannot prevent or undo delivery.

## One attempt, one product, one decision

```mermaid
flowchart TD
    A[Ready criterion] --> B[Worker or approved tool]
    B --> C[Check candidate and any pinned reference]
    C -->|Pass| D[Read-only review]
    D -->|Approve current proof| E[Persist approval]
    E --> F[Install and check destination]
    F --> G[Record done]
    G --> H[Next eligible criterion]
    C -->|Check fails| R{Correction allowed?}
    D -->|Changes requested| R
    R -->|First failure and grant| B
    R -->|Limit or permanent blocker| X[Block criterion]
    G -. Eligible correction only .-> M[Local preflight lesson]
    M -. Revalidate on a comparable task .-> A
```

The [runner](../tools/evolution-queue.mjs) records `working` before launching a writer. For a plan, the worker, test and reviewer receive separate copies of the declared files. The host keeps the candidate in private history. A test must exit successfully with at least one passing test and no failed, skipped, cancelled or pending tests.

The [proof](../tools/queue-evidence.mjs) hashes the plan fingerprint, task ID, attempt ID, file revision and check result, including its run ID. A reviewer must echo the attempt and proof. The host rechecks the candidate and its inputs. It records `approved` before [installing the file](../tools/queue-work.mjs) and records `done` after verifying the destination. Only then can a dependent start. The receipt ties the decision to the checked bytes. The proof also binds the actual output digest when a reference is configured. The quality of checks, references and review determines whether the result meets the requirement.

The project lock serializes evolution. A separate process for review still uses the configured model, which can share the writer's blind spots. File copies and a filtered environment limit exposure. Use an OS sandbox and controlled credentials for real workloads. Keep authority files outside writable work. An audit hash detects inconsistency under a trusted state root. It does not protect against a party that can rewrite the entire store.

### Trace a handoff

In the [two-criterion fixture](../tests/fixtures/compare-plans.mjs), inspect a `cold` row. Find the `line` transition from `checking` to `retry`. A new attempt replaces `backup` with `cleanup` under the substitution grant. Match the approved and delivered revision, proof and attempt against the first item in `evidence`. Only after `line` moves from `approved` to `done` may `counter` start `total`. Verify the latter has its own check run, attempt and approval. Inspect the order in `transitions` even when events share a timestamp.

In `learned` rows, both the first author and the timing of the check can change. The comparison tests the combined behavior. To attribute an improvement to either factor, hold the other fixed and test on unseen inputs.

## Recovery and revision

Keep the same real worktree, state root, queue name and model. A caller must relaunch the command after a process exit. Within a live invocation the scheduler can hand off without a new prompt. A planned queue counts every worker, tool execution and reviewer launch against `maxTurns` across revisions and restarts. Checks and preflights take time but do not spend turns. A new invocation cannot refill the plan budget.

| Observation | Host behavior or operator action |
| --- | --- |
| Worker times out or was interrupted | After the inherited lock is released, a permitted correction uses a new attempt and diagnosis. An uncertain write is never repeated under its original ID. |
| Check fails or reviewer requests changes | At most one corrective edit for this attempt sequence with `retry`. A different authorized worker may take over with `substitute`. An alias for the same pinned tool is ineligible as a replacement. |
| Check or review times out, or a review is interrupted | With retry permission the host can repeat the check once on the same candidate and issue a new review proof. A crash during `checking` resumes that read. |
| Runner stops during delivery | A recorded approval allows installation to resume. A matching destination is already delivered. A conflicting destination blocks replacement. |
| Output, request, check or tool grant changed | Inspect the difference. Use an authorized, reasoned revision where possible. Finish in-flight recovery first. A changed step awaiting a retry cannot silently acquire a fresh allowance. |
| Journal or cursor is inconsistent | Stop. Restore trusted state and the matching worktree. Never delete a lock or edit historical rows to manufacture progress. |

The [journal](../tools/queue-journal.mjs) links events and maintains a cursor in `.crew/history/batch.events.head` beside `batch.events.jsonl`. One fully linked event ahead of the cursor can survive an interrupted publish. A shortened valid prefix with an inconsistent cursor is rejected. The private `tasks.jsonl` projects terminal decisions. A missing projection can be reconstructed from an intact journal.

```sh
crew plan --state-root ../state batch
crew evolve --state-root ../state --queue batch --supervise 6
crew plan --state-root ../state batch report
```

Inspect the report before continuing. If the authorized request changes, use a short reason such as `crew plan --state-root ../state batch revise preserve-accents`. A linked version records the author, reason, parent and invalidated steps. A changed producer invalidates its consumers. Unaffected approvals can survive. A retained candidate must pass a new check before review. See the [replay tests](../tests/queue-plan.test.mjs).

## What a correction can teach

The queue recognizes one strategy, `preflight-check`. A lesson can originate only when the first attempt failed a trusted check with exit 1, the second attempt changed the file revision, the same check ran again with a new run ID and passed, and the exact result was approved and delivered. Both attempts must share task, scope, plan and fingerprint. The task cannot already be using a lesson. A reviewer request alone, a timeout or a flaky pass on unchanged files cannot earn this strategy.

1. The [memory selector](../tools/queue-memory.mjs) scans eligible history newest first and checks the original completion, review and test. It records the considered count, selected ID and rejection reasons. A history row without its source cannot steer the worker.
2. The scope binds the real workspace, goal including the requested objective, check context, check digest and model. New plans also require a matching requirement digest. An older source without this digest cannot guide a newly compiled step. The scope permits different samples while keeping pinned and unpinned plans separate. A planned preference also requires a current grant for the original worker and the same tool proof, when applicable. A matching scope is a proxy for comparability. It cannot establish semantic equivalence.
3. The [dispatcher](../tools/evolution-queue.mjs) rechecks revocation and, when enabled, runs the trusted check on the new case before writing. It passes diagnostic codes to the worker. It never executes text from a lesson. The normal post-edit test and review remain mandatory.
4. A reuse that blocks or needs another edit retires the source through `queue.retired`. For manual revocation add the source outcome ID to `evolution.queue.revokedLessons`. Preserve the old receipt. Confirm that a new plan skips the source and the next worker has no preflight from it.

### Choose what to reuse

Set `evolution.queue.reuse.mode` in the external project. Every mode retains normal post-edit checking and independent review. The default is `both` with no draft restriction.

| Mode | Prefer the eligible worker who corrected the earlier task | Run a fresh diagnostic before writing |
| --- | --- | --- |
| `off` | No | No |
| `worker` | Yes | No |
| `diagnostic` | No | Yes |
| `both` | Yes | Yes |

`off` ignores prior lessons and still records newly verified corrections. A role change is decided at planning. A lesson discovered later can supply a diagnostic only when enabled. Selecting the default author without a diagnostic does not count as using a lesson.

List checks in `reuse.draftOnly` if their feedback is useful only with an existing draft. The host checks the actual destination at dispatch. When missing, it skips the whole lesson, restores the default worker and reports `missing-draft`. Creating or deleting the draft after planning can therefore change the decision. Inspect `criteria[].learning` for the source, mode, presence of a draft, actual author preference, diagnostic and any skip reason. The plan records which sources it considered.

A later revision can invalidate a source. Planning, dispatch, recall and simple evolution all check the original queue receipt before allowing reuse. An independent rejection can also implicate a lesson that an otherwise successful delivery **reused**. Run `crew plan --state-root ../state batch pilot` while the observation is current, before replacing the measurements file. Inspect `quarantine` for the affected delivery, source and reason. A `rejected-product` concerns the original correction. A `rejected-reuse` concerns the earlier lesson used by the rejected product. A `pilot-incident` covers the lessons associated with the affected run.

The [quarantine log](../tools/queue-quarantine.mjs) derives each source from the verified journal. It stores the queue, plan, current event, task, delivery, proof, source, reason and recording identity in `.crew/history/lessons.quarantine.jsonl`. Back up its `.head` cursor with it. Repeating the assessment adds no duplicate. Removing the observation or posting a favorable grade later does not reactivate that source. A new verified correction earns a new ID. A hold is precautionary. A rejected delivery does not prove that its reusable source caused the error.

Only a coordinator authorized for a planned queue can persist a hold. Manual queues and recall see pending vetoes without recording them. A veto received during a diagnostic stops the invocation before a worker starts. Recheck the evidence and resume. An unrelated later step preserves a valid historical rejection. An explicit revision invalidating that delivery prevents an old observation from originating a new hold. Existing holds survive revisions.

Use `crew plan --state-root ../state batch report` to inspect `activeQuarantines` even after observation rotation. After investigation, an operator with the additional `release-quarantine` grant can run `crew plan --state-root ../state batch release HOLD_ID reviewed-false-positive`. Use the ID from the consuming queue and a short reason code. The command appends a decision and reports the number of other holds on that source. A release preserves the original judgment in `pilot.quarantine`, including its incorrect grade. It does not override other holds, active source vetoes, automatic retirement or manual revocation. Replaying a released judgment cannot recreate the same hold.

Upgrade every reader of the state root before issuing the first release. Existing linked holds remain readable. Older readers cannot interpret release records. Keep a consistent backup of the log and its cursor. If a writer stops after one complete append, the next append can seal that pending event. A missing recorded tail requires investigation.

Before choosing a new team or dispatching a new step, Crew checks for proof-bound rejections even if no pilot report ran. When the journal advances, Crew replays the prefix ending at the observed `through` event. Only deliveries already approved and delivered in that snapshot can implicate a lesson. Later events cannot turn an earlier observation into current coverage or a positive grade. This also applies between steps in one invocation and to a plan prepared before the rejection. A pending veto hides the lesson from read-only recall without saving the decision. A damaged quarantine journal blocks selection. Preserve the original evidence and restore a consistent backup before resuming.

### Other feedback mechanisms

| Mechanism | Scope and limit |
| --- | --- |
| [Recorded lessons](../core/learning.md) and [recall](../core/report.mjs) | Search ranks matching rules. A pending simple-evolution checkpoint can inform its own session and goal. A blocked note stays a draft. The review and [contribution protocol](../core/evolution.md) calls for a second independent context and a sanitized local proposal before sharing. Field validation cannot prove transfer. |
| [Adaptive context](../crew-ui/context.mjs) | Three reopened outputs among the last five runs for the same actor and operation trigger more detail. Some reviewers always see a full diff. Subtract later retrievals from any byte reduction. |
| [Repeated friction](../crew-ui/improvement.mjs) | Up to 12 recent unexposed runs in 30 days, grouped by actor, model and operation, can produce a candidate after two signals of one kind. Generic projects propose a change. Etendo can run a trial. Three exposed runs with fewer signals proportionally and no higher failure rate justify review. Otherwise the trial is withdrawn. Insufficient exposure can expire. |
| [Adapter experiments](../crew-ui/launch.py) | A compatible new Claude session can receive a fixed hint for an active trial. This path is separate from queue memory. Verify the local adapter and background service before attributing any result to an experiment. |

## When to create a tool

Start with a repeated deterministic transformation and a reference that preserves every decision-relevant detail. The default [tool maker](../core/roles/tool-maker.md) can design a bounded recipe on demand. A planned worker can suggest an inactive candidate only with the coordinator grant and its own `proposeTool` flag. The model cannot grant itself approval.

- `make` or `revise` checks 2 to 10 design examples. `test` requires 2 to 10 distinct inputs outside the design set. The operator inspects the definition and invokes `approve` with the exact test receipt outside supervision.
- A planned recipe needs `use-tool`, a role pinned to the active definition proof, one input and one output. It replaces an editing call. The host still checks the result and launches a reviewer.
- `evaluate` compares the pinned definition against 2 to 100 additional cases. A quality failure quarantines that revision. `rollback` selects a previously approved revision. `disable` retires the entire name. Keep [registry decisions and seals](../tools/tool-registry.mjs) together.

In the [local recipe comparison](../tests/fixtures/compare-tools.mjs), 1,614 input bytes became 58 when only distinct failures mattered. The same logic failed both fresh frequency-sensitive cases and was quarantined. A counted revision passed two new samples with 70 output bytes. A shorter answer can lose information.

Compute net tokens as total baseline tokens minus tool-path tokens, extra reads and one-time design, validation and maintenance costs. Count each cost once. With comparable quality, fixed cost `F` and positive mean savings per use `d` after re-reads, the first projected positive balance is `floor(F / d) + 1`. Use [measured counts](../tools/tool-evaluation.mjs). Missing data leave savings unknown.

## Measure a pilot

Run `crew plan --state-root ../state batch report` after the last delivery. Inspect each product independently. For a pinned exact result, the host has already compared the bytes. Otherwise evaluate the actual product against the predeclared requirement. Record the judgment against that step's `approval.proof`. A negative judgment overrides a pinned match. Never attest to content on the strength of a success message alone.

Write `../state/.crew/history/batch.measurements.json` in the trusted state root. Replace the placeholders below with `plan.id`, `through` and the exact proofs from the report. The example represents an independently assessed run. A reference-checked plan can omit `assessments` unless the operator has a further judgment. Keep charges and interventions in this same file.

```json
{
  "plan": "PLAN_ID",
  "through": "LAST_EVENT_ID",
  "coverage": "complete",
  "interventions": [{"task":"line","kind":"approval","seconds":30}],
  "assessments": [
    {"task":"line","proof":"LINE_PROOF","correct":true},
    {"task":"total","proof":"TOTAL_PROOF","correct":true}
  ],
  "incidents": []
}
```

Declare `complete` only if every relevant human channel was observed from the first launch through the supplied event. Exclude the initial request and retrospective grading. Classify later activity by task as `approval`, `assistance` or `consultation`. Report known duplicate effects and scope violations as `duplicate-effect` or `scope-violation`. Refresh observations after resuming. Both the plan and its most recent event must match. An invalid product assessment leaves human time unknown in both reports, including all criteria. Ambiguous or stale assessments cannot supply a positive grade.

Include `"interventions": []` only for an observed run with no human activity. An absent list, missing `through`, partial coverage or stale snapshot leaves the duration unknown. `report` and `pilot` expose `interventionStatus` as `measured` or `unmeasured`. In the latter case, `report` leaves intervention counts and seconds null. `pilot` returns null for interventions, strict autonomy and automatic handoffs. Valid launch charges can still be reported independently.

Run `crew plan --state-root ../state batch pilot`. The [pilot report](../tools/queue-pilot.mjs) reads the verified plan, private journal and observations without dispatching workers. It can append a quarantine decision while preserving the original approvals and outcomes. It returns exit 0 for `verified`. This means the run is complete, every current delivery has independent evidence, observations are complete and there is no stop signal. A verified pilot may include human help, a restart or zero handoff opportunities. It never expands authority.

Exit 2 requires investigation. `incomplete` covers unfinished runs, superseded deliveries, missing evidence or insufficient observation. `stop` identifies an incorrect delivery, a detected scope violation, a delivery conflict or a reported incident. A plan that cannot be compiled or replayed returns `blocked`. Preserve the evidence, fix the contract and revoke affected sources before repeating a held-out case.

| Metric | Interpretation |
| --- | --- |
| `starts` | First worker launches across plan versions. Includes timeouts and failed starts. `blockedBeforeStart` counts steps denied before a worker ran. `attempts` includes corrective edits. |
| `delivered`, `correct`, `incorrect`, `unassessed` | Current receipts and their independent grades. Superseded or stale receipts cannot contribute to correct deliveries. Unknown grades remain separate. |
| `autonomy.strict / starts` | Share of starts producing a correct delivery with no recorded human activity. `withoutAssistance` allows mandatory approvals. A zero denominator gives no rate. Unknown numerators stay `null`. |
| `humanSecondsPerStart` | Total recorded intervention seconds divided by first launches, including failed starts. Retries do not add to the denominator. Missing coverage or zero starts yields `null`. |
| `corrections.verified / recoverable` | First failures in a recoverable category followed by a distinct second attempt, changed revision, fresh check, review and correct product. A timeout with no failed revision cannot prove a corrective change. |
| `handoffs.automatic / eligible` | At each delivery, count one next ready authorized criterion if available. Require distinct evidence, two correct products and no human activity on either task. The previous delivery, next start and next delivery must share an invocation. A restart can count toward `finished` only. |
| `usdPerCorrect` | All reported launch charges, including retries and review, divided by correct products. Supply `charges` with an `event` ID and `usd` for every worker, tool and review launch. Missing charges, unknown grades, displaced receipts or no correct products leave the ratio unknown. |

Treat the event ledger as evidence under operator control. It cannot observe human help outside recorded channels. Time reported by `turnMs` and `checkMs` covers observed operations. Measure end-to-end wall time separately. Keep the same model, checks, constraints, approvals and comparability criteria across variants.

## Compare learning policies

Run from an initialized source checkout with Node 22 or later.

```sh
node crew.mjs run tests node --test
node crew.mjs run compare-learning node tests/fixtures/compare-learning.mjs
node crew.mjs run compare node tests/fixtures/compare-plans.mjs
node crew.mjs run compare-tools node tests/fixtures/compare-tools.mjs
node crew.mjs run paired-fixture node tests/fixtures/paired-pilot.mjs
```

The [learning comparison](../tests/fixtures/compare-learning.mjs) also accepts an absolute path to an installed `crew` executable. Each of 60 isolated projects runs a training pair and a different two-step evaluation. Five policies rotate over three held-out samples, each with and without a draft, for two provider profiles. Each table cell covers six evaluation pairs. Every profile and policy produced 12/12 exact files and 6/6 automatic handoffs.

| Policy | Specialist retries | Equal-skill retries | Preflights per profile | Specialist checks | Equal-skill checks |
| --- | ---: | ---: | ---: | ---: | ---: |
| `off` | 6 | 6 | 0 | 18 | 18 |
| `worker` | 0 | 6 | 0 | 12 | 18 |
| `diagnostic` | 3 | 3 | 6 | 21 | 21 |
| `both` | 0 | 3 | 6 | 18 | 21 |
| `diagnostic` with `draftOnly` | 3 | 3 | 3 | 18 | 18 |

The simulated specialist knows the newline convention. In the equal-skill control both workers need the same `newline-required` diagnosis. Selecting the earlier author alone helps only in the specialist profile. A missing destination yields `missing-output`, so restricting diagnostics to drafts saves three checks in each profile. These results describe the fixture. Scripted human time was zero. Live model performance, provider tokens and actual cost remain unmeasured.

The [earlier comparison](../tests/fixtures/compare-plans.mjs) also exercises revocation, a changed objective, pauses and blockers. Its caller reissues the paused command. The [pilot tests](../tests/queue-pilot.test.mjs) cover external rejections, stale coverage, independent successors and restarting between tasks. Before expanding use, repeat with real held-out tasks, independent grading and complete intervention and cost records. Keep a change only when the quality threshold holds and a measured benefit survives the comparison.

### Paired Factory revisions

Use the [source-only learning lab](../factory/evals/lab/README.md) to compare two local Crew commits on a fresh inventory service. Both arms get the same case, isolated seed, budget, provider and optional approved lesson. An external check can reject a candidate after the visible tests and reviewer pass. Keep the experiment directory private. Use `--report` to inspect an interruption without dispatching another worker. Report human help only with complete observations tied to each receipt.

For the separate [planner lesson experiment](../factory/evals/lab/learning/README.md), use the same pinned Factory engine twice. Only one planner receives the scoped practice. Preserve the registered order, originals and held-out checks. A single pair cannot establish learning or a reduction in human help.

### Paired provider trial

The [paired harness](../tests/fixtures/paired-pilot.mjs) defaults to an offline provider. One verified training correction supplies the diagnostic. Each held-out input starts from the same training snapshot, draft, goal, model and single author. The order of `off` and `diagnostic` is randomized for the first pair and reversed for the second. Predetermined output hashes and a separate read-only reviewer grade the work without an arm label. No held-out outcome trains another arm.

An operator with an authenticated, writable Codex setup can explicitly opt in to up to 15 ephemeral launches. Set `CREW_MODEL` to an available model. This command can incur provider charges.

```sh
node crew.mjs run paired-live node tests/fixtures/paired-pilot.mjs --live --observe
```

With `--observe`, stderr announces a trial start and an end containing `through`. At each end reply on stdin with one JSON line. For example, replace `END_EVENT_ID` with that exact value.

```json
{"through":"END_EVENT_ID","coverage":"complete","interventions":[{"task":"slug","kind":"assistance","seconds":11}]}
```

Use a blank line when the channel was unavailable. Record only active human time during the trial. The observer sees no assignment until the experiment ends, though timings may suggest a difference. Standard output then provides one result per trial. Live runs without an observer leave human time unknown. The task's delivery state is `status`. Check `pilotStatus` and `pilotReason` separately for the quality of the measurement. `measurementSource` identifies scripted, observer and unobserved runs. A complete delivery can still have unmeasured interventions. Use `provider` to keep fixtures separate from Codex results. Never pool scripted zeros with live measurements. Omit `--live` to rehearse the observation protocol offline.

An unverified delivery stops the experiment. A first-pass training success leaves no correction to test and exits 2 as `unexposed`. Exclude training from comparisons. Use the [validation checklist](learning-validation.md) before changing a default.
