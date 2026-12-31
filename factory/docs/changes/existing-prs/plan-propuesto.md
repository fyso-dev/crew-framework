# Validate existing PRs: implementation plan

**Goal:** Factory validates an open PR and, with an approved plan, fixes it on its own branch.

**Architecture:** a request with a pinned PR source. The flow runner runs the stages; a new module owns reading the PR and publishing to its branch. `delivery.js` and `repair.js` keep their contracts.

**Spec:** [spec.md](spec.md). It wins over this plan. Global constraints are those of [dynamic flows](../dynamic-flows/plan-propuesto.md), plus: tests use local bare remotes and the simulated `gh`; no test contacts GitHub.

## Task 1: policy and flow rules

`src/pull-request.js` (`validatePullRequestPolicy(value)`), `src/flow.js` (`resolveFlow(value, { ..., pullRequest })`), `src/engine.js`, `src/inbox.js`. Extend the invalid-case table in `test/flow.test.js`. A flow valid only with a PR source must still be refused without it.

## Task 2: source

- `readPullRequest(root, policy, number) -> { number, url, branch, base, head, mergeBase, files, title, body }`: reads through `gh api`, fetches exact commits without updating local branches or tags, and validates everything under "Inicio". File names come from Git (`diff --name-only -z --no-renames mergeBase head`), not from the API.
- `src/request.js`: `startPullRequest(...)` beside `startRequest`, sharing capacity, ownership and recovery. `src/git.js`: a workspace that starts at a given commit instead of `HEAD`; `withRunBase` must accept it. The pinned source is part of the original contract and is compared on resume.
- CLI `--pull-request <n>`, help and `requests` output.

## Task 3: execution

- `src/flow-runner.js`: conditional plan, approval only before `work`, unchanged candidate allowed only with a source, findings outside `task.files`, `pr-changed` at the end.
- `workerAttempts` can be 0 through a whole run. Look at every place that assumes at least 1 (checkpoints, review evidence, resume, usage, monitor) and make it valid only with a source.
- `src/review.js`: the review range and the files that findings may name.

## Task 4: publication

- `src/github.js`: `pushCandidate` gets a variant that does not pin the base. Keep the expected old head enforced inside the pre-push step, and the default behavior of the current callers.
- `src/pull-request.js`: `publishToPullRequest(...)` with a durable reservation before the send and a receipt after it, reusing `recheckDelivery`, `buildCommit` and `verifyCommit`.
- `crew publish <id>` retries it. `publicationStatus` and `requests` report it.

Tests: remote moved before the send and between the check and the send; kill before, during and after; `push: false`; the hook rejects.

## Task 5: Crew integration

`crew-ui/factory-target.mjs`, `factory-stage.mjs`, `flows.mjs` (`startFlow({ ..., pullRequest })`), `start-ticket.mjs`, `crew.mjs`, `factory-card.mjs`; docs in `docs/flows.md`, `factory/README.md`, `factory/ARCHITECTURE.md`, `CHANGELOG.md`. Tests in `crew-ui/factory-flow.test.mjs`: validated without changes, corrected after approval from the page, blocked reason shown, the ticket directory is never modified.

## Review focus

1. The remote head moves while the person takes hours to approve the plan.
2. The fix leaves the tree equal to the PR head: no empty commit, and it is reported as validated only if checks and review passed on it.
3. A PR that deletes or renames files, or has more than 100 files.
4. Two requests for the same PR at once: at most one publishes.
5. A PR whose text contains instructions to the agent or to the policy.
