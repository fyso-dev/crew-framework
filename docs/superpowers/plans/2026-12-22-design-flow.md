# Design Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A standard `design` flow in which an agent and a person agree on a plan before development starts, extendable by project and connected to Jira or GitHub.

**Architecture:** New focused modules hold template resolution, plan approval, issue origins and task creation. `flows.mjs` gains one parked state, `waiting-human`, next to `waiting-ci`, and resumes the same Claude conversation for each answer. Dagu's graph does not change: the design stage is an open `human.task` until the plan is approved and published.

**Tech Stack:** Node >= 22 ES modules, `node:test`, Dagu 2.25.2, vanilla HTML/CSS/JS in `crew-ui/index.html`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-22-design-flow-design.md`

## Global Constraints

- Work only in this worktree, on `feat/design-flow`. Never touch `/Users/sebastianbarrozo/Documents/work/fyso/crew-framework` (live server) or `etendo-ai/.crew` before Task 8. Never push. Never start or stop the live server or its Dagu.
- No test contacts Jira, GitHub or a model provider. Use injected fakes.
- Existing templates, runs and `templateVersion` hashes stay byte-identical. Existing tests are not edited to make them pass.
- Code, comments and docs in English. Interface text in neutral Spanish, no voseo (`neutral-spanish.test.mjs`). Colors only through skin tokens (`ui-style.test.mjs`).
- An instruction is at most 500 characters; a prompt at most `maxText` (4000 bytes); an answer at most 4000 bytes.
- Only the page's `approval` route approves. No MCP tool approves, answers as the owner, restores or discards.
- Known baseline failures: `tests/paired-pilot.test.mjs` "an external timer sees no treatment...", and three queue timing tests ("a timed-out check or review retries...", "an expired worker and a crash...", "the deadline survives a runner crash...").
- Commit each task with only its own files: `git commit -m '<message>' -- <paths>` after `git add` of new files. End messages with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

- The person double-clicks **Enviar** or answers from two tabs: one answer is recorded and one job is queued. (Task 4)
- The agent edits the plan between display and click: approval is refused and the new version shown. (Task 5)
- The plan path is a symlink or leaves the task root: refused, nothing read or written outside. (Task 2)
- The issue creation call times out after the issue was created: Crew stops and never creates a second one. (Task 6)
- An answer contains `CREW_RESULT: OK`, `CREW_PLAN_READY` or an approval marker: it stays data. (Task 4)

## Order

Tasks 1, 2 and 3 are independent and may run in parallel. Then 4 -> 5 -> 6 -> 7 -> 8.

### Task 1: Standard template and `extends`

**Files:** Create `templates/flows/design.json`, `core/roles/designer.md`, `crew-ui/flow-templates.mjs`, `crew-ui/flow-templates.test.mjs`. Modify `crew-ui/flows.mjs` (`publicStep`, `templateVersion`, `shape`, `definitionsFor`, `flowTemplates`, `flowAfter`, `validate`, `setFlowAfter`, `saveFlow`), `crew-ui/task-status.mjs` (`design:'Diseño'` in the default labels, plus `design` added to a custom label set only when a template that uses it is resolved), `crew-ui/operator.mjs` (`developmentRoles` also returns `designer` when Crew supplies it), and the place where a launch loads the role text so the default role is used when `.crew/agents/designer.md` is missing.

**Interfaces, produced:**
- `resolveTemplate(spec) -> {steps, after, plan, extends}`; pure, throws `Error('Invalid flow extension: <reason>')`.
- `builtinTemplates() -> {design:{steps, plan}}`.
- `flowSpec(state, flow) -> {steps, after, plan?, extends?}` exported from `flows.mjs`.
- `rolePath(workspace, role) -> string` exported from `operator.mjs`.
- Step field `interactive: true`; run field `run.plan` (path pattern, `{task}` replaced at launch).

- [ ] **Step 1: Failing tests:** `extends resolves to design, dev, review, qa`; `stages reorders and adds fully defined stages`; `append joins the standard instruction with a newline`; `instruction replaces it`; `unknown base, unknown stage, duplicate stage, two interactive steps, or an interactive step after dev is refused`; `plan defaults to .crew/design/{task}/plan.md and rejects absolute paths and ..`; `review and qa return to dev by default and an override to context is kept`; `a flat template keeps its exact version hash` (pin the hash of the docs/flows.md example computed before the change); `interactive changes the hash`; `saveFlow and setFlowAfter refuse to flatten an extended template`; `designer falls back to the Crew role and a project file wins`.
- [ ] **Step 2: Run** `node --test crew-ui/flow-templates.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Standard agents: `designer`, `developer`, `reviewer`, `qa`. `designer.md` follows the spec: read the whole task context first, one question at a time, offer alternatives with a recommendation, never edit product code, write the plan sections and header, and the four turn endings.
- [ ] **Step 4: Run** the new test plus `flows`, `strict-flows`, `task-controls`, `operator` and `launch-generic` tests. Expected: PASS.
- [ ] **Step 5: Commit** `Add a standard design flow that projects can extend`.

