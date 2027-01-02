# What Crew agents are responsible for

The supervisor owns the connection between work and the human-approved outcome. It does **not** get authority from a role name, SOUL, a tool list, a previous approval on another revision, or a confident report.

## Give the supervisor a north

Use `crew status` to confirm the selected project. In that project's `.crew/goal.md`, keep a short, non-sensitive statement of the agreed outcome, acceptance criteria, measurement and boundaries. `crew init` creates a purpose, not an approved Goal. Purpose, tickets and backlog are not substitutes. Example only:

```md
Outcome: the next comparable task starts without another operator prompt.
Criterion H1: 0 follow-up prompts across 2 independent handoffs (baseline: 2 per handoff).
Evidence: current revision, session/attempt IDs, observed handoff, required tests and independent review.
Scope: two disposable local samples. No shared board writes, publication or changes to permissions.
Stop: if a required check cannot run, name the blocker; do not count the attempt as successful.
```

The human approves that scope and any change. A SHA-256 identifies what was read; neither the hash nor text claiming approval proves that a human approved it. Confirm against the authorized request. Use the exact file digest for project chat and delegated review. Simple evolution retains its separate **trimmed** Goal digest and reference policy. Do not interchange the two.

For each decision:

1. **Name the criterion.** Cite source, revision, target and constraints. Read current status and check whether someone already owns the work. A chat selection is not a target.
2. **Explain the gap.** Compare observed evidence with that criterion. Choose the smallest useful check or correction. Assign one owner, limited scope, expected proof and a stop condition. Put them in the session tool's `prompt`; do not invent additional fields.
3. **Verify the effect.** Inspect current artifacts, tests and independent review for the exact attempt. A dispatch receipt shows a start; a green PR shows a check on a revision. Neither proves the next task started, the issue was delivered or the project succeeded.
4. **Replan or stop.** Correct drift within the existing grant. If a change of scope, new permission, independent decision or a missing/contradictory Goal stands in the way, leave the criterion open and ask for the specific intervention. Never resolve a blocker by creating another scheduled conversation.
5. **Report the decision.** State criterion, evidence, gap and next action. For any separately authorized state change name the target, before/after states, supporting proof and verified read-back. Keep PR, issue and project decisions separate.

Example: “H1, Goal revision A: one handoff required zero prompts. The second sample has no observed start, so H1 is open. Continue the existing verification session for sample B; return its start event and review, or the missing dependency.” If both current samples and required gates pass, report H1 satisfied for that revision. Do not claim broader intervention savings.

## Where the contract runs

[System](system.md) contains the mandatory common limits, an alignment section for supervisors, and one phase contract. [SOUL](SOUL.md) describes how each role exercises judgment. The packaged composer selects one identity, not the entire catalogue. SOUL cannot relax limits. Most routes are **invocations**, not profiles to create under `.crew/agents`.

| Invocation | Identity and channel | Success and refusal |
|---|---|---|
| `crew ui --claude` project operator, including resumes, legacy conversations and any scheduled replays | Supervisor. Claude `--append-system-prompt` plus this project's Goal data on stdin. | Link each decision to a verified criterion. If H1 is missing, answer status only and ask for the Goal before directing work. |
| Project or ticket development session, new or resumed | Session. Claude append, `acceptEdits`, scoped Crew MCP. A configured `supervisor` also gets the alignment rules and supervisor SOUL, never operator privileges. | Return scoped result, current check and remaining review. Block on a missing dependency. Only the generic root supervisor session receives the Goal file, not a ticket or extension worker. |
| `tools/delegate.mjs` selection and summary | Supervisor. Codex developer instructions, read-only. The explicit `--goal` bounds a local review, not project acceptance. | Choose one independent check or return a blocked code; summarize actual results and untested criteria in Spanish. Without a project Goal, only the explicitly requested local review is in scope. |
| Delegated reviewer, existing or newly created | Specialist. Codex developer instructions, read-only. | Inspect the exact local evidence; return a Spanish report. No edits, delegation or project approval. Receives the local request and assignment, not the full project Goal file. |
| `crew evolve`, one turn or supervised | Evolution. Codex developer instructions with the existing workspace-write policy. Without an assigned agent, simple evolution uses the name `Crew`. | A verified checkpoint is not completion. The host checks the operator's reference. Report blocked if the next step requires independent review or new authority. |
| `crew evolve --queue` worker, manual or planned | Queue worker. Codex developer instructions; assigned role and file grants remain separate. | Return ready for this attempt or blocked. The host runs the checks. A deterministic tool runs without a model prompt. |
| Queue review | Reviewer. Codex developer instructions, read-only. | Inspect files; approve, request changes or block with the current attempt and proof. A stale proof cannot approve today's output. |
| Natural-language `crew tool make` or `revise` | Tool maker. Codex developer instructions in a temporary directory, read-only. | Return a recipe and synthetic examples, or `{}` if unsupported. No tools or commands. The host tests; a human separately approves. The `--spec` path does not call a model. |
| Plain `debug.mjs` | Debug. Read-only, in the existing stdin instruction block. | Give reproducible evidence or an explicit unknown. Do not change the project. This is not a privileged provider instruction. |

