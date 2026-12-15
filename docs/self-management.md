# Self-management and learning in Crew

A queue can deliver the wrong answer with a valid receipt. In the [controlled example](#a-check-that-misses-the-requirement), both a test and a reviewer checked only line endings. Both accepted uppercase text for a lowercase requirement. Checking the content caught the mistake. Moving that check ahead of the next comparable edit also removed a retry in the scripted example.

Use this guide to decide what Crew can do by itself, what it can remember, and when a person needs to intervene. It describes the [tested engine revision](https://github.com/fyso-dev/crew-framework/commit/046c04f8dbeb821b2aaaa4fd459e563132311113). The examples use the real CLI with temporary projects and simulated providers. The final section proposes a separate evaluation for real work.

**Authority boundary.** Here, operator means the person or trusted project owner who controls policy. The `operator` in test logs is the scripted coordinator. The [Claude project chat in PR 50](https://github.com/fyso-dev/crew-framework/blob/fe9c69e0f38257b5934026f998ffdf096300f992/docs/operator-chat.md#yolo-mode) is a separate execution path. It can access files and run commands with the local account's privileges. The queue's staging and review guarantees apply to queue deliveries. Keep authority files outside the reach of untrusted processes and isolate real workloads at the OS level.

## Choose the acceptance contract

| Entry point | Owner of the success condition | What a successful exit means |
| --- | --- | --- |
| `crew evolve` with or without `--supervise` | The operator pins the goal and approved output hashes in `evolution.acceptance`. | The model reported completion and the host checked the exact files. Replaying the same goal and session checks the files again. |
| `crew plan … batch` | The external project supplies policy and trusted tests. The request declares criteria, inputs and outputs. | Crew could form a plan with assigned workers. Nothing has been delivered. |
| `crew evolve … --queue batch --supervise 6` | The host runs the declared checks and a separate read-only reviewer decides on the exact attempt. | All tasks are done and their files still match. A manual queue works in place. A planned queue stages each result before delivery. |
| `crew plan … batch report` | The host replays the current plan and inspects dependencies and files. | Every criterion in this plan still has a valid delivery. A historical outcome alone cannot confer this status. |

In simple evolution, `verified` records a checkpoint. An unfinished goal, exhausted budget or blocker returns 2. Provider or parsing errors return 1. The queue records provider failures as blockers and returns 2. Treat any nonzero outcome as unfinished and read the reason before acting. A plan, process exit, merge or message alone cannot stand in for product verification. See [simple acceptance](../tools/queue-check.mjs), [supervision](../debug.mjs) and [current reports](../tools/queue-report.mjs).

## How the team forms

Use the [request and policy example](../README.md#plan-from-acceptance-criteria). Start with an initialized state root outside the working directory. Keep its goal, configuration and executable checks under operator control. Supply the assigned `CREW_SESSION`, `CREW_AGENT` and model. The coordinator needs `start`, `review`, `complete`, `block` and `plan` for a planned queue. Additional grants such as `retry`, `substitute`, `revise`, `propose-tool` and `use-tool` have distinct effects.

The [compiler](../tools/queue-plan.mjs) matches each input with its producer. Unproduced inputs must already exist. Cycles, overlapping paths, ambiguous outputs and unapproved checks fail before dispatch. The next ready criterion follows ID order. Roles must have the check capability, read access to every input and write access to the output. The first eligible role by name is the cold-start choice. A verified prior correction may favor a different eligible role.

For example, the request can list `total` first. Crew still runs `line` first because `total` reads `clean.txt`, which `line` produces. With input `"  MIXED CASE   "` the reference files contain `"mixed case\n"` and `"10\n"`. The count excludes the terminal newline. A missing capability can produce an inactive specialist proposal. An unauthorized step blocks its dependents while unrelated steps remain eligible. A human controls any scope change.

## One attempt, one product, one decision

```mermaid
flowchart TD
    A[Ready criterion] --> B[Worker or approved tool]
    B --> C[Check candidate]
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

The [proof](../tools/queue-evidence.mjs) hashes the plan fingerprint, task ID, attempt ID, file revision and check result, including its run ID. A reviewer must echo the attempt and proof. The host rechecks the candidate and its inputs. It records `approved` before [installing the file](../tools/queue-work.mjs) and records `done` after verifying the destination. Only then can a dependent start. The receipt ties the decision to the checked bytes. The test and reviewer determine whether those bytes meet the requirement.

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
2. The scope binds the real workspace, goal including the requested objective, check context, check digest and model. It deliberately allows different input samples. A planned preference also requires a current grant for the original worker and the same tool proof, when applicable. A matching scope is a proxy for comparability. It cannot establish semantic equivalence.
3. The [dispatcher](../tools/evolution-queue.mjs) checks revocation again and runs the trusted check on the new case before writing. It passes diagnostic codes to the worker. It never executes text from a lesson. The normal post-edit test and review remain mandatory.
4. A reuse that blocks or needs another edit retires the source through `queue.retired`. For manual revocation add the source outcome ID to `evolution.queue.revokedLessons`. Preserve the old receipt. Confirm that a new plan skips the source and the next worker has no preflight from it.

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

## A check that misses the requirement

Run this example from the initialized source root. Each cell uses a fresh temporary project with two comparable requests. The mock writer preserves uppercase unless it receives a diagnosis. The format check asks only for a final newline. The content check requires a trimmed lowercase line. Two literal references outside Crew grade the results. The assertions preserve this distinction, including the intentionally wrong pair.

| Automatic check | Reviewer | Correct files | Writer attempts, first then next | New lesson then reuse |
| --- | --- | ---: | --- | --- |
| Format | Format | 0/2 | 1, 1 | No |
| Format | Content | 2/2 | 2, 2 | No |
| Content | Format | 2/2 | 2, 1 | Yes |
| Content | Content | 2/2 | 2, 1 | Yes |

All eight runs reported `complete`. The result distinguishes protocol success from content correctness. The provider reacts to the presence of a diagnosis by construction. This experiment cannot tell whether a real model would understand it or how often reviewers miss errors.

<details>
<summary>Reproduce all eight checks and compare the delivered files against literal references</summary>

```sh
node crew.mjs run learning-check node --input-type=module - <<'JS'
import { planned, request } from './tests/fixtures/queue-plan.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// The fixture owns its temporary bin/ directory. Only its mock provider changes.
function provider(strict) {
  const fs = require('node:fs')
  const prompt = fs.readFileSync(0, 'utf8')
  const { task, attempt, diagnosis, proof } = JSON.parse(prompt.split('Queue data: ').at(-1))
  const source = fs.readFileSync(task.inputs[0], 'utf8').trim()
  const file = task.files[0]
  let answer
  if (proof) {
    const text = fs.readFileSync(file, 'utf8')
    const ok = strict ? text === source.toLowerCase() + '\n' : text.endsWith('\n')
    answer = ok ? {attempt, proof, decision:'approve'}
      : {attempt, proof, decision:'changes', reason:'casing'}
  } else {
    fs.writeFileSync(file, (diagnosis ? source.toLowerCase() : source) + '\n')
    answer = {attempt, status:'ready'}
  }
  console.log(JSON.stringify({type:'item.completed',
    item:{type:'agent_message', text:JSON.stringify(answer)}}))
  console.log(JSON.stringify({type:'turn.completed'}))
}

for (const check of ['format','content']) for (const review of ['format','content']) {
  const fx = planned()
  try {
    writeFileSync(join(fx.root, 'bin', 'codex'),
      '#!' + process.execPath + '\n(' + provider.toString() + ')(' + (review === 'content') + ')\n')
    if (check === 'content') writeFileSync(fx.checkPath, [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {readFileSync} from 'node:fs'",
      "const get = k => readFileSync(JSON.parse(process.env[k])[0], 'utf8')",
      "test('lowercase', () => assert.equal(get('CREW_TASK_FILES'),",
      "  get('CREW_TASK_INPUTS').trim().toLowerCase() + '\\n'))",
    ].join('\n'))
    for (const [name,input,output,reference] of [
      ['batch','raw.txt','clean.txt','mixed case\n'],
      ['next','other.txt','other-clean.txt','série b\n'],
    ]) {
      const criterion = {...request.criteria[1], inputs:[input], output}
      fx.save({...request, objective:'Return one trimmed lowercase line.', criteria:[criterion]}, name)
      const run = fx.invoke(name)
      assert.equal(run.status, 0, run.stdout + run.stderr)
      const result = fx.plan(name,'report')
      assert.equal(result.status, 0, result.stdout + result.stderr)
      const report = JSON.parse(result.stdout)
      const row = fx.outcomes().at(-1)
      const correct = fx.get(output) === reference
      const learned = Boolean(row.lesson)
      const reused = report.preflights === 1
      console.log(JSON.stringify({check,review,name,status:report.status,correct,
        attempts:report.attempts,checks:report.checks,reviews:report.reviews,learned,reused}))
      assert.equal(report.status,'complete')
      assert.equal(correct,check === 'content' || review === 'content')
      assert.equal(learned,check === 'content' && name === 'batch')
      assert.equal(reused,check === 'content' && name === 'next')
      assert.equal(report.retries,correct && !reused ? 1 : 0)
    }
  } finally { fx.cleanup() }
}
JS
```

</details>

## When the diagnostic is unhelpful

A missing file and a wrong draft can share the same goal, check, model and authorized role. The next experiment fixes the worker to `backup` and makes it lowercase the input **only** when it receives the specific code `lowercase`. A missing output produces `missing-file`. Two isolated projects each run three comparable tasks. They differ only in whether the second task starts with an uppercase draft. The third task always starts with a draft.

| Second task starts with | First task | Second task | Third task |
| --- | --- | --- | --- |
| An empty destination (file absent) | 2 edits, 2 checks. Learn. | `missing-file`. 2 edits, 3 checks. Retire the source. | Skip that source. 2 edits, 2 checks. Earn a new lesson. |
| An uppercase draft | 2 edits, 2 checks. Learn. | `lowercase`. 1 edit, 2 checks. Keep the source. | Reuse the source. 1 edit, 2 checks. |

All six products matched independent references and each received one review. The first path spent one extra check on the second task and lost a useful option for the third. This is an example of the limits of the current scope and retirement policy with a scripted worker. It cannot estimate how a real provider would react.

**Proposed follow-up.** Record whether a candidate existed before the preflight. Compare first writes with revisions separately. Test a policy that skips uninformative preflights on missing outputs against the current policy. Keep post-edit checks, review and revocation unchanged. Reject the proposal if it causes any incorrect delivery or raises cost without improving quality.

<details>
<summary>Reproduce the six decisions and verify retirement from the source checkout</summary>

```sh
node crew.mjs run diagnostic-check node --input-type=module - <<'JS'
import { planned, request } from './tests/fixtures/queue-plan.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// The fixture owns its temporary bin/ directory. Only its mock provider changes.
function provider() {
  const fs = require('node:fs')
  const prompt = fs.readFileSync(0, 'utf8')
  const { task, attempt, diagnosis, proof } = JSON.parse(prompt.split('Queue data: ').at(-1))
  const source = fs.readFileSync(task.inputs[0], 'utf8').trim()
  const file = task.files[0]
  let answer
  if (proof) {
    const text = fs.readFileSync(file, 'utf8')
    const ok = text === source.toLowerCase() + '\n'
    answer = ok ? {attempt, proof, decision:'approve'}
      : {attempt, proof, decision:'changes', reason:'casing'}
  } else {
    fs.writeFileSync(file, (diagnosis?.code === 'lowercase' ? source.toLowerCase() : source) + '\n')
    answer = {attempt, status:'ready'}
  }
  console.log(JSON.stringify({type:'item.completed',
    item:{type:'agent_message', text:JSON.stringify(answer)}}))
  console.log(JSON.stringify({type:'turn.completed'}))
}


for (const draft of [false,true]) {
  const fx = planned()
  try {
    fx.setup({roles:{backup:{capabilities:['normalize'],
      read:['a.txt','b.txt','c.txt'],write:['a-out.txt','b-out.txt','c-out.txt']}}})
    writeFileSync(join(fx.root,'bin','codex'),
      '#!' + process.execPath + '\n(' + provider.toString() + ')()\n')
    writeFileSync(fx.checkPath, [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {existsSync, readFileSync} from 'node:fs'",
      "const path = key => JSON.parse(process.env[key])[0]",
      "const file = path('CREW_TASK_FILES')",
      "if (!existsSync(file)) test('missing-file', () => assert.fail())",
      "else test('lowercase', () => assert.equal(readFileSync(file,'utf8'),",
      "  readFileSync(path('CREW_TASK_INPUTS'),'utf8').trim().toLowerCase() + '\\n'))",
    ].join('\n'))
    let source
    for (const [name,raw,reference] of [['a','  MIXED CASE  ','mixed case\n'],
        ['b','  SÉRIE B   ','série b\n'],['c','  TERCERA   ','tercera\n']]) {
      const input = name+'.txt', output = name+'-out.txt'
      fx.put(input,raw)
      if (name==='c' || (name==='b' && draft)) fx.put(output,raw.trim()+'\n')
      const criterion = {...request.criteria[1],inputs:[input],output}
      fx.save({...request,objective:'Return one trimmed lowercase line.',criteria:[criterion]},name)
      const run = fx.invoke(name)
      assert.equal(run.status,0,run.stdout + run.stderr)
      const result = fx.plan(name,'report')
      assert.equal(result.status,0,result.stdout + result.stderr)
      const report = JSON.parse(result.stdout)
      const events = fx.audit(name)
      const row = fx.outcomes().at(-1)
      const edits = events.filter(e=>e.to==='working')
      if (name==='a') source=row.id
      const retired = row.queue.retired===source
      const reused = row.reuses.includes(source)
      const skipped = events[0].steps[0].memory.skipped.revoked ?? 0
      const preflight = edits[0].preflight?.diagnosis ?? null
      const correct = fx.get(output)===reference
      console.log(JSON.stringify({draft,name,status:report.status,correct,preflight,
        worker:edits[0].worker,attempts:edits.length,checks:report.checks,reviews:report.reviews,
        learned:Boolean(row.lesson),reused,retired,skipped}))
      assert.equal(report.status,'complete')
      assert.equal(correct,true)
      assert.equal(edits.every(e=>e.worker==='backup'),true)
      assert.equal(retired,!draft && name==='b')
      assert.equal(reused,name==='b'||(name==='c'&&draft))
      assert.equal(skipped,Number(!draft && name==='c'))
      assert.equal(edits.length,name==='a'||!draft ? 2 : 1)
      assert.equal(Boolean(row.lesson),name==='a' || (!draft && name==='c'))
      assert.equal(report.reviews,1)
      assert.equal(report.checks,edits.length + Number(reused))
      assert.equal(preflight,name==='b' && !draft ? 'missing-file' : reused ? 'lowercase' : null)
    }
  } finally {fx.cleanup()}
}
JS
```

</details>

## What to measure before broader use

```sh
node crew.mjs run tests node --test
node crew.mjs run compare node tests/fixtures/compare-plans.mjs
node crew.mjs run compare-tools node tests/fixtures/compare-tools.mjs
```

The [paired fixture](../tests/fixtures/compare-plans.mjs) separates nine preparation runs, twelve two-step comparisons and six controls. At the tested revision, the three cold pairs needed three retries in total. With active lessons this fell to zero. With revocation or a different objective it returned to three in each group. All four groups used nine checks and six reviews each. Every second step ran after its own prerequisite and received a distinct approval. The harness reissued the paused command. It did not demonstrate a system service restarting itself.

For a real pilot, predeclare the independent product reference, limits, approvals, outcomes and exclusions. Rotate comparable held-out inputs across cold, learned, revoked and changed-context runs. Keep the model, checks and grants fixed except for the variable under test. Count all starts, including timeouts. Separate correct blocks from successful deliveries.

- Record correct deliveries without assistance per start, and separately those with no human decision. Record an automatic handoff only when the next eligible task starts and finishes with its own evidence and no intervening human signal.
- Count corrected first failures only when a changed revision passes a new check and review. Track incorrect approvals against independently inspected products. A lower retry count by itself can reflect a weaker check.
- Record actual charges and interventions against the current [plan report](../tools/queue-report.mjs). Missing observations stay unknown. A model's report that nobody helped is insufficient.
- As a proposed release gate, pause expansion on any incorrect delivery, unapproved scope change or duplicate effect. Restore a known-good policy, revoke the affected lesson or tool and repeat the held-out cases. Consider broader adoption only after real independent review demonstrates comparable quality and a measured improvement.