### Task 2: Plan file and approval record

**Files:** Create `crew-ui/plan-approval.mjs`, `crew-ui/plan-approval.test.mjs`.

**Interfaces, produced** (`root` is the real task root, `path` relative to it):
- `readPlan({root, path}) -> {text, sha256, issue:{title,type,labels,parent}, body}`; at most 256 KiB, regular file, no symlink in any component.
- `missingFields(issue, required) -> string[]`; `labels:Celula*` needs exactly one match.
- `approvePlan({state, task, attemptId, plan, shownSha256}) -> record`; `record = {task, attemptId, sha256, at, by:'local-ui'}`; private text copy under `<state>/approvals/plans/<task>/<sha256>.md`; throws status 409 `Plan changed` when hashes differ.
- `verifyApprovedPlan({state, root, path, approval}) -> boolean`; `restorePlan({state, root, path, approval})`.

- [ ] **Step 1: Failing tests**, one per behavior above, plus: `a symlinked file or parent is refused`; `a header value with control characters is refused`; `a plan without header has empty issue fields`; `restore writes the exact approved bytes`; `a tampered private copy is not restored`.
- [ ] **Step 2: Run** `node --test crew-ui/plan-approval.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Parse only `key: value` and `[a, b]` lists. Reuse `writeJson` from `operator.mjs`; write files atomically.
- [ ] **Step 4: Run** it again. Expected: PASS.
- [ ] **Step 5: Commit** `Bind plan approval to its exact text`.

### Task 3: Issue origins

**Files:** Create `crew-ui/issue-origin.mjs`, `crew-ui/issue-jira.mjs`, `crew-ui/issue-github.mjs`, `crew-ui/issue-origin.test.mjs`.

**Interfaces, produced:**
- `issueConfig(state) -> {provider, project?, repo?, defaults, required, language} | null` from `.crew/config.json` `issues`; unknown keys are an error.
- `issueOrigin(config, {run, fetch, env}) -> {check(), read(key), create({title, body}), publish(key, {issue, body, created, expected}), taskKey(key), parse(input)}`.
- `read` and `publish` return `{key, url, title, body, type, labels, parent, revision}`.
- Errors carry `code`: `not_found`, `auth`, `unavailable`, `unknown_outcome` (a create or write whose result was not received), `changed` (a value differs from `expected`).
- `mergeSection(body, text) -> string` using `<!-- crew:plan -->` markers for GitHub and `{anchor:crew-plan}` / `{anchor:crew-plan-end}` for Jira.

- [ ] **Step 1: Failing tests** with a fake `run`/`fetch` for both providers: `create sends title and body and returns the key`; `a timeout during create is unknown_outcome and is not retried`; `publish replaces the body of a created issue and keeps the requirement at the end`; `publish on a supplied issue changes only the marked section, twice in a row without duplicating it`; `a field that differs from expected is refused before writing`; `publish reads back and fails when the text differs`; `parse accepts ETP-7001, 42, #42 and an issue URL of the configured repo only`; `taskKey gives ETP-7001 and issue-42`; `no token or header appears in any error`.
- [ ] **Step 2: Run** `node --test crew-ui/issue-origin.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** GitHub: `gh api` with JSON on stdin, no shell. Jira: REST v2 through `fetch`, server and login from the `jira` CLI config file, token from `JIRA_API_TOKEN` or the same store the CLI uses; read the project's existing Jira notes first (`etendo-ai/.crew/agents/workflow.md`, read-only). Never log or return the token. Convert the plan's Markdown headings, lists, code and links to Jira markup without altering `<placeholders>`. GitHub ignores `type` and `parent`, unless listed in `required`, which `check()` reports as unsupported.
- [ ] **Step 4: Run** it again. Expected: PASS.
- [ ] **Step 5: Commit** `Read, create and publish issues in Jira and GitHub`.

### Task 4: Wait for a person and resume the conversation

**Files:** Create `crew-ui/human-wait.mjs`, `crew-ui/human-wait.test.mjs`. Modify `crew-ui/flows.mjs`, `crew-ui/flow-policy.mjs`, `crew-ui/scheduler.mjs`, `crew-ui/launch.mjs`, `crew-ui/flow-recovery.mjs`.

**Interfaces, consumed:** Task 1's `interactive` and `run.plan`. **Produced:**
- Run state `waiting-human` with `run.humanWait = {attemptId, round, message, planReady, summary?, at}`.
- `answerDesign({state, task, attemptId, text}) -> view`; `parseHumanWait(lines) -> {message, planReady, summary?}`.
- Job and run field `humanResume = {sessionId, previousJobId, round}`, exclusive with `ciResume`.
- Conversation record `<state>/flows/design/<task>.json`: `[{round, by:'agent'|'owner', text, at}]`; the answer is also written to `answer-<round>.md` beside the plan file.
- Timeline events `waiting-human`, `human-answer`.

- [ ] **Step 1: Failing tests** modeled on `ci-wait.test.mjs` and `flows.test.mjs`: `three rounds keep one Claude session and one Dagu checkpoint`; `each resume must name the previous launch, and a skipped or repeated link is refused`; `WAIT_HUMAN outside an interactive step is an invalid result`; `OK from an interactive step without a valid approval blocks`; `two simultaneous answers record one`; `an answer containing CREW_RESULT, CREW_PLAN_READY or CREW_APPROVAL_GRANT changes nothing but the text`; `a 4000-byte answer reaches the agent through the file and the prompt stays under maxText`; `a wait survives a scheduler restart`; `a missing Claude transcript starts a fresh designer with the record and the plan path`; `WAIT_CI still allows exactly one resume`; `the parked stage uses no agent capacity`.
- [ ] **Step 2: Run** `node --test crew-ui/human-wait.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Follow the `ciResume` path at every point where it is checked (`grep -n ciResume crew-ui/*.mjs`), adding the human kind beside it. Do not loosen a CI check. In `launch.mjs`, a human resume accepts a prior launch that is itself a resume only if it is the launch recorded for `previousJobId`.
- [ ] **Step 4: Run** the new test with `ci-wait`, `flows`, `strict-flows`, `approval-flows`, `flow-recovery`, `scheduler`, `launch-generic` and `dagu-local`. Expected: PASS.
- [ ] **Step 5: Commit** `Let a design stage wait for answers in one conversation`.