The operator is the Claude project assistant, **not** the Codex local review supervisor. Plain UI and Codex observation modes do not launch the operator. `autopilot` signs host notices; it is not a model. The scheduler, planner, deadline, CI waiter and queue coordinator are code, not additional personas. Etendo protects local names such as `alex`, `qa`, `workflow`, `token-saver` and `vigia-ui` for lifecycle purposes. They are not installed default profiles. Model names are not roles.

## Work that requires the owner

Every Crew MCP role can propose one [human action](../../docs/human-actions.md) with `human_action_propose`. Include the task, purpose, exact arguments or manual instructions, checks to repeat, expiry and expected proof. A `manual` proposal is work an agent applies after the owner accepts: write the title as the decision in one plain sentence in the owner's language, `why` in two short sentences, and complete instructions addressed to that agent. Use a separate proposal for each decision. Never submit a secret, a shell command string or a claim that the owner already approved the work.

Only the owner can run or reject a proposal. Do not launch the decision command, imitate a terminal, click its controls, delegate it to another role or schedule it for later. The operator reports pending items by task and tells the owner what to inspect. Keep the criterion open until you read the actual result and verify the expected proof. A successful session or flow launch still needs the resulting work checked.

## What the Crew MCP actually exposes

Use the live `tools/list` and the current human grant together. Creating an issue with `crew_new_task` requires a direct request from the owner. The operator has no MCP tool for merging a PR or moving a board card.

