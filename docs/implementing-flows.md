# Implementing a flow: guide for agents

Read this when a person asks you to add a flow to a project, or to make the plan an agent wrote visible there. It gives the steps, what each term means and how to prove the result. [Task flows](flows.md) is the full contract. If the two disagree, `flows.md` wins.

## Choose how the plan is shown

A stage that only says "write a plan first" shows its plan nowhere special: it stays inside the conversation. Crew shows a plan, and asks a person to approve it, in two cases:

| | Factory stage | Design stage |
|---|---|---|
| Use it when | The request is clear and the plan is about code | The person still has to decide what to build |
| Who writes the plan | The Factory planner, read-only | The `designer` role, after asking questions |
| Where it is | **Plan de implementación** in the task | **Ver plan** in the task, and a file at `.crew/design/<task>/plan.md` |
| Who approves | A person, with **Aprobar plan** | A person, on the plan page |
| After approval | The same stage writes the code, runs the checks and reviews it | The next stage starts with the approved plan |
| You configure | `"engine": "factory"` and `.crew/factory.json` | `"extends": "design"` |

If the person only asked to see the plan, use a Factory stage: it is the smaller change. You cannot approve a plan in either case, and no MCP tool can.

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

## What each field means

In `.crew/flows.json`, each stage has:

| Field | Meaning |
|---|---|
| `status` | The stage name, which is also the task status while it runs. Unique in the flow |
| `agent` | The role that does the work: a file in `.crew/agents/` |
| `instruction` | What this stage must do, up to 500 characters. The agent reads it. It is never run as a command |
| `model` | The model for this stage. Without it, the model chosen at launch. Not with `engine` |
| `engine` | `"factory"` hands the stage to Crew Factory. Without it, a Claude session does the work |
| `interactive` | `true` lets the stage ask a person and offer a plan. Not with `engine` |
| `onRejected` | The earlier stage that receives a rejection. Without it, a rejection stops the flow |
| `maxReturns` | How many times that return may happen in the whole run: 1 to 3, default 1 |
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

A stage can also [wait for a GitHub check](flows.md#waiting-for-a-pull-request-check). With `flowPolicy.strict`, a `CREW_EVIDENCE:` line with the required fields goes right before `OK` or `REJECTED`. A Factory stage writes its own ending.

**Strict projects:** Factory can supply `summary` and `tests`, but not a `commit`, because it does not commit. A project that requires `commit` in `dev` blocks the Factory stage. Tell the person and let them choose: use a design stage, or change their policy.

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
| The flow has ordinary stages only | None of them shows a plan. Use option A or B |
| Blocked: `Falta .crew/factory.json` | The file is missing, invalid, or has no `task` |
| Blocked: the project must be the root of a repository | Factory cannot work from a subfolder |
| Blocked: `No changes to review` | The worker changed nothing. Read its last message: the requirement may already be met, or something was missing |
| `Stage sequence not permitted` | `flowPolicy.allowedPaths` does not list your order of stages |
| `Task or session already reserved` | The key was used. Use another one, or let a person discard the blocked run |

Read the reason before anything else. Do not start a second run to get past a blocked one, and do not edit files under `.crew/flows/`.

## What needs a person

Approving or rejecting a plan, discarding a run, retrying a blocked stage, merging, publishing, widening `scope` and relaxing `flowPolicy`. Prepare the change, explain it in one or two sentences and ask.
