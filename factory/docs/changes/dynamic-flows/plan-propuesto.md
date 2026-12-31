# Dynamic flows in Factory: implementation plan

**Goal:** let a trusted policy define the sequence of Factory stages in `workflow.flow`, without changing runs that have none.

**Architecture:** a pure module validates a flow and decides transitions. The supervisor interprets those decisions with its existing pieces: worker reservation, scope boundary, checks, review and checkpoints. The current loop stays the path for tasks without `flow`.

**Spec:** [spec.md](spec.md). Read it completely first. It wins over this plan.

## Global constraints

- Node >= 22, ES modules, no dependencies, no semicolons, single quotes. Code, comments and commits in English; person-facing CLI text in rioplatense Spanish as in `factory/src`; UI text in `crew-ui` in neutral Spanish.
- Do not change what an existing test expects. Without `flow`, contracts, events, state and inbox revisions stay byte-for-byte equal: add no key when it is absent.
- A flow never changes `files`, `scope`, `checks`, `mode` or `delivery`.
- Tests use the simulated providers in `factory/test-support`. Never invoke real `codex`, `claude` or `gh`.
- Few tests, chosen by risk, through the CLI or supervisor. Table-driven unit tests only for the validator.

## Task 1: flow definition and validation

Create `src/flow.js`, `test/flow.test.js`. Modify `src/workflow.js`, `src/request.js`.

- `resolveFlow(value, { mode, maxAttempts, blocks, worker }) -> { name, stages }`: applies every field and flow rule of the spec and fills defaults (`worker`, `maxReturns: 1` with `onRejected`). Each error names the stage id and the rule. Validate shape before the graph.
- `nextStage(flow, stageId, result) -> stage | null`: `result` is `ok` or `rejected`. `null` means the end for `ok`, and no `onRejected` for `rejected`. A conditional stage continues at `next`. Normal order skips conditional stages.
- `launchesUntilChecks(flow, stageId) -> number`: `work` stages from that one to the next `checks`, inclusive.
- `checksBefore(flow, stageId) -> stage`: the stage itself for `checks`, otherwise the closest preceding `checks` in `stages` order.
- Rule 5 is a graph property over all edges (`ok` and `rejected`): from every reachable `work`, no path reaches the end without `checks` and then `review`, and another `work` resets that requirement. Search over (stage, evidence level).
- `resolveWorkflow` accepts `flow`; `maxAttempts` is 1..12 with it and 1..5 without.
- `taskPolicy` in `src/inbox.js` copies `flow`. `readRequestPolicy` validates again after forcing `supervised`.

Tests: the spec's example resolves; a table with one invalid case per field and per rule; `work → checks → work → review` fails and so does a `review` whose rejection goes to a conditional `work` that skips checks; an `auto` policy without `plan` fails in `request` before any provider call; an issue body or an MCP goal with a flow does not alter the policy.

## Task 2: execution

Modify `src/engine.js`, `src/supervisor.js`, `src/agent-process.js`, `src/codex.js`, `src/review.js`; create `src/flow-runner.js` if it keeps `supervisor.js` readable. Test in `test/flow-run.test.js`.

- `runAttempt` needs two separable halves: worker plus scope check, allowed to finish without changes, and checks alone. The no-worker recheck already used for `check-environment` is the precedent. Persist the candidate after each `work` and require the same candidate when the next stage starts.
- State: `state.flow = { stage, visit, rejections: { [stageId]: number }, feedback? }`. Save each transition before starting the stage.
- Emit `stage-started` and `stage-finished`, and add `stageId` to existing stage events, only for flows.
- On rejection check in this order: `check-repeated`, no `onRejected`, `maxReturns`, remaining launches against `launchesUntilChecks`. Pause with the reason given in the spec.
- Feedback reaches only the first `work` after a rejection. Persistent Codex sessions are reused only by the same stage and only under the existing conditions.
- Prompts: planner, worker and reviewer receive the stage information listed in the spec, after the role instructions. Scope and controls text stays above.

Tests: the example ends in `review`; a review rejection runs `arreglo`, then checks and review again; an approval at first never runs `arreglo`; an edit outside the scope in the first of two `work` stages stops the run; each exhausted limit pauses without another launch.

## Task 3: recovery, delivery and repair

Modify `src/supervisor.js`, `src/delivery.js`, `src/repair.js`, `src/request-output.js`, `src/monitor.js`. Test in `test/flow-recovery.test.js`, extending `test-support/recovery.js`.

- Implement the resume table of the spec, including the manual correction after a rejection. Keep every current contract, plan approval, steering and scope check in `resumeRun`.
- `originalChecks` accepts evidence with several rounds of checks and several `work` launches; tampered or missing evidence still fails.
- `crew repair` rejects a run with `flow` before any side effect.
- `flow-returns-exhausted` and `flow-rejected` count as stuck in `request-output.js` and have texts wherever pause reasons are listed, including `crew-ui`.

Tests: interruption in each stage type and resume; an edited `state.task.workflow.flow` is refused; a policy edited during the run changes nothing; a manual fix after a rejection runs checks and review with no worker; delivery publishes exactly the approved tree after two check rounds; a run stored without `flow` resumes as before.

## Task 4: visibility, documentation and integration

- `crew flow check <file.json>`: accepts a contract or a policy with `task`; prints the route; exits 0 or 1; creates nothing. Handle it before the code that needs a repository if possible.
- `status`, `watch` and the approval view show flow name and stage; approval also lists the resolved route.
- Update CLI help, `README.md`, `ARCHITECTURE.md`, `docs/changes/README.md`, root `CHANGELOG.md` and `INDEX.md` only if its rules require it, and the Factory section of `docs/flows.md`.
- One `crew-ui` test: a `.crew/factory.json` with `workflow.flow` reaches the core unchanged with the approval mode applied.

## Review focus

1. Resume after a kill between the save of a transition and the start of the next stage: it neither skips nor repeats a finished stage.
2. A `work` stage that changes nothing between two others: the flow continues.
3. A person edits outside the scope before resuming: it is refused.
4. The review rejects twice and the second fix restores the first candidate: no endless loop, limits hold.
5. A flow in a policy for an older run in the same directory: that run is unaffected.