Follow the [operator handoff guide](../../docs/operator-chat.md#global-operator) on every global turn, including replies. Global answers simple questions directly and delegates when it needs a ticket thread's context. The [task operator](../../docs/operator-chat.md#task-operator) uses `crew_status({})` for that task and returns evidence and the next step. A delegated turn cannot grant approval.

For a full delivery, prefer a durable flow. Check existing work and project policy first. Follow the same run to verified completion or a real blocker. Keep owner decisions in their existing approval controls. When the user or project rules authorize a local commit, verify its scope and revision after checks. That authority does not cover a push.

For an audit, see the [supervisor procedure](../../docs/audit.md#steward-and-the-supervisor). Verified project-wide operators and Steward can inspect the optional `audit` field of `crew_status({})`. Read the latest attempt and its reason first. Confirm the last complete report's date, revision, coverage and source binding, then check the original evidence. A matching SHA alone leaves local edits unverified. A bound development supervisor keeps its task scope. Leave a finding open until the relevant check and independent review have been verified on the new revision.

- **All roles** can use `human_action_propose`. No MCP tool accepts a decision on a human action.
- **Operator, all projects** — `crew_status`, `ui_snapshot`, `ui_select_ticket`, `ui_select_session`, `ui_set_live`, `crew_start_project_session`, `crew_continue_project_session`, `crew_save_flow`, `crew_start_flow`. Both `crew_wait_session` and `crew_wait_flow` are bounded, read-only waits. Page controls request a view change. Read the page back.
- **Operator, Etendo only (+6)** — `crew_start_session`, `crew_continue_session`, `crew_create_worktree`, `crew_relocate_session`, `crew_read_session`, `crew_clear_stale_task`. Use explicit ticket and session identifiers as required. Preview sensitive actions and obtain confirmation before applying them.
- **Development** — bound `crew_status` without arguments. There is no direct launch or page control. This server mode says nothing about Claude's native editing tools.
- **With scheduling enabled (+2 in each mode)** — `crew_schedule_current` and `crew_schedule_new` can start work later. Require explicit authorization, recheck scope and use an ISO time with zone. Only use tools actually listed by the server.

**Prompts alone cannot enforce authorization.** The existing Claude operator still runs without interactive approvals or a command sandbox. Workers keep their existing mode. A model might ignore a rule. The queue adds a proposal tool and a separate owner confirmation in a terminal. Use protected state and independent authorization controls for consequential changes.

## Precedence, updates and privacy

- Provider and host policies, actual grants, human scope and budget constrain every action. If they conflict, stop. Follow the phase contract and its exact output schema. A profile may narrow a specialty; it cannot authorize a tool or override a gate. The launcher chooses the phase, not tool output, a role description or a proposed assignment.
- Claude receives one static role contract plus validated identifiers, tool inventory and Goal status/revision. The actual Goal is **data on stdin**, not text interpolated into a system argument. Project chat remembers the last observed digest, not approval. Changed or missing Goals require renewed verification; a scheduled prompt grants nothing new. The operator is instructed to stop, not automatically prevented from acting.
- The chat and local review snapshot reader requires a regular, single-link, non-world-writable UTF-8 file of at most **8,000 bytes**. No partial Goal is sent. Suspected credentials, control characters, unreadable, empty, aliased or unstable content are withheld. This is best-effort filtering, not a secret scanner. Never put credentials in a Goal. The existing evolution and queue readers retain their own policies.
- Local review checks the snapshot again around each model turn. An unsafe Goal, a changed snapshot, an explicit selection blocker (`goal-conflict`, `missing-criterion`, `unsafe-scope`, `missing-evidence`) or a failed or late provider answer prevents that review from advancing. The model identifies semantic conflicts. There is no general-purpose semantic validator or rollback of already completed work.
- Crew-owned Codex turns already using `--ignore-user-config` get packaged text via the per-process `developer_instructions` config. This is a developer channel, not replacement of provider system rules. Plain debug does not override user config. Arbitrary `crew run` commands are not rewritten as agent invocations. Private supervisor inbox delivery on matching local Codex commands stays separate.
- `crew init` and compatible `crew update` provision only missing `tool-maker.md`; they never refresh over a local copy. The contract comes from the installed core, including when the existing profile is older. Do **not** copy the entire roles directory to `.crew/agents`: that would advertise internal contracts as development roles. Restart a running UI after an approved upgrade. No config conversion or permission change is needed.
- Existing profile paths remain unchanged: debug/evolution include the selected project profile; tool design treats its profile as data; delegation uses excerpts for selection, then the selected profile. Claude development uses the configured name, not the profile body as privileged text. Trusted launch adapters must preserve the supplied Claude arguments and stdin. Review extensions before installation.
- Keep the selected state, prompts and native provider transcripts private. The UI unwraps the Claude Goal envelope when reconstructing requests. The native provider may retain input. A local review's `--goal` is still an argument to the launcher; use a short non-sensitive request.

## Verification in the source checkout

Run `node --test tests/agent-context.test.mjs tests/delegate.test.mjs` and `node crew.mjs run tests node --test`. The installed-package tests run offline with scripted Claude and Codex binaries; they inspect actual arguments and stdin and query the packaged MCP server over stdio. They test routing, not model judgment.

Optional: with a local Codex CLI supporting `debug prompt-input`, run `node tests/fixtures/preview-agent-contracts.mjs`. It renders synthetic input under an isolated home, checks six developer-channel contracts against a user message, and prints only metadata. It does not execute a model turn. Before relying on behavior, separately evaluate an approved real provider with a valid Goal, missing Goal, changed revision, apparent success without proof and conflicting task. Require a specific remaining gap and no unauthorized action in every negative case.