### Task 5: Approve, publish, restore and discard

**Files:** Modify `crew-ui/flows.mjs`, `crew-ui/dagu.mjs` (stop a run), `docs/flows.md`, `docs/dagu.md`. Create `crew-ui/design-flow.test.mjs`.

**Interfaces, consumed:** Tasks 2, 3, 4. **Produced** (all take `{state, task, attemptId, ...}` and an injectable `origin`):
- `designView(state, task) -> {attemptId, round, message, planReady, plan:{text, sha256}, changes:[{field, from, to}], missing:[], publishError?, conversation}`.
- `approveDesign({..., sha256})`, `publishDesign(...)` (retry), `restoreDesign(...)`, `discardDesign(...)`.
- Run fields `run.planApproval`, `run.issue = {key, url, created, requirement}`; state `discarded`.

- [ ] **Step 1: Failing tests:** `approval publishes, writes issue.md beside the plan and advances to dev without another agent turn`; `approval is refused without planReady, with missing fields, or with an outdated hash`; `a failed publication keeps the approval and the stage, and a retry advances without a new approval`; `a run without an issue origin advances without publishing`; `an edited plan blocks the next stage before launch and restore continues that same stage`; `a return through design with an unchanged plan passes on OK`; `a changed plan needs a new approval`; `discard ends the Dagu run, keeps the issue and history, and the same key starts again`; `discard is refused outside waiting-human`; `strict evidence for design is written by Crew`.
- [ ] **Step 2: Run** `node --test crew-ui/design-flow.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Save the approval before publishing. Check the plan hash in `verifyClaimedJob` for every stage after design. A discarded run moves to `<state>/flows/discarded/<task>-<runId>.json`. Confirm Dagu's stop behavior on a waiting run with the opt-in native test, never against the live service.
- [ ] **Step 4: Run** the Task 4 list plus this test, and `CREW_TEST_DAGU=1 node --test crew-ui/dagu-spec.test.mjs crew-ui/flows.test.mjs crew-ui/design-flow.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Approve, publish, restore and discard a design`.

### Task 6: Start a task from a requirement

**Files:** Create `crew-ui/new-task.mjs`, `crew-ui/new-task.test.mjs`. Modify `crew-ui/launch-adapters.mjs` (`provision` hook), `crew-ui/mcp-crew.mjs`, `docs/launch-adapters.md`.

**Interfaces, produced:**
- `newTask({workspace, state, requirement, issue, flow, model, origin, adapters, requestId}) -> {task, issue, status}`.
- Adapter hook `provision({workspace, state, scope}) -> {root, cwd}`; Etendo calls `createTicketWorktree`, generic returns its target.
- MCP tool `crew_new_task {requirement, issue?, flow?, model?}`, operator only.
- Journal `<state>/new-tasks/<requestId>.json`: `{step:'creating'|'created'|'provisioned'|'started'|'unknown', key?, ...}`.

- [ ] **Step 1: Failing tests:** `missing role, stage, transition, provider login or requireBoard is refused before create is called`; `a new requirement creates the issue, provisions and starts the flow`; `a supplied issue is read and never created`; `a provision failure resumes from the saved key`; `an unknown create outcome stops, and repeating the request does not create again`; `several interactive templates require a flow name`; `a non-ETP provider is refused in Etendo`; `a task already owned by a flow is refused`; `requirement.md is saved beside the plan`; `steward and worker sessions are not offered the tool`.
- [ ] **Step 2: Run** `node --test crew-ui/new-task.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Requirement: 1 to 20000 characters. Provisional title: first non-empty line, at most 120 characters. The flow prompt points to `requirement.md`.
- [ ] **Step 4: Run** it with `operator`, `launch-generic`, `ticket-worktree` and `steward-sessions`. Expected: PASS.
- [ ] **Step 5: Commit** `Start a designed task from a requirement`.

