# Implementing a flow: guide for agents

Read this when a person asks you to add a flow to a project, or to make the plan an agent wrote visible there. It gives the steps, what each term means and how to prove the result. [Task flows](flows.md) is the full contract. If the two disagree, `flows.md` wins. Read [good practices](good-practices.md) for what to write in the instructions.

## Choose how the plan is shown

A stage that only says "write a plan first" shows its plan nowhere: it stays inside the conversation, and the next stage gets at most the [last 1000 characters](#what-one-stage-hands-to-the-next) of the answer. An ordinary stage can show its plan, with `"plan": true`. Crew shows a plan in three cases:

| | Factory stage | Design stage | Plan stage |
|---|---|---|---|
| Use it when | A person must approve a code plan before anything is written | The person still has to decide what to build | The flow runs unattended and the plan has to be seen and followed |
| Who writes the plan | The Factory planner, read-only | The `designer` role, after asking questions | The stage's own role |
| Where it is | **Plan de implementación** in the task | **Ver plan** in the task, and a file at `.crew/design/<task>/plan.md` | **Ver plan** in the task, and Crew's copy at `.crew/flows/plans/<task>.md` |
| Who approves | A person, with **Aprobar plan** | A person, on the plan page | Nobody: the flow goes on |
| After the plan | The same stage writes the code, runs the checks and reviews it | The next stage starts with the approved plan | Every later stage receives the whole plan |
| You configure | `"engine": "factory"` and `.crew/factory.json` | `"extends": "design"` | `"plan": true` on one stage |
| Needs | A project that is one Git repository, and `codex` | A person who answers | Nothing else |

If the person only asked to see the plan, use a plan stage: it is the smallest change. Use one of the other two when somebody has to approve it. No MCP tool can approve a plan.

## Before you start

Check these and report what is missing. Do not work around them.

1. `.crew/config.json` exists. Otherwise the project needs `crew init`.
2. The installed Crew has what you need. A project pinned to an old version ignores or refuses newer fields: run `crew status`, and check that the `docs/flows.md` of that installation describes them.
3. Every role you will name has a file in `.crew/agents/<role>.md`. The `designer` role comes with Crew, so it needs none.
4. `.crew/workflow.json`, if present, has every stage as a status and allows the moves between them. Look at `flowPolicy` too: `allowedPaths` must list your exact order of stages.
5. Dagu is on the `PATH` of the Crew server, `crew ui --claude` is running and **Flujos** is not paused. Without that a run stays in `starting`.
6. For a Factory stage: the project folder is the root of a Git repository, and `codex` is signed in.

Read `.crew/flows.json` before you edit it, and add your flow beside the others. Changes apply to new runs only.

## Option A: a Factory stage

Add the flow to `.crew/flows.json`:

```json
{
  "factory": {
    "steps": [
      {"status": "dev", "agent": "developer", "engine": "factory", "instruction": "Deliver the change with its tests. Do not publish."}
    ],
    "after": []
  }
}
```

Then create `.crew/factory.json` with the files Factory may change and the checks the change must pass. Replace the paths and commands with the project's own:

```json
{
  "task": {
    "scope": {
      "allow": ["src/**", "test/**"],
      "protected": ["package.json", "package-lock.json"]
    },
    "checks": [
      ["npm", "ci", "--no-audit", "--no-fund"],
      ["npm", "test"]
    ]
  }
}
```

- `protected` is for the files that define the checks, such as `package.json` and test scripts. The example lets Factory write tests, because the change needs its own. Protect the tests it must not weaken.
- The person approves each plan. Crew sets this itself, so a `workflow.mode` you write here has no effect.
- Each check is a list of words, not a shell line: `&&`, pipes and variables do not work.
- Factory works in a new worktree without installed dependencies. The first check has to install them.
- The worker runs before the checks, so it also starts without dependencies. If it needs them to investigate, say so in the instruction.
- The reviewed change is left uncommitted in the project folder. Factory does not commit, push or merge it.

What the person sees, in order: the proposed files and acceptance criteria, **Plan de implementación**, **Aprobar plan** or **Rechazar**, and then each block with its state, the checks and the review.

An Etendo workspace has several repositories, so its file uses `repositories`, `defaultRepository` and `defaultFlow` instead of one `task`. See [Running a stage with Crew Factory](flows.md#running-a-stage-with-crew-factory).

## Option B: a design stage

```json
{
  "with-design": {"extends": "design"}
}
```

This gives four stages: `design`, `dev`, `review` and `qa`. Shorten or adapt it with `stages` and `steps`:

```json
{
  "with-design": {
    "extends": "design",
    "stages": ["design", "dev", "review"],
    "steps": {
      "dev": {"agent": "developer", "append": "Run the project tests before you finish."}
    }
  }
}
```

`instruction` replaces the standard text and `append` adds to it. The design stage has to come before `dev`, and there can be only one. In a project with an `issues` block in `.crew/config.json`, the flow starts from **Nueva tarea**, because the approved plan is published to the issue. See [Approving a design](flows.md#approving-a-design).

## Option C: a plan stage

A plan stage is an ordinary Claude stage marked `"plan": true`. It writes the plan in its answer, Crew shows it in the task and hands it to every later stage, and nothing waits for a person. This flow plans, builds, reviews and checks the pull request. In `.crew/flows.json`:

```json
{
  "delivery": [
    {"status": "planned", "agent": "planner", "plan": true, "instruction": "Read the request and the code. Plan the files to change, the acceptance criteria, the checks to run and the risks. Change nothing."},
    {"status": "dev", "agent": "developer", "instruction": "Follow the plan on a branch, run only the tests of what you change, commit, push and open the pull request. Do not merge. End with the repository, branch, commit, PR number and what you verified."},
    {"status": "review", "agent": "reviewer", "onRejected": "dev", "instruction": "Review the pull request against the plan and the request. Do not change code. Reject with concrete findings."},
    {"status": "ship", "agent": "shipper", "onRejected": "dev", "maxReturns": 2, "instruction": "Wait for the check named CI on the head of the pull request. Reject if it fails or a valid review thread is open. Do not change code or merge."}
  ]
}
```

`ship` is not one of Crew's default statuses, so `.crew/workflow.json` has to name it. `labels` replaces the default list, so keep in it every status the project uses:

```json
{
  "labels": {"planned": "Planificada", "dev": "En desarrollo", "review": "En revisión", "ship": "Entrega"},
  "flowPolicy": {"agentCommands": ["git", "gh", "npm test"]}
}
```

`planner`, `developer`, `reviewer` and `shipper` each need a file in `.crew/agents/`. `agentCommands` is what lets an unattended stage commit, push and run tests; read [what it permits](flows.md#commands-a-stage-may-run) before you add it.

- At most one stage is the plan stage. It comes before `dev` and before any Factory stage, and takes neither `interactive` nor `engine`.
- Crew tells the stage how to deliver the plan: in its answer, between a line with only `CREW_PLAN_BEGIN` and a line with only `CREW_PLAN_END`, up to 32768 bytes of Markdown. It needs no permission to write files. Ending `OK` without it blocks the stage.
- Later stages receive the whole plan as reference data. When it does not fit their prompt, they are told to read Crew's copy.
- A return to the plan stage replaces the plan. A return to `dev` keeps it.

The full rules are in [a plan stage](flows.md#a-plan-stage).

## What each field means

In `.crew/flows.json`, each stage has:

| Field | Meaning |
|---|---|
| `status` | The stage name, which is also the task status while it runs. Unique in the flow |
| `agent` | The role that does the work: a file in `.crew/agents/` |
| `instruction` | What this stage must do, up to 500 characters. The agent reads it. It is never run as a command |
| `model` | The model for this stage. Without it, the model chosen at launch. Not with `engine` |
| `engine` | `"factory"` hands the stage to Crew Factory. `"local"` runs a [command of the project](flows.md#running-a-stage-without-a-model). Without it, a Claude session does the work |
| `fallback` | `true` on an `"engine": "local"` stage hands the cases its command [cannot decide](flows.md#using-a-model-only-when-the-command-cannot-decide) (exit 4) to the agent |
| `interactive` | `true` lets the stage ask a person and offer a plan. Not with `engine` |
| `plan` | `true` makes this the [plan stage](#option-c-a-plan-stage). One per flow, before `dev`. Not with `interactive` or `engine` |
| `onRejected` | The earlier stage that receives a rejection. Without it, a rejection stops the flow |
| `maxReturns` | How many times that return may happen in the whole run: 1 to 3, default 1 |
| `smallFixes` | With `onRejected`: after the return limit, one last round for at most this many declared lint or static-analysis findings, 1 to 5. Off by default. See [flows](flows.md#one-last-round-for-small-findings) |
| `retryable` | `false` removes the manual retry of a blocked stage |

Beside the stages, `after` lists the roles that analyze the run once it completes. `[]` means none; leaving it out runs the two defaults.

In `.crew/factory.json`, inside `task`:

| Field | Meaning |
|---|---|
| `scope.allow` | The only files Factory may change |
| `scope.deny` | Files excluded from `allow` |
| `scope.protected` | Required, with at least one entry. Files it must never change, even if `allow` matches them |
| `checks` | Commands that must pass, in order |
| `context` | Extra reference text for the agents |
| `workflow.maxAttempts` | How many times a worker may be launched |
| `workflow.flow` | Your own route inside the Factory stage: `plan`, `work`, `checks` and `review` steps |

**There are two levels, and they are easy to confuse.** `.crew/flows.json` orders the stages of the task. `workflow.flow` orders the steps inside one Factory stage. Most projects need only the first.

Use these words with the person:

| Term | Meaning |
|---|---|
| Flow | The saved list of stages |
| Run | One task going through a flow. It keeps the flow it started with |
| Attempt | One try at a stage |
| Checkpoint | The point where Dagu holds the run until Crew confirms the stage |
| Evidence | The facts a stage hands over, such as a commit or a test result |

## How a stage ends

An ordinary stage finishes its output with exactly one of these lines:

| Line | Effect |
|---|---|
| `CREW_RESULT: OK` | Go to the next stage |
| `CREW_RESULT: REJECTED` | Return to `onRejected`, with concrete findings in the text |
| `CREW_RESULT: BLOCKED` | Stop and tell the person what is missing |

Without `flowPolicy.strict`, an answer given twice, such as after a background command ends, is accepted when every one of those lines is the same and the last one closes the output; what follows the one before is then the report. Different lines, one that does not close the output, or none block the stage.

A Claude stage is also told to submit its result with the [result tool](flows.md#the-result-tool-and-block-codes), which refuses an invalid one while the session can still correct it.

A plan stage that ends `OK` also gives its plan, between the lines `CREW_PLAN_BEGIN` and `CREW_PLAN_END`, before those last lines.

A stage can also [wait for a GitHub check](flows.md#waiting-for-a-pull-request-check). With `flowPolicy.strict`, a `CREW_EVIDENCE:` line with the required fields goes right before `OK` or `REJECTED`. A Factory stage writes its own ending.

**Strict projects:** Factory can supply `summary` and `tests`, but not a `commit`, because it does not commit. A project that requires `commit` in `dev` blocks the Factory stage. Tell the person and let them choose: use a design stage, or change their policy.

## What one stage hands to the next

Each stage starts a new conversation. Besides the request, its instruction and the plan of a plan stage, it gets the **last 1000 characters** of the previous stage's answer, without the result line. It can get fewer: the whole prompt has at most 4000 bytes, and the start of the handoff is cut to fit. The text between the plan lines is not part of it. In a strict project the handoff is the `summary` of the evidence instead.

So put what the next stage needs at the end of the answer, and say so in the instruction: the repository and checkout, branch, commit, pull request, what was verified and what is left. A rejecting stage ends with its findings, shortest and most concrete. Long material belongs in the plan, in the pull request or in a file that the handoff names.

## A workspace with several repositories

Factory cannot be used when the project folder holds several repositories: it works on one Git repository, and a stage blocks unless the project folder is its root. The exception is an Etendo workspace, whose `.crew/factory.json` lists them in `repositories`. A plan stage works in any layout.

Crew does not choose a repository for an ordinary stage, so the request has to name both the repository and the local checkout, for example `Repository my-org/api, checkout repos/api. Work there with git -C.` Ask the plan to repeat them, and each stage to end with them. Put the checkouts inside the project folder: the file tools of an unattended stage do not edit outside the folder it starts in.

## Flows the autopilot drives

The [autopilot](autopilot.md) starts the flow named in its `flow` setting, `delivery` by default, and every stage gets the same request, which asks for a pull request that is ready to merge. The instructions are what tell the stages apart.

- **The writing stage is the one whose status is `dev`.** Crew knows it by that name: the plan and design stages must come before it, and a later stage is not expected to push. Give the stage that changes code that status. The board column in `statuses.dev` is a different setting.
- **Say in `dev` what it pushes and opens.** The request asks for a pull request, while every stage is also told not to merge or publish.
- **Give `review` and `ship` an `onRejected`.** Without it a rejection stops the flow. The autopilot then retries the same stage over unchanged work and, if it rejects again, discards the flow and starts over. With it, the findings go back to `dev`.
- **Wait for CI after `dev`.** Put `CREW_WAIT_CI` in the instruction of a later stage, such as `ship`: the pull request exists by then, and a failed check is rejected back to `dev`. Crew accepts a wait in any ordinary stage, so this is advice and nothing enforces it. A flow that waits holds no agent, so the autopilot takes another task.

The stages run unattended, so `flowPolicy.agentCommands` has to list the commands they need. An `interactive` stage or a Factory stage stops to wait for a person; a plan stage does not.

## Check it, then start it

1. Check that both files are valid JSON.
2. For a Factory stage, run `crew-factory flow check .crew/factory.json`. It validates the file and shows the route, creates nothing and calls no model. In an Etendo workspace, which has a policy per repository, start with the smallest ticket instead.
3. Confirm that the flow is listed under **Flujos** in the page, or with the `crew_flows` tool.
4. Ask the person before starting a run: it uses model quota and can change files.
5. Start it with a new task key, such as `app-42`, and a request of up to 1800 bytes: the operator's `crew_start_flow`, or the same tool of [`crew mcp`](mcp-client.md) if Crew did not launch you. An Etendo ticket uses `crew start ETP-1234 --repo <name> --flow <flow> --prompt "..."`.
6. Open the task and confirm that the plan is on screen. Only then say that it works.

Write the request so that a planner who knows nothing else can act on it: the problem, the evidence, what must be true at the end and what is out of scope.

## If the plan does not appear

| What you see | Cause and next step |
|---|---|
| `starting` that does not change | The scheduler or Dagu is not running |
| `queued` | Another agent is using the capacity. Wait |
| Running, with no plan yet | Factory defines the scope first and then plans. Look at the current block |
| The flow has ordinary stages and none has `plan: true` | None of them shows a plan. Mark one, or use option A or B |
| Blocked: the plan stage ended without a plan | The answer had no `CREW_PLAN_BEGIN` and `CREW_PLAN_END` lines. Retry, and check the role does not override them |
| Blocked: the copy of the plan is missing or changed | Somebody edited `.crew/flows/plans/`. A retry writes it again from the flow record |
| Blocked: `Falta .crew/factory.json` | The file is missing, invalid, or has no `task` |
| Blocked: the project must be the root of a repository | Factory cannot work from a subfolder |
| Blocked: `No changes to review` | The worker changed nothing and did not declare, with evidence, that nothing was needed. The block shows its last message: something was probably missing |
| **Por aprobar** with **Aceptar y cerrar** | The worker declares that the requirement needs no change. Check its evidence, then accept it or send it back with a comment |
| `Stage sequence not permitted` | `flowPolicy.allowedPaths` does not list your order of stages |
| `Task or session already reserved` | The key was used. Use another one, or let a person discard the blocked run |

Read the reason before anything else. Do not start a second run to get past a blocked one, and do not edit files under `.crew/flows/`.

## What needs a person

Approving or rejecting a plan, discarding a run, retrying a blocked stage, [stopping a flow and relaunching it](flows.md#stopping-and-relaunching-a-flow), merging, publishing, widening `scope` and relaxing `flowPolicy`. Prepare the change, explain it in one or two sentences and ask.
