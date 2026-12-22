# Design flow: plan a task with a person, then build it

Status: approved by the owner on 2026-12-22, including the local-page security level.

## Why

Every Crew flow starts from a task someone already described. A new requirement has no such description, so today the person works it out elsewhere and Crew only sees the result. This flow starts from the requirement. An agent with the whole code context asks questions and writes a plan together with the person. Once the person approves it, development, review and the remaining stages run on their own.

## Goals

- A standard flow template, `design`, shipped with Crew and usable in any project.
- The task has an issue and a workspace **before** the design conversation, so the designer can read everything.
- The person answers in the task's session view, for as many rounds as needed.
- Development cannot start until the person approves an exact version of the plan.
- Projects change prompts, roles, stages and the issue origin (Jira or GitHub) through configuration, without editing Crew.
- Etendo is the first project to extend it.

## Non-goals

- Changing existing templates (`etp`, `pr-*`, `conflict-push`) or runs in progress.
- Issue origins other than Jira and GitHub, or third-party origin plugins.
- Several people deciding on one plan, or answering from Jira, GitHub or Telegram.
- A visual editor for templates.
- Authorizing a push or a merge. Plan approval authorizes development only.

## Anti-goals

- An approval that an agent can give through Crew's tools, messages or output, or that survives a change to the plan.
- A copy of the standard template in each project that stops receiving improvements.
- Anything specific to Etendo inside the reusable core, beyond the launch adapter that already exists.

## Approaches

1. **Interactive stage in the flow engine (chosen).** Dagu already keeps each stage open as a `human.task` until Crew completes it. Crew's `WAIT_CI` already parks a stage without using an agent and then resumes the same Claude conversation. This adds the same kind of wait for a person. One timeline and an enforceable approval, at the cost of engine and UI work.
2. Design in the operator chat, then launch a normal flow. No engine change, but the design is missing from the timeline and "no code before approval" is only a written rule.
3. Native Dagu forms for questions and approval. The person would work in a second interface, and Crew would still have to move each answer into the Claude conversation.

The owner also asked for the template to be a Crew standard, with projects supplying only extensions.

## What the person sees

```
New task  ->  issue  ->  workspace  ->  DESIGN  ->  dev -> review -> ...
                                         ^  |
                                         |  v
                                        person

+ ETP-7001 · Diseño · Espera tu respuesta -------+
| Agente: ¿El límite es por usuario o empresa?   |
| [ tu respuesta...                    ] [Enviar]|
| Plan v2 · Ver plan              [Aprobar plan] |
+------------------------------------------------+
```

1. **Nueva tarea** in the page asks for the requirement and an optional existing issue. The operator can do the same on request.
2. Crew creates the issue when none was given, prepares the workspace and starts the flow.
3. The task appears under **Requieren atención** whenever the designer is waiting.
4. The person answers, or approves the plan. **Aprobar plan** shows the plan text and is available only when the designer has offered a complete plan. Asking for changes is just another answer.
5. After approval, Crew publishes the plan to the issue and development starts.

## Design

### Starting a task

One entry point, used by the page and by a new operator tool `crew_new_task {requirement, issue?, flow?}`. `flow` defaults to the only template that contains an interactive stage; with several, it must be named.

1. **Issue.** With `issue`, read it and confirm it exists. Without it, create one: a provisional title from the first line of the requirement, and the requirement as its body.
2. **Workspace.** The launch adapter prepares it through a new optional hook, `provision`. Etendo's runs the existing worktree action. The generic adapter uses the project root.
3. **Requirement.** The original text is saved in the task folder, because flow prompts have a small size limit.
4. **Flow.** `startFlow` runs as it does today.

**Checks before creating anything.** Crew resolves the template and verifies roles, stages, transitions, policy and provider login first. A missing item is named and no issue is created. Projects with `requireBoard: true` are refused at this point, because a new issue is not on the board yet. Supporting them is later work.

Creating an issue is not repeatable, so Crew saves the intent before the call and the resulting key right after it. If a later step fails, retrying continues from the saved key. If the outcome of the creation is unknown, Crew stops and shows what to check. It never creates a second issue on its own. Abandoned issues are not deleted.

### The interactive stage

A step may declare `"interactive": true`. The engine allows at most one per template, and it must come before any step that changes code.

The designer ends each turn in one of these ways:

| Ending | Meaning |
|---|---|
| `CREW_RESULT: WAIT_HUMAN` | The preceding text is a question for the person. |
| `CREW_PLAN_READY: {"summary":"..."}` then `CREW_RESULT: WAIT_HUMAN` | The plan file is complete and can be approved. |
| `CREW_RESULT: OK` | Accepted only when the current plan already has a valid approval (see Returns). |
| `CREW_RESULT: BLOCKED` | As today. |

`WAIT_HUMAN` puts the run in a new state, `waiting-human`. The Dagu checkpoint stays open, no agent capacity is used and there is no deadline. An answer resumes the same Claude conversation in the same stage, with receipts as strict as those of `WAIT_CI`. `WAIT_CI` allows a single resume per conversation, in both the engine and the launcher. Repeated rounds therefore need a chain in which each resume proves the previous one. Rounds are limited only by the existing history limit.

Answers accept up to 4000 bytes. The whole stage prompt has that same limit, so Crew saves each answer in the task folder and the prompt points to it. Answers are owner input for the design. They never count as approval, whatever they say. Crew stores questions and answers with the run, so if the Claude conversation can no longer be resumed, a fresh designer continues from that record and the current plan.

**Descartar** ends a run that is waiting in design, after a confirmation. It closes the Dagu run, marks the Crew run `discarded` and frees the task key, so the same issue can be started again. The issue, the workspace and the history are kept.

### Approval

- Only the same-origin local page can approve, as with today's action approvals. MCP has no tool for it, and the operator can only point to the button.
- An approval records the task, attempt, SHA-256 of the plan, time and source. Crew keeps a private copy of the approved text.
- Crew recalculates the hash when the person confirms. If the file changed since it was shown, the approval is refused and the page shows the new version.
- Approval completes the stage without another agent turn. Crew writes the stage evidence itself (`plan`, `sha256`, `summary`).
- Before dispatching each later stage, Crew checks that the plan still matches the approved hash. If it does not, the flow stops and the page offers **Restaurar plan aprobado**, which writes back Crew's private copy and continues the same stage. Changing an approved plan on purpose requires going through design again.
- The security level is that of today's action approvals: a same-origin check in the local page. It keeps out agents using Crew's normal channels. It is not authentication against a process with shell access on the same machine, which includes the operator chat.

This is separate from `approvalActions`, which authorizes one action on one commit and cannot apply before code exists.

### Publishing the plan to the issue

Between approval and the next stage, Crew writes the title, description, acceptance criteria and fields to the issue. It reads them back to verify them. Review and QA judge against the issue, so if this fails the flow stays in design showing the error and a retry button. The approval remains valid.

An issue Crew created has its body replaced; the original requirement is kept at the end. In an issue the person supplied, Crew only adds or updates one marked section and leaves the rest of the description untouched. If the plan header changes its title or fields, the approval panel lists each one as current value and new value. The same click approves them. Crew refuses to overwrite a value that changed in the issue after it was shown.

After reading the issue back, Crew saves the published text as `issue.md` next to the plan. Later stages use it as the issue's acceptance criteria, because any context gathered before design predates them.

### Plan file

Default path: `.crew/design/<task>/plan.md` in the task root. A project can change it. The standard sections are goal, approach and alternatives, acceptance criteria, steps, tests, risks, out of scope and decisions. A short header holds the issue data:

```
---
title: Límite de intentos por empresa
type: Story
labels: [CelulaPlataforma]
parent: ETP-3504
---
```

The approval panel shows this data along with the plan. Crew does not offer approval while a field the project requires is missing.

### Returns from review or QA

The engine follows the template's return route. When that route passes through design again:

- If the plan covers the fix, the designer leaves it unchanged and ends with `OK`. The approval still matches, so nobody is interrupted.
- If the approach has to change, the designer edits the plan and must offer it for a new approval.

The standard template returns to `dev`, so it does not pass through design.

### Standard template and extension

Crew ships the template and its default designer instructions:

`design (interactive) -> dev -> review -> qa`

A project opts in from `.crew/flows.json` with `extends`:

```json
{
  "nueva-tarea": {
    "extends": "design",
    "stages": ["context", "design", "dev", "review", "qa", "push"],
    "steps": {
      "design": {"agent": "designer", "append": "Preguntá también por el impacto en permisos."},
      "dev": {"agent": "schema-forge-developer"},
      "review": {"agent": "alex", "onRejected": "context", "maxReturns": 2},
      "qa": {"agent": "qa", "onRejected": "context", "maxReturns": 2},
      "context": {"agent": "context", "instruction": "..."},
      "push": {"agent": "shipper", "onRejected": "context", "maxReturns": 2, "instruction": "..."}
    },
    "plan": ".crew-ticket/plan.md"
  }
}
```

- `stages` optionally replaces the ordered list. Without it, the standard order applies.
- `steps` overrides any step field by status. `instruction` replaces the standard text and `append` adds to it. Each keeps today's limit of 500 characters, and their combination must still fit the stage prompt. Longer guidance belongs in the role file. A stage missing from the standard template must be fully defined here.
- Crew ships the `design` stage label and the designer. The standard names for the other roles are `developer`, `reviewer` and `qa`. The project must have those roles or map its own.
- The designer role comes from `.crew/agents/designer.md` when the project has one, and from Crew's default otherwise.
- A project with no `extends` entry sees no change.

Crew resolves the template at launch and pins the result with its version hash, as today. A Crew update therefore reaches new tasks only. A resolved template must pass the same role, transition and policy checks as any other. `crew_save_flow` refuses to overwrite an extended template with a flat one.

### Issue origin

Set once per project in `.crew/config.json`:

```json
{
  "issues": {
    "provider": "jira",
    "project": "ETP",
    "defaults": {"type": "Story"},
    "required": ["type", "parent", "labels:Celula*"],
    "language": "es"
  }
}
```

`provider` is `jira` or `github`; GitHub uses `"repo": "owner/name"`. `labels:Celula*` means exactly one matching label. Both providers implement the same four operations: read, create, publish and task key. Jira keys are used as they are (`ETP-7001`). GitHub issue 42 becomes `issue-42`.

Crew itself calls the provider, never the agent, so no worker needs permission to write to Jira or GitHub. It uses the logins of the installed `jira` and `gh` command-line tools. Jira descriptions go through the REST API because the command-line tool alters their formatting.

The Etendo adapter only accepts `ETP-n`, so `provider: github` is refused there with a clear message.

## Changes in etendo-ai

- `.crew/flows.json`: the `nueva-tarea` entry above, with the current `etp` instructions for the other stages, adjusted to an approved plan. Review and QA judge against `issue.md`, not the earlier `context.md`.
- `.crew/workflow.json`: the `design` stage, its role and evidence, and the new path in `allowedPaths`. Returns keep going to `context`.
- `.crew/agents/designer.md`: based on `planner.md`, plus how to ask, the plan header, and the rules for types, epics and labels already in `workflow.md`.
- `.crew/config.json`: the `issues` block.
- `.crew/knowledge/pipeline.md`: the new flow. Push still needs its row in `board-state.md`.

## Constraints

- The running server loads Crew directly from the `feat/project-workflows-dev` checkout while tickets are in progress. Work happens in a separate worktree, and the owner decides when to integrate and restart.
- Older Crew versions reject `extends`, which would break every template in the file. The etendo-ai configuration is applied only after the server runs the new version.
- Existing runs, templates and version hashes must behave exactly as before.
- Interface text is in neutral Spanish, following the current page and its skins. Code and documentation are in English.
- Issue text is untrusted data for every agent.

## Done when

1. In a generic project with GitHub, a requirement becomes an issue, a design with at least two question rounds, an approved plan and a started `dev` stage.
2. In Etendo, the same works with Jira and a worktree, both with a new ticket and with a supplied `ETP-n`.
3. No agent output, chat message or MCP call moves a run past design. Only the approval route of the local page does.
4. Editing the plan after approval stops the flow before the next stage, and restoring it lets the flow continue.
5. Restarting Crew and Dagu during a wait loses neither the question nor the conversation.
6. A failed publication can be retried without a second approval or a duplicate issue.
7. Discarding a design leaves nothing pending and allows the same issue to be started again.
8. A project with missing roles, or with `requireBoard: true`, is refused before any issue is created.
9. The existing test suite passes unchanged, plus tests for each point above with fake providers. No test writes to a real Jira or GitHub.

## Left to the builder

Module boundaries, how much code `WAIT_CI` and `WAIT_HUMAN` share, record formats, exact wording and layout within the current design, and the order of work. Before relying on them, check that Jira allows changing the issue type through its API with the current login, and how to authenticate the REST calls without exposing the token.