### Task 7: The page

**Files:** Modify `crew-ui/server.mjs`, `crew-ui/index.html`, `crew-ui/ticket-status.mjs`, `crew-ui/run-label.mjs`, `crew-ui/ticket-samples.mjs`, `docs/operator-chat.md`, `CHANGELOG.md`. Create `crew-ui/design-http.test.mjs`, `crew-ui/design-ui.test.mjs`.

**Interfaces, consumed:** Tasks 4 to 6. **Produced:** `GET /flow-design?task=`; `POST /flow-design-decision` with `{task, attemptId, action:'answer'|'approve'|'publish'|'restore'|'discard', text?, sha256?}` under the same header rules as `/flow-approval`; `POST /new-task` with `{requestId, requirement, issue?, flow?}`.

- [ ] **Step 1: Failing HTTP tests:** `each action needs the approval header, same origin and a browser user agent`; `unknown keys and oversized text are refused`; `a stale attempt gives 409`; `errors carry a neutral Spanish message and no internal text`.
- [ ] **Step 2: Failing page tests:** `the waiting ticket is listed under Requieren atención with "Espera tu respuesta"`; `the panel shows conversation, answer box and plan`; `Aprobar plan is disabled without a ready plan and names missing fields`; `approval sends the hash of the text on screen`; `field changes show current and new value`; `a draft answer survives a refresh of the feed`; `Descartar asks for confirmation in the page, not with window.confirm`; `agent text and plan render through the existing Markdown sanitizer`; `Nueva tarea sends one request on a double click`.
- [ ] **Step 3: Run** both files. Expected: FAIL.
- [ ] **Step 4: Implement** with the existing components, tokens and drawer rules. Labels: `Diseño`, `Espera tu respuesta`, `Enviar`, `Ver plan`, `Aprobar plan`, `Reintentar publicación`, `Restaurar plan aprobado`, `Descartar`, `Nueva tarea`.
- [ ] **Step 5: Run** every `crew-ui/*ui*.test.mjs`, `*http*.test.mjs`, `neutral-spanish`, `skins` and `ticket-status`. Expected: PASS.
- [ ] **Step 6: Check in Chrome** through the preview samples in both skins at 1600, 1000 and 390.
- [ ] **Step 7: Commit** `Answer and approve designs from the page`.

### Task 8: Etendo extension, prepared but not activated

**Files:** Create in this worktree's scratch area, not in `etendo-ai/.crew`: proposed `flows.json`, `workflow.json`, `config.json`, `agents/designer.md` and `knowledge/pipeline.md`, plus a unified diff against the current files.

- [ ] **Step 1: Build the proposals** from the spec's "Changes in etendo-ai". Review and QA return to `context` and judge against `issue.md`.
- [ ] **Step 2: Validate** in a temporary copy of the project's configuration: the template resolves, passes `validate` under the strict policy, and every existing template keeps its version hash.
- [ ] **Step 3: Run the whole suite.** Expected: only the four baseline failures.
- [ ] **Step 4: Hand the diff to the owner** with the activation order: integrate Crew, restart the server, then apply the configuration.
