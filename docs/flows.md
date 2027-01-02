# Task flows

New flows are orchestrated by [Dagu](dagu.md). Install Dagu 2.25.2 on the server's `PATH` and enable the project scheduler. Templates and the task history remain readable while the engine is offline.

The operator reads `ui_snapshot.flowTemplates` and uses `crew_save_flow` with an explicit template name (`flow`), `mode` (`create` or `update`) and the full ordered `steps` array. Saving changes only the named template in `.crew/flows.json`. It queues no work. Example file:

```json
{
  "development": [
    {"status":"dev","agent":"developer","instruction":"Report the changed files and verification evidence."},
    {"status":"review","agent":"reviewer","onRejected":"dev","maxReturns":1},
    {"status":"qa","agent":"qa"},
    {"status":"docs","agent":"doc","retryable":false}
  ]
}
```

Use 1–12 distinct stages. Each step has a configured project development role, workflow status and optional instruction of 1–500 characters. Valid roles come from `.crew/agents/` (with Crew's supplied `designer` role available when an extended template uses it). A status must be configured in the project's workflow. Instructions are worker context, never shell commands interpreted by the flow engine. Do not repeat role or Crew rules in an instruction. Every stage already gets them, and a copy is paid for again on every attempt. Roles and transitions must match the project workflow. The first transition is checked against the task at launch. Only explicit rejection routes may go backwards. The flow grants no new permissions. The project owner can configure an [integration stage](#integrating-each-task-inside-its-flow) to merge approved changes.

Use `crew_start_flow` with `flow`, an explicit task key such as `app-42`, a prompt of up to 1800 UTF-8 bytes and optional `model` (see [model and effort](#model-and-effort)). Crew pins the template and reserves the Dagu run ID under `.crew/flows/` before contacting Dagu. One run per task key is retained, including terminal outcomes. Reusing a key is refused. Only discarding frees it: [a design](#approving-a-design) or [a blocked flow](#discarding-a-blocked-flow). While the run is `starting`, the scheduler locates or creates the reserved DAG run. Only the waiting checkpoint can receive a job.

## Model and effort

A project chooses how each stage runs in `.crew/workflow.json`:

```json
{
  "routing": {"model": "sonnet", "effort": "medium"},
  "roles": {
    "dev": {"agent": "developer", "provider": "claude", "model": "sonnet", "effort": "high"},
    "review": "reviewer"
  }
}
```

`roles` is keyed by workflow status. A string is the role of that status. An object requires `agent` and accepts `provider`, `model` and `effort`. `routing` is the project default and accepts the same three. A step of a template, also in an extended template override, accepts `model` and `effort`.

Model and effort are resolved separately, the first one found wins:

1. the step of the template
2. the role entry of the status
3. the `model` given when the flow is started (there is no launch effort)
4. `model` and `effort` in the frontmatter of the agent's role file
5. `routing`
6. the built-in default: `sonnet`, and no effort, so no `--effort` argument

`effort` is `low`, `medium`, `high` or `xhigh`. `provider` accepts only `claude`. Another value in `workflow.json` or in a step is refused with a message naming the field, and no flow starts. A value Crew does not support in frontmatter, such as `model: inherit`, is skipped, because other tools read those files too.

Crew resolves every stage when the flow starts and pins the result with the run. Retries, rejection returns, CI waits and answers use it, whatever the files say by then, except a retry [after the template or workflow changed](#after-the-template-or-workflow-changed). A run started before this setting existed keeps its step and launch models and no effort. Factory stages choose their own models. Completion jobs run with `sonnet`. The ticket shows the pinned provider, model and effort of each stage; **Costos** shows what was measured. Older Crew versions reject an object in `roles` as an invalid workflow, so upgrade every Crew that uses the project before adding one.

### Escalation on retry

An object role can declare `escalate`, a list of 1 to 5 rungs. Each rung is an object with at least one of `provider`, `model` and `effort`:

```json
{
  "roles": {
    "dev": {"agent": "developer", "model": "sonnet", "effort": "medium",
            "escalate": [{"effort": "high"}, {"model": "opus", "effort": "high"}]}
  }
}
```

A retry moves the stage one rung up when the agent itself failed the attempt: a missing or ambiguous result, an answer that contradicts the submitted result, missing or invalid structured evidence, or `BLOCKED` with no code or with `quality-gate`. A rung replaces the fields it names and keeps the others. After the last rung the stage stays on that route. An agent that reports `BLOCKED` without a code for an outside cause climbs too.

Every other retry uses the same route, including token limits, failed processes or dispatches, approvals, external access and the return limit. CI waits, answers, resumed reviews and rejection returns are not retries and never climb. The stage keeps the rung it reached for the rest of the run, and the other stages keep their own route. The ladder is pinned when the flow starts, and the timeline records each climb. `routing`, template steps and frontmatter do not accept `escalate`. Older Crew versions reject it as an invalid workflow, so upgrade every Crew that uses the project before adding it.

## Running a flow

The scheduler must be running for dispatch. Each pass uses Crew's durable jobs, atomic claims, capacity checks and busy retry policy. Every stage, manual retry and rejection return keeps the same Crew session (`CREW_SESSION=app-42`). Ordinary stage jobs start a fresh Claude conversation. Its UUID is reserved alongside the job ID and stays fixed while waiting for capacity. A check wait resumes the same conversation. The worker receives only its assigned context and bounded handoff.

A review that returns to the work it rejected continues its conversation while the provider's cache is still warm. This applies to a `review` stage with `onRejected`, without an engine, not interactive and not run by the supervisor, when its latest attempt since any relaunch ended in the agent's own `CREW_RESULT: REJECTED` with the same role and model. Crew reads the last cache write in the Claude transcript when it queues the stage: a one-hour write allows 55 minutes since the last request, a five-minute write 4. The resumed review is not sent the task request again. It is asked to check its findings and what changed since the revision it reviewed, or the whole difference if that revision is not an ancestor of the head, and to report evidence for the current head. It still receives the stage instruction, the plan, the owner's instructions and the previous handoff. Anything else starts a new conversation: an expired cache, a missing or unverifiable record, a retry, a relaunch, or a new attempt after an approval. If the resume cannot start or exits with an error, the stage blocks and its retry uses a new conversation.

A returned review that starts a new conversation on a normal advance, such as after the cache expired, is still told what the rejected round found. Crew gives it the task request again, the earlier findings quoted as data and, when it recorded one, the reviewed revision: the heads measured with `flowPolicy.baseSync`, or else the `head` or `commit` of strict evidence. It is asked to check the findings and review only what changed since, and the full difference of anything without a usable revision. A retry, an approval grant, a relaunch and a CI or human resume do not get this. It takes only the room the prompt has left: the findings are cut to fit, and with no room for a useful part of them it is left out. Findings that were cut, here or to the 1000 characters a handoff keeps, may be missing some, so the review is then asked for the full difference even with a recorded revision. A handoff of exactly 1000 characters counts as cut.

The worker receives the task, its stage instruction, the plan of a [plan stage](#a-plan-stage) that ran before it and a bounded excerpt of the prior handoff. It must finish its own output with exactly one standalone result line. Only `CREW_RESULT: OK` with a matching launch record, successful execution and unchanged task stage advances. `CREW_RESULT: BLOCKED`, missing or ambiguous evidence, invalid transitions, and uncertain dispatch stop the flow. Check the stage logs before any manual recovery. A reservation interrupted before queue publication is never automatically submitted again.

Inspect `ui_snapshot.flows` for the task, pinned stage list, one-based step, session, reason and state. The valid flow states are `starting`, `queued`, `running`, `waiting-ci`, `waiting-human`, `approval`, `paused`, `advancing`, `blocked` and `completed`. `approval` and `paused` are shown for a running [Factory stage](#running-a-stage-with-crew-factory) that waits for a person; the run record keeps saying `queued` or `running`. `status` in a saved stage is a configured workflow status; `agent` is a configured project development role. The `dagu` object shows the run name, run ID, checkpoint, iteration and pending operation. During `advancing`, Crew reconciles the saved receipt with Dagu. Never launch a replacement worker to resolve this wait. Successful completion requires Dagu to confirm the final step and leaves the task at that stage. External approval, merge and closure remain separate decisions.

Launch with the canonical task key. Existing published jobs keep their original Crew name and provider identity. Historical names such as `app-42-qa` resolve to the same task alongside recorded custom aliases. The next stage always uses `app-42`. Live or uncertain locks prevent overlapping work. Planned steps never create placeholder sessions.

## Keeping the base in sync

A base that moves during a flow means a merge after the review, and a new commit has to be reviewed again. `flowPolicy.baseSync` names the stage that writes, and Crew checks the drift when it ends:

```json
{
  "flowPolicy": {
    "baseSync": { "stage": "dev" }
  }
}
```

It is off by default, pinned with the run like the rest of the policy, and ignored by a flow without that stage. A launch is refused when the stage is the last one of the flow, or is `interactive`, the plan stage or one with an `engine`.

The stage is asked to merge the base into the task branch when it starts and again before it finishes, and to print one line per changed repository for OK, before any evidence line:

```text
CREW_BASE: {"path":"/absolute/worktree","base":"main"}
```

One to five lines, each naming a different Git top level. Missing or invalid lines block the stage, and it can be retried. Crew fetches `origin/<base>` in each checkout and compares it with `HEAD` using local Git, so the branch does not need to be pushed:

- The base has nothing new, or nothing that touches the files the branch changed: the flow goes on.
- The base changed some of those files: the same stage runs again, told the repository, the base and up to 10 files. This uses no rejection return, and allows nothing: not merging a pull request, not publishing.
- After two such refreshes since the last start or relaunch, or when the stage acted under an approval grant, the drift is only recorded.
- Git or the network cannot answer: recorded as `unread`, and the flow goes on. This saves review rounds; it is not a safety gate.

The `succeeded`, `rejected` and `base-refresh` events of the timeline carry `base`, with `headSha`, `baseSha`, `mergeBase`, `behind` (commits of the base missing from the branch), `overlap` (files changed on both sides) and `patchId` for each repository. Later stages are measured the same way when they end, and never held back by it. Entries name the repository, never its local path; `id`, a digest of the origin URL without credentials, tells apart repositories that share a name. [Usage insights](insights.md#base-drift) counts the re-runs caused by a moved base alone.

The checkout is one the agent names, and its Git configuration can run programs as the user running Crew. Crew disables hooks, `fsmonitor` and terminal prompts for these commands, but that is not a security boundary.

## Commands a stage may run

A stage agent runs headless: it can edit files in its directory, and a command that needs approval is refused because nobody is there to give it. `flowPolicy.agentCommands` in `.crew/workflow.json` lists command prefixes that stage agents may run without approval:

```json
{
  "flowPolicy": {
    "agentCommands": ["node --test", "npm test"]
  }
}
```

The default is an empty list. It takes at most 20 unique entries of up to 100 characters, each made of plain words separated by single spaces (letters, digits and `. _ / : = @ + -`). Quotes, wildcards, parentheses, commas and shell operators are refused. So are the entries that leave the program open, also by path:

- `sudo`, `env`, `xargs`, `eval` or `exec` as the first word, with or without arguments, and a leading assignment such as `CI=1`.
- A shell or interpreter (`sh`, `bash`, `zsh`, `fish`, `node`, `python`, `ruby`, `perl`) that does not name what it runs right after its own name. A script path, `python3 -m <module>` and `node --test` are accepted. A lone interpreter, inline code (`bash -lc`, `node -e`, `python3 -c`, `-`) and an entry that starts with another option (`bash -l`, `node --no-warnings`) are refused. So is inline code after `node --test`.
- `npx` or `bunx` that does not name a tool. Before the tool only `--yes`, `-y`, `--no` and `--no-install` may come.

This catches mistakes. It is not a safety barrier: many accepted entries, such as a script, a test runner or a tool run through `npx`, run whatever code they are given.

Each entry becomes the Claude Code rule `Bash(<prefix>:*)`, the prefix followed by any arguments, and the agent is told which ones it has. Only the agent of a flow stage gets them. Supervisor and steward roles, a stage marked `interactive`, completion analyses, the board reviewer and sessions started outside a flow do not. The list adds to what Claude Code already permits from its own settings. It removes nothing.

The run pins the list with the rest of its policy when it starts. Returns, check waits and recovery use the pinned list. Retrying a blocked or stopped flow after the list changed [relaunches it from the first stage](#after-the-template-or-workflow-changed) with the current one, whether commands were added or removed. A run started before the setting existed has none.

**What this permits.** A test command runs code that the agent has just written, such as the test files or the `test` script of `package.json`. That code can do whatever the user account running Crew can do: read and write any of its files, reach the network and use its credentials. Add a command only for a project where you accept that.

With a non-empty list, Crew also forbids the agent's file editing tools from changing the project's `.crew/workflow.json`, `.crew/flows.json` and `.crew/flows/`, so an edit cannot widen the list. A task whose work is to change those files cannot do it in such a run. These rules bind the file tools only. They are not a barrier against a command, which can write those files or any other.

## Commands about a session's own task

A session often has to read its own task in a tracker. `taskCommands`, a top-level key of `.crew/workflow.json`, lists read-only commands for that, with `{task}` where the task key goes:

```json
{
  "taskCommands": ["tracker show {task}"]
}
```

`tracker` stands for the project's own tool. Crew has no default entry. At every launch and resume it replaces `{task}` with the key of the session's task and adds each result as a rule `Bash(<command>:*)`, for every role and launch adapter, in flow stages and outside them. A session named `app-42` or `app-42-qa` gets `tracker show app-42`, and no rule for another task. The key must end in `-` and a number; a session with any other name gets nothing. The isolated board reviewer and Factory workers get nothing either.

Entries follow the rules of [`agentCommands`](#commands-a-stage-may-run): at most 20, plain words, nothing that leaves the program open. Each also needs `{task}` after its first word, and an entry such as `node {task}`, where the key would choose what runs, is refused. An invalid entry stops launches, like any other error in the file.

Crew cannot tell whether a command only reads: that is for the project to ensure. Further arguments are allowed, so choose a command whose arguments cannot change anything or reach a task that matters. Authentication is the command's own and does not change.

While the setting is present, the file editing tools of launched sessions cannot change `.crew/workflow.json`, `.crew/flows.json`, `.crew/flows/` and the other files that decide what a session may run.

## Running a stage without a model

A step that needs no judgment, such as copying state to a tracker or checking that a file exists, can run a command of the project instead of a Claude session. `.crew/flows.json` selects the engine and `.crew/workflow.json` holds the command of that status:

```json
{"status":"sync","agent":"workflow","engine":"local","onRejected":"dev"}
```

```json
{"localStages": {"sync": ["node", "scripts/sync-state.mjs"]}}
```

`localStages` maps a status to an argument array of 1 to 20 non-empty strings, each up to 200 characters and without control characters. It runs without a shell, in the stage directory, with the environment a Claude stage would get and `CREW_MODEL=local`. It receives no input and no prompt; `CREW_SESSION` names the task. Only the file defines it: `crew_save_flow` can set `"engine":"local"` but cannot supply a command, and while `localStages` is present the file editing tools of launched sessions cannot change `.crew/workflow.json` or `.crew/flows.json`.

A flow whose local stage has no command does not start. The run pins the commands when it starts, so returns use those even if the file changes. A retry or relaunch after they changed [adopts the current ones](#after-the-template-or-workflow-changed). `local` cannot be combined with `model`, `interactive` or `plan`, or used by the supervisor. The queue, Dagu, receipts, history and **Detener** work as usual.

| Command ends with | Stage result |
|---|---|
| Exit 0 | `OK` |
| Exit 3 | `REJECTED`, which follows `onRejected` |
| Exit 4 on a step with `"fallback": true` | Undecided: the stage runs again with its agent |
| Any other exit, a signal, or it cannot start | `BLOCKED` |

The end of its standard output and error (16384 characters each) is the stage's handoff or blocked report. Lines starting with `CREW_` are quoted, so the command cannot write its own result. With a strict policy, an `OK` or `REJECTED` command must print the evidence as the last line of its standard output: `CREW_EVIDENCE: {"summary":"..."}` with the fields the stage requires.

### Using a model only when the command cannot decide

```json
{"status":"sync","agent":"workflow","engine":"local","fallback":true,"onRejected":"dev"}
```

With `fallback`, exit 4 means the command could not decide. Crew queues a new attempt of the same stage as a Claude session of the step's `agent`, with the model and effort the [routing](#model-and-effort) gave that role when the run started. Its prompt keeps the stage's instruction, the protocol and the owner's words, and replaces the task request, the plan and the previous handoff with the end of the command's report (up to 1000 characters, redacted and quoted as data). The result of that session is the stage's result.

Exits 0 and 3 launch no model, and neither does any other failure: a crash or a command that cannot start blocks the stage. The model attempt gets one turn per run of the command: a retry, a return or a relaunch runs the command again first, while a CI wait resumes the same session. `fallback` is a boolean, valid only with `"engine": "local"`.

Without `fallback`, exit 4 blocks like any other failure. For a case the command cannot decide, block so a person looks, reject to a model stage, or opt in with `fallback`. Retries and returns run the command again, so it must be safe to repeat, and it holds its agent slot while it runs, so it should not wait on anything for long.

The command runs with your user account. An earlier stage can change a script of the checkout that the command runs, as with [`agentCommands`](#commands-a-stage-may-run): keep it outside what agents edit if that matters. **Costos** shows these attempts as model `local` with zero tokens and cost.

To check that moving a stage off a model paid off:

1. Before the change, run `crew insights --until <date>` and keep the stage's numbers.
2. Set `"engine":"local"` on the step and its command in `localStages`.
3. After some tickets, run `crew insights --since <date>` and compare the stage's [tokens per ticket](insights.md#metrics), outcomes and first-pass yield. Compare similar tickets, and read `n` first: with few tickets the difference says little.
4. Keep a model stage only for what the command cannot decide.

## Running a stage with Crew Factory

A code stage can hand its work to [Crew Factory](../factory/README.md), the development core shipped in `factory/`, instead of a Claude session:

```json
{
  "delivery": [
    {"status":"dev","agent":"developer","engine":"factory","instruction":"Keep the public API."},
    {"status":"review","agent":"reviewer","onRejected":"dev"}
  ]
}
```

`engine` is pinned with the run. It cannot be combined with `model` or `interactive`, or used by the supervisor, and it runs through the generic adapter or a validated Etendo ticket checkout. The other stages, the queue, Dagu, receipts and history work as usual. `crew_save_flow` accepts the field.

The project needs Git, with the workspace as the root of the repository, and signed-in CLIs for the configured providers. Codex is the default. Put the files Factory may change and the checks it must pass in `.crew/factory.json`.

```json
{
  "task": {
    "scope": {"allow":["src/**","test/**"], "deny":[], "protected":["package.json"]},
    "checks": [["npm","ci","--prefer-offline"], ["npm","test"]],
    "workflow": {"mode":"supervised"}
  }
}
```

The owner can add `"planApproval":"automatic"` beside a policy's `task` in this private file, as the default for the tickets that policy serves. Omitting it or setting `"manual"` keeps the plan approval gate even if `task.workflow.mode` is `"auto"`. Any other value blocks launch.

| Flow | One repository | Several repositories |
| --- | --- | --- |
| Development | `planApproval` at the top level | `repositories.<name>.planApproval` |
| Pull request | `pullRequest.planApproval` | `repositories.<name>.pullRequest.planApproval` |

No policy inherits another's default: development does not set pull requests or the reverse, and the top level does not set a `repositories` entry. One ticket can differ: `"ticketOverrides": {"ETP-1234": {"planApproval": "manual"}}` wins over the default in either direction, `automatic` or `manual`, and covers both development and pull request validation of new attempts of that ticket. An entry without `planApproval`, like a ticket that is not listed, uses the default. The task shows the plan in Markdown in both modes. For example, this validates and corrects pull requests without a person, while development still asks:

```json
{
  "repositories": {
    "app": {
      "task": { "...": "development policy" },
      "pullRequest": { "planApproval": "automatic", "task": { "...": "pull request policy" } }
    }
  }
}
```

**With `"push": true` in that pull request policy, fixes are pushed to the pull request's branch and no person sees the plan first.** This setting applies only to the plan. Scope, checks, review, protected branches, the refusal of forks, later approvals and publication authority stay in force. A prompt or MCP request cannot set it. [`crew profile export`](project-profile.md) leaves it out.

`task.setup` is an optional list of commands, such as `[["npm","ci","--prefer-offline"]]`, that Factory runs once in each new worktree before the first worker or check. It cannot write versioned or unignored files, and a failure pauses the run with `setup-failed` without launching a worker. See [the Factory reference](../factory/README.md).

### Checks on the unchanged base

Before a stage asks any model, Crew runs `task.setup` and `task.checks` once on the unchanged base commit, in a fresh worktree like the one Factory works in, for at most 60 minutes. If they fail, the stage ends `BLOCKED` with the command, how it ended and its last lines. A result is reused for the same repository, commit and check list; a failure runs again when a task that got it is retried. A stage is not checked when it validates a pull request, or when its directory already holds a change of an earlier attempt or of yours.

The check is on by default. A project whose checks can only pass with the change in place turns it off with `"baseChecks":"off"` beside `task` (or in a `repositories` entry) in `.crew/factory.json`. No other value is accepted, and a prompt or MCP request cannot set it.

To use a local Claude.ai subscription for read-only work, set `task.workflow.planner` or `task.workflow.reviewer` to `{"provider":"claude","model":"sonnet"}`. The other accepted aliases are `opus` and `haiku`. The planner also proposes the scope. Each omitted role keeps Codex. A pull request still requires a Codex reviewer to inspect the full Git diff. Configure the worker independently.

The checks run as normal processes, with network and the person's environment, including their package registry credentials. Factory works in a fresh worktree without `node_modules`, so a project with dependencies needs an install check before the ones that use them, such as `["npm","ci","--prefer-offline"]`. A check with `--offline` blocks the stage before any agent runs: it fails as soon as a needed package version is missing from the cache. A check that fails with npm's own dependency, network or authentication error pauses the stage without another worker attempt: fix the environment and press **Reanudar** to repeat the checks on the same change. See [environment failures](../factory/README.md#fallos-del-entorno).

The Codex worker has network access by default. `task.workflow.worker.network` (boolean, default `true`) set to `false` disables it. The planner and the reviewer stay read-only and without network. A worker with network can send out whatever it can read.

In **Mi Crew**, Factory role cards show the prompt structure and the current
project instructions. Put optional Markdown instructions in
`.crew/factory-prompts/scope.md`, `plan.md`, `worker.md`, or `review.md`.
Each file can contain at most 8000 characters. The stage pins them when a
request starts. The Factory rules and the approved task scope still apply.

Factory reads `.crew-ticket/issue.md`, `brief.md` and `context.md` when
present in the Etendo ticket worktree. These reference files and any configured
`task.context` share a 12,000-byte limit. Use
`.crew/factory-prompts/{scope,plan,worker,review}.md` for role-specific project
instructions.

`task.compressContext: true` opts a workflow into compression of long auxiliary
`task.context` values. Etendo ticket files are passed intact when present. The
task conversation shows a collapsible system activity when compression runs.

Set `task.persistCodexSessions: true` in `.crew/factory.json` to keep Codex
conversations and open them from the task. This applies to new requests.
The default is ephemeral. Claude continues to run without session persistence.

For Etendo, call `crew_start_ticket` from the operator, or use
`crew start ETP-1234 --repo schema-forge --prompt "Verified ticket requirements"`
from the initialized Etendo workspace. The command returns the Flujos URL and
reuses an existing ticket run. Add `--json` for the structured result, including the next action. It calls the workspace's `bin/worktree` when
the ticket worktree is missing. The same operation is available to confirmed
Factory flow launches from the page. A supplied prompt is required if the
worktree has no short verified ticket brief and Jira intake is unavailable.

For a multi-repository Etendo workspace, configure `defaultFlow`,
`defaultRepository` and a `repositories` map in `.crew/factory.json`.
Each map entry has the same `task` policy shown above. Supported keys are
`core`, `schema-forge`, `schema_forge_core` and
`modules/com.etendoerp.go`. The selected checkout is pinned to the run.
An ambiguous repository or template must be selected explicitly. The
project workflow policy still decides which template and evidence it accepts.
Factory cannot replace a strict stage that requires artifacts it cannot supply.
A ticket started this way also tells the workspace script which repository it
is for: `bin/worktree ETP-n` receives its key in `CREW_REPOSITORY`, so a script
may prepare only what that repository needs. The variable is absent when no
repository was chosen. A selected repository that is a sparse checkout is
refused.

A ticket folder is not used while its creation holds the lock
(`in_progress`), or when a creation was cut short and no end was recorded
(`incomplete`). A creation that reported a failure does not block a folder that
is already a checkout. Crew records each creation in
`.crew/operator-chat/worktree-ETP-n.json` with `"status": "running"`. Whoever
completes the folder later sets `status` to `created` there: a `bin/worktree`
that does it itself needs no further step, otherwise edit the file once the
folder is complete.
Set `factoryOnly: true` in the Etendo Factory configuration to display only
native Factory transcripts in the Etendo feed. Archive older project state
outside `.crew` before moving an existing project to a fresh history.

`task.workflow.flow` replaces the fixed plan, implementation, checks and review route with the project's own stages, such as two workers in order and a repair stage for review findings. The page shows the route with the plan to approve, and a run that pauses shows why. It does not show each Factory stage. Check the file with `crew-factory flow check .crew/factory.json`. See [project flows](../factory/README.md#flujos-por-proyecto).

The policy cannot include `task.delivery`: approving a plan is not a permission to publish.

1. Factory proposes the files, the acceptance criteria and a plan. Nothing is written yet, and the run shows **Por aprobar**.
2. In **Flujos**, the person opens the run, reads the request and chooses **Aprobar plan** or **Rechazar**. The decision is bound to the attempt and to the plan on screen, and no MCP tool can make it. A plan approved with the core's own command instead blocks the stage, and its change is not applied. A rejection blocks the stage, and its comment reaches the next attempt.
3. Factory writes in its own worktree, runs the checks and reviews the result. The card shows each block, the attempt, the changed files and the tokens. **Pausar** and **Reanudar** act on the work in progress. A run paused by a check of the environment, a provider error, an interruption or **Pausar** shows **En pausa** with its reason until you press **Reanudar**. Once the core confirms that nothing of the request can still run, the stage gives up the agent slot, and another task may start. When you answer a plan, a result without changes or a pause, the stage takes the slot back before it launches anything: if another agent works, it keeps your answer, stays **En pausa** with «Respuesta guardada; espera el turno del agente» and goes on in its turn. Projects that run flows in parallel do not wait, unless the flow holding the slot was started to work alone. Without that confirmation the stage keeps the slot. If the stage's process dies, the flow blocks only after its process group and Factory's are gone.
4. The reviewed change is applied to the workspace, uncommitted, and the flow continues. If the workspace changed in a way that conflicts, nothing is applied and the stage blocks.

When the requirement needs no change, the worker says so with its evidence and the run shows **Por aprobar** again. Only a person answers, also with automatic plan approval. **Aceptar y cerrar** completes the whole flow: no later stage runs, no checks, review or evidence are recorded as passed, including under a strict policy, and the issue stays open. **Devolver** needs a comment; the stage blocks and its retry receives it. If the directory already holds uncommitted or applied changes, the stage blocks with the evidence instead, since accepting would close over them. The autopilot starts no other round for a flow closed this way: it asks for the issue to be closed or its card moved.

Factory starts from the workspace as it is, including uncommitted changes to tracked files. Untracked files stay out, except the approved design of the run and those an earlier attempt of the same run created. So a stage that a reviewer returns continues from its previous change.

Limits: with a strict policy, the stage supplies only the `summary` and `tests` evidence, and a stage that requires more blocks before any agent runs. A stage process that stops while it works, such as after a restart, blocks the flow, and its retry starts a new request. The Factory branch and worktree of each request remain in the repository. **Costos** does not include Factory usage, which the card shows.

The Factory CLI, tests and documentation live in [`factory/`](../factory/README.md). The Framework release packages the CLI directly from this repository. Run `npm run test:factory` for Factory tests or `npm --prefix factory run package -- <directory>` from a clean checkout to build the standalone Factory CLI.

### Restricted Factory delivery

To require Factory for direct requests to the [global operator](operator-chat.md#restricted-factory-delivery), add `"operatorDelivery":{"engine":"factory","commit":"local"}` beside `task` in the project's private `.crew/factory.json`. This grants permission for a verified local commit. It leaves plan approval and all other project gates in place. The operator cannot grant itself this permission. Omit the field to keep the default operator.

Use a single-repository development policy with checks. Keep `.crew` and the policy file owned by the current user and protected from group and other writes. Crew rejects linked files and invalid options. Only a direct Global turn can select this delivery route. Factory checks still run with their configured process permissions.

The operator can reuse a compatible template or create one with `crew_save_flow` in `create` mode. Exactly one stage must use `engine:"factory"`, and it must come first. For additional Factory work, use separate tasks and commit each before starting the next. Crew checks this when saving and before launching an existing template. Each stage accepts `status`, `agent`, `engine` and an optional `instruction`. By default, any following stages must be `local`, with no fallback and with an owner-configured `localStages` command identical to an entry in `task.checks`. Existing templates must explicitly disable completion roles with `"after":[]`. Creation through this restricted tool defaults to that empty list.

For one task, the operator starts the selected version once, waits for its run ID, then calls `crew_commit_flow` with that same task and run ID. A blocked flow, a missing review or failed checks prevent delivery. The local commit receipt verifies the owner opt-in, completed Dagu run, Factory review approval, recorded successful checks and the exact applied candidate. It uses those recorded checks, so the operator does not ask the user to run them again. The operator has no command for bypassing the gate or pushing the result.

For dependent tasks, ask the global operator to submit the entire sequence at once. It chooses one reusable template and calls `crew_run_flow_chain` with the ordered work.

```json
{
  "flow": "delivery",
  "tasks": [
    {"task": "catalog", "prompt": "List products and verify the empty catalog."},
    {"task": "search", "prompt": "Filter the catalog by name and keep the unfiltered list working."}
  ]
}
```

Crew checks all 2–14 task keys and prompts before launching the first flow on a clean branch. Each prompt can use up to 1800 UTF-8 bytes. The next task starts only after the previous review, checks and verified local commit. Each run appears in **Flujos**. A block leaves the remaining tasks queued and preserves previous commits. Approval still belongs to the owner when the project requires it.

While the operator runs the chain, the task list shows **En cola** and the position of each pending task. In **Flujos**, **Ejecuciones programadas** shows which task must finish first. The chain owns those dependencies, so the scheduler cannot dispatch them a second time.

On `waiting` the same active operator session calls `crew_continue_flow_chain` with the returned `chainId`. Both calls take an optional `timeout_s` of 1–600 seconds, default 500. The timeout bounds one call. A continuation reuses the existing run and verifies the original template, policy, branch and commit receipts. The private record in `.crew/delivery-chains/` includes the prompts. A closed operator session cannot authorize new work in the background.

#### Integrating each task inside its flow

The owner can require a sequence of [local stages](#running-a-stage-without-a-model) after Factory. Set `operatorDelivery` in `.crew/factory.json` and define the corresponding commands in `.crew/workflow.json`.

```json
{"operatorDelivery":{"engine":"factory","commit":"local","integration":["pr","acceptance","integrate"]}}
```

Here the template must contain the Factory stage followed by exactly `pr`, `acceptance` and `integrate` with `engine:"local"`. The names belong to the project's workflow. Only the owner supplies the commands and their publication authority. The operator can use the chain tools and cannot start or commit an individual task outside the chain.

The first local command uses Crew's verified local commit operation while its Dagu step is running. It must leave the commit receipt for that task and run. The remaining commands must verify their own results, including the accepted commit on the target branch, before returning success. A project can use fast-forward integration to preserve that exact commit. A blocked command stops the flow. The chain checks Dagu's final checkpoint, the pinned commands, the receipt and the clean branch before starting the next task. [The Lab's per-task pull requests](../factory/evals/lab/inventory/README.md#varias-tareas-y-pr-local) use this option.

### Validating an existing pull request

A Factory stage can check an open pull request instead of writing a new change, and fix only what the checks or the review reject. It has its own trusted policy, `pullRequest`, beside `task`: in each `repositories` entry of an Etendo workspace, or at the top level of `.crew/factory.json` in a single-repository project.

```json
{
  "repositories": {
    "schema-forge": {
      "task": { "scope": {"allow":["src/**"]}, "checks": [["npm","test"]] },
      "pullRequest": {
        "task": {
          "scope": {"allow":["src/**"], "protected":["package-lock.json"]},
          "checks": [["npm","ci","--prefer-offline"], ["npm","test"]],
          "pullRequest": {
            "repository": "owner/repo",
            "push": true,
            "commitTitle": "Feature {ticket}: Address review findings",
            "criteria": ["The change does what the pull request describes."]
          },
          "workflow": {
            "maxAttempts": 3,
            "flow": {
              "name": "validate-pr",
              "stages": [
                {"id":"checks","type":"checks","onRejected":"fix-plan","maxReturns":2},
                {"id":"review","type":"review","onRejected":"fix-plan","maxReturns":2},
                {"id":"fix-plan","type":"plan","when":"rejected","next":"fix"},
                {"id":"fix","type":"work","when":"rejected","next":"checks"}
              ]
            }
          }
        }
      }
    }
  }
}
```

`crew start ETP-1234 --repo schema-forge --flow validate --pull-request 12` pins the number to the run. The flow, chosen with `--flow` or `defaultFlow`, must have exactly one stage, with `"engine":"factory"`: any other stage would run on the ticket directory, without the pull request, and could publish from it. The ticket requirements are optional here: the title and description of the pull request reach the roles as reference. A run of the ticket that already exists and validates something else is refused. [`crew pr-feed`](pr-feed.md) starts these validations from a GitHub project, and is the only caller that replaces a completed run.

With `"push": true`, Crew refuses a pull request whose branch is `main`, `master`, the default branch, protected on GitHub, or listed in `pullRequest.protectedBranches` (exact names or a trailing `/*`, such as `["develop","epic/*"]`), and one whose protection it cannot read. It checks again right before the push. With `"push": false` those pull requests are still validated. With `"commitHooks": true` (needs `push: true`) the correction is made with `git commit`, so the repository's hooks run; for repositories that require in CI proof that they did. The publish push runs the repository's pre-push hook within a 30 second limit; `"prePush": "ci"` (needs `push: true`) declares that the pull request's CI does that validation, skips that hook and says so in the result. `push`, the source rules and what gets published are described in [existing pull requests](../factory/README.md#validar-un-pr-existente).

The stage does not read, change or require a clean ticket directory: Factory works from the head of the pull request in its own worktree. Until a worker starts, that worktree must stay exactly at that head; if a check or a hand edit changed it, the run pauses with the files and the folder to clean before **Reanudar**. A pull request that passes ends without a plan, a worker or a commit. Otherwise the run shows **Por aprobar** with the plan of the fixes, and the page offers **Aprobar plan**, **Rechazar** and **Pausar** as usual. With automatic plan approval, set [in the pull request policy or for the ticket](#running-a-stage-with-crew-factory), the run does not wait at **Por aprobar**: with `push: true`, the checked and reviewed fixes are then published without a person.

The stage ends with «PR #N validado sin cambios» or «PR #N corregido y publicado». It blocks, with the reason, in every other case: the pull request is closed, from a fork or conflicting; its branch moved while it was validated; the fixes cannot be published; or `push` is off and there are fixes, which stay in the Factory worktree (`crew patch <id>` from the repository).

### Waiting for CI after publishing

Without this option, the stage ends when the correction is published. Add `"ci": {"minutes": 30}` (1 to 180) to `task.pullRequest` to wait for the checks of exactly the published commit. It needs `push: true` and a `checks` stage with `onRejected` in `workflow.flow`. While it waits, the flow is in `waiting-ci` and no worker, session or Factory process runs. A validation that publishes nothing does not wait.

- **Green:** at least one check succeeded, none is unfinished or failed, and two polls in a row saw the same names. Skipped and neutral checks count neither way. Checks of different apps or check suites are independent even when they share a name: a success of one never hides a failure of another, and only a rerun replaces a result. The stage ends «corregido, publicado y con CI en verde».
- **Red:** every check finished and one failed. A check that also fails on the current head of the base branch is reported as inherited. If every failure is inherited, or the base cannot be read, the stage blocks. Otherwise a new correction receives the names, links and a bounded, redacted part of the output of up to five of the other failures, as untrusted data. It counts as one more rejection of the first `checks` stage with `onRejected`, so its `maxReturns` limits how many there are. In supervised mode its plan waits for approval. If it publishes no new commit, the stage blocks.
- **Anything else:** no checks, an unreadable or partial answer or an unfinished check keeps the wait pending, and at the deadline the stage blocks with what was missing.

Jobs that GitHub creates after the others finished can escape both polls. List their names in `ci.requiredChecks`: green then also needs each of them to succeed. The output of a GitHub Actions job is read from its log; when the `gh` login cannot read it, the correction gets the name and link.

A **Reintentar** of a blocked stage validates the current head again. It publishes nothing when that head passes the local checks, and then it does not wait for CI.

## Waiting for a pull request check

A stage can finish its turn while a named check runs on GitHub. Use the exact repository, PR number, current PR head and check name. End the successful turn with exactly these two standalone lines, replacing the example values with the actual check details. Approval and stage evidence are supplied in separate turns.

```text
CREW_WAIT_CI: {"repo":"team/tool","pr":42,"sha":"1234567890abcdef1234567890abcdef12345678","check":"Tests","minutes":30}
CREW_RESULT: WAIT_CI
```

Set `minutes` to an integer from 1 to 180. Crew records one wait per stage attempt and leaves its Dagu checkpoint open. The scheduler polls GitHub about every 30 seconds until the deadline. During `waiting-ci`, the stage occupies no agent capacity and the flow view shows the check name and deadline. An unambiguous success, a known terminal non-success or an elapsed deadline queues a continuation of the same Claude conversation in the same stage. The worker receives the observed outcome and supplies the usual stage result and required evidence. A changed head or closed PR blocks the flow. One exception: when the merged PR is the one the flow was launched for, the flow ends as completed with `El PR se mergeó fuera del flujo` and launches nothing (under [strict policy](#strict-project-policy) it stays blocked, saying that the stage's evidence is missing). Missing or ambiguous checks and GitHub read errors keep the wait pending until the deadline.

A conversation that received a **failed** check can wait again, after pushing a fix, on a new head of the same pull request, up to three waits in all. The resumed prompt says whether another wait is left. Crew refuses a further wait after a passed check or a timeout, for another pull request, for a head already waited on, or past the limit, and blocks the flow with that reason. **Reintentar** then starts a new conversation that is told which pull request and head it was, and that can wait again. Factory stages follow their own CI loop.

Crew reads the pull request and the check runs of that exact commit, so a run started by `workflow_dispatch` counts. When several runs share the name, one still going keeps the wait pending; otherwise the latest one decides, leaving skipped and neutral runs out when another ran.

A linked pull request requires the same repository and number. In Dev, the stage can request the current head after pushing a new commit. Other stages must use the pinned head. A wait leaves approval, review, and advancement rules in effect.

## A plan stage

A stage with `"plan": true` writes a plan that Crew shows and passes on, and that nobody approves:

```json
{
  "delivery": [
    {"status":"planned","agent":"planner","plan":true},
    {"status":"dev","agent":"developer"},
    {"status":"review","agent":"reviewer","onRejected":"dev"}
  ]
}
```

A flow has at most one plan stage. It must come before `dev` and before any Factory stage, and it cannot be `interactive` or have an `engine`. The file, `crew_save_flow` and the launch check this, extended templates included. The field is pinned with the run and changes the flow version. Flows without it behave as before.

**The plan is part of the answer.** The stage is told to put it between a line with only `CREW_PLAN_BEGIN` and a line with only `CREW_PLAN_END`, so it needs no permission to write files. Crew reads the block of a stage that ends `CREW_RESULT: OK`. Nothing inside it counts as a result, evidence, wait or approval line, and it is left out of the handoff. It is Markdown of up to 32768 bytes. A stage that ends `OK` with no block, an empty one, more than one or a longer one is blocked and can be retried.

**Crew keeps it** in the run record and as a private copy at `.crew/flows/plans/<task>.md`, named from the task key and written without following links. A new run of the plan stage replaces both. Discarding the flow moves the copy to `.crew/flows/discarded/`.

**Every later stage receives it whole**, apart from the handoff and marked as reference data that permits nothing: on retries, returns, check waits and after a restart. When it does not fit the 4000 bytes of a stage prompt, the prompt gives the path of the copy and its size, and Crew lets that Claude session read the file. A Factory stage gets it in its reference context, or the path when that context would pass 12000 bytes.

Before each of those stages starts, Crew compares the copy with the record. If it is missing or altered, the flow is `blocked` and says so. A retry writes the copy again from the record.

The task shows **Ver plan** as soon as the plan stage ends, and keeps it after the run completes. It has no approve or reject button. The security of the record is that of the other files under `.crew/flows/`: it is not a boundary against a process running as the same user.

## Approving a design

A stage marked `interactive` talks with a person before any code exists. While it is `waiting-human`, only the local page acts on it: it answers, approves the plan, retries a publication, restores an approved plan or discards the design. No MCP tool does any of this.

In a project with an `issues` block, such a flow starts only from a requirement, with **Nueva tarea** or `crew_new_task`: a start without an issue is refused, because its approval would publish nothing. Without the block it starts with no issue.

At most one stage is interactive, and it must come before development. Only the `dev` status counts as a stage that changes code in that check. A project with its own code-changing stages must place them after the design.

**Approval** names the exact text and the issue values on that page. The page sends the plan hash and, for an issue, the `issueDigest` of what it displayed. Crew reads the plan again when the person confirms. It refuses when the plan changed since it was shown, when another display showed different issue values or could not read the issue, when the designer has not offered the plan, or when a field the project requires is missing. A title longer than 120 characters is refused too. The approval records the task, attempt, SHA-256, time and source, and Crew keeps a private copy of the text. Answering again at the same wait withdraws an approval that has not moved the stage on.

**Publication** happens between the approval and the next stage, and only for a run that was started for an issue. Crew writes the plan to the issue, reads it back and saves the published text as `issue.md` beside the plan. A failure leaves the run in the design stage with the error, and the approval stays valid. Retrying publishes without a second approval and never writes the section twice. Once the plan file differs from the approved text, the page offers no retry: the person restores the plan or approves the new one. If someone changed the issue after it was shown, a retry is refused: the person reviews the current values and approves again.

The approval then completes the stage with no further agent turn. Crew writes the stage evidence (`plan`, `sha256`, `summary`, and `head` for a linked pull request), also under a strict policy. The next stage receives what the design received, such as the findings that sent the task back, or the plan summary when there was nothing. `requiredEvidence` for the design stage accepts only `plan`, `sha256`, `summary` and `head`. Anything else is refused when the flow is validated or launched.

A designer that returns after a rejection can finish with `CREW_RESULT: OK` only while the plan still matches an approval that is in the issue. A changed plan has to be offered and approved again.

**issue.md is Crew's.** Crew keeps the exact published text with its private copy of the approval and writes `issue.md` from it again before each later stage starts, so a stage that changes the file does not change what the next one is judged against. A new approval replaces the text. If Crew's copy is missing or altered and `issue.md` still holds the published text, Crew saves the copy again from it and continues. If both are lost, the flow stays blocked before the stage starts and names the file to restore. A link or a directory under that name blocks it too. Retry the stage once it is fixed. A run published before Crew kept the copy continues with the file it has.

**Restore.** Before each later stage starts, Crew checks that the plan still matches the approved hash. If it does not, the flow is `blocked` with `The approved plan changed`. Restoring writes Crew's copy back and queues the same stage again. Crew does not replace a symlink or a directory: it names the path to remove first.

**Discard** ends a design that is waiting, or stopped in the design stage, and frees the task key. Crew refuses while an agent process of the run may still be alive, and while Dagu cannot confirm that the run ended. The run and its conversation move to `.crew/flows/discarded/`, with the plan, so a new start of the task does not read it. The answers, `conversation.md` and `issue.md` beside the plan move too when the folder of the template's plan path contains `{task}`, or when the task runs in its own worktree (`worktrees/<task>`, which no other flow resolves to), as in Etendo. Otherwise they stay, because other tasks may own files with those names. The issue, the workspace and the task history stay. The task status is not changed, so a project whose workflow cannot enter the first stage from it moves the task before starting again.

The security level of an approval is that of [action approvals](#human-approval-for-one-action): a same-origin check in the local page. It keeps out agents that use Crew's normal channels. It is not authentication against a process with shell access on the same machine.

### The Jira token

With `provider: jira`, Crew alone writes the issues, so it starts these processes without `JIRA_API_TOKEN` in their environment: flow stage agents, standalone sessions, the model that writes conversation summaries, the assistant that explains a human action, the preconditions and command of an approved human action, the `bin/worktree` script, the `bin/crew <ticket> status` command and the project's `.crew/tools/review-queue.py`. A project with no `issues` block, or whose provider is exactly `github`, passes the environment on as before. Anything else counts as Jira: a mistyped or missing provider, `"issues": null`, or a `.crew/config.json` that cannot be read. The git commands that inspect a checkout never get the token, in any project, because the checkout's git configuration can name a program that git runs.

- A stage that has to read Jira itself, for example with the `jira` command, is listed in `issues.tokenRoles`: a list of role names whose flow stage agents keep the token. It is empty by default and accepts only configured roles. A standalone session of a listed role gets no token. The token is the same one Crew writes with, so a listed role can write too.
- The operator turn keeps the token. Its Crew MCP process creates the issue for `crew_new_task`, and that process can only inherit what the turn has: passing it there alone would mean writing it to a file or an argument. The operator reads issue text, so this is a real limit.
- A Crew server started from a session without the token cannot reach Jira. Start it from the owner's terminal.

This removes the token from the environment and nothing else. It is not a boundary against a process running as the same user: that process can read the user's own configuration, such as the files of the `jira` tool, the shell profile or the keychain, and can edit `.crew/config.json`.

## Outcomes and manual retries

```mermaid
flowchart LR
  dev -->|OK| review -->|OK| qa -->|OK| docs -->|OK| completed
  review -->|REJECTED with evidence, once| dev
  review -->|REJECTED again| blocked
  review -->|BLOCKED or uncertain| blocked
```

Every step can stop. A verified `CREW_RESULT: REJECTED` triggers Dagu's native push-back to the earlier status named by `onRejected` only if the handoff contains evidence and workflow policy permits the transition. Each rejection edge may be taken `maxReturns` times across the entire run (1–3, default 1). A manual retry stays on the open checkpoint and preserves the counter. Missing routes, missing evidence, exhausted returns and workflow escalations stop the flow.

Only an explicit, unambiguous BLOCKED or REJECTED result from a successfully exited worker permits a manual retry. Set `retryable: false` to disable it. A configured rejection route is a separate transition to another stage. Retry only after a user requests it, with the current task and attempt ID. The operator calls `crew_retry_flow` with `confirmed: true`. The engine rechecks the frozen step, project policy and task status under the run lock, then issues a fresh job ID. Uncertain dispatch, failed launches and missing or conflicting result lines never authorize a retry.

### One last round for small findings

A flow that has only a few lint or static-analysis findings left should not need a relaunch. A stage with `onRejected` may set `smallFixes` to the most findings (1–5) such a round may have:

```json
{"status":"review","agent":"reviewer","onRejected":"dev","maxReturns":1,"smallFixes":3}
```

Below the return limit nothing changes. Once `maxReturns`, or the project's `retry.limit`, is used up, the rejecting stage may declare what is left on one line, directly before `CREW_EVIDENCE` (if any) and `CREW_RESULT: REJECTED`:

```text
CREW_SMALL_FIX: [{"rule":"no-unused-vars","file":"src/app.js","fix":"Remove the unused import"}]
```

Each finding has exactly these three strings: `rule` up to 80 characters, `file` up to 200 and `fix` up to 160. The line has at most 1200 bytes. With a valid line the work returns to `onRejected` once more. Every stage up to the rejecting one receives the findings as quoted data and is told to change nothing else, and later stages, checks, evidence and approvals run as usual. The round happens once per run, and once more after a person's relaunch. The flow stops with `Return limit reached` as before when the line is missing, repeated, invalid, has more findings than allowed or does not fit the next prompt, and when the owner is who rejects. A Factory stage cannot declare findings.

Crew cannot prove that a finding is mechanical: the rejecting agent declares it. The stage's opt-in, the count, the single round and the full re-check bound the effect. Projects add `smallFixes` to their own templates, and only new runs use it.

### Structured results between stages

A stage can declare `resultSchema`: the data it must hand on. Crew validates it, keeps it in the run record apart from the narrative handoff, and quotes it in the prompt of every later stage.

```json
{"status":"dev","agent":"developer","resultSchema":{"type":"object","required":["commit","checks"],"properties":{
  "commit":{"type":"string","format":"commit"},
  "checks":{"type":"array","maxItems":10,"items":{"type":"object","required":["name","status"],"properties":{
    "name":{"type":"string","maxLength":80},"status":{"type":"string","enum":["passed","failed"]}}}}}}}
```

- The schema is a closed subset of JSON Schema: `type` (`object`, `array`, `string`, `integer`, `number`, `boolean`), `properties`, `required`, `items`, `enum`, `maxLength`, `maxItems`, `description` and `format: "commit"` (40 lowercase hex). The root is an object, undeclared fields are refused, and it has at most 2000 bytes and 5 levels. Any other keyword is refused on save and at launch. `interactive`, Factory and `local` stages cannot declare it.
- The agent sends `data` to `crew_submit_result`, which lists the stage's schema. It is required for `OK`, refused otherwise, and at most 1200 bytes. An error names the path and the rule, never the value.
- An `OK` without valid data blocks the stage as `invalid-result`, and it can be retried. Status, approval, evidence, remote head and base checks still apply. A top-level `commit` with `format: "commit"` must equal the `commit` or `head` of the strict evidence and the commit of the approval grant.
- Later stages get the data as quoted JSON that grants nothing. It is never cut, so a flow whose prompts cannot fit it is refused at launch. A `local` command gets no prompt, so it gets none.
- A return or a relaunch drops the results of the stage it goes back to and of every later one. A stored result that is missing or altered stops the next stage before it launches.
- The data is the agent's claim: the schema proves its shape, not that the checks passed.
- Older Crew versions refuse the field, so upgrade every installation before using it.

### The result tool and block codes

The agent of a flow stage submits its result with `crew_submit_result`: `result` (`OK`, `BLOCKED` or `REJECTED`), `blockCode` for `BLOCKED`, and under a strict policy the `evidence` of `OK` or `REJECTED`, with the same rules as the `CREW_EVIDENCE` line. An invalid call returns an error that names what is wrong, writes nothing, and can be corrected in the same session. A later valid call replaces the earlier one. Only the verified session of the current attempt may call it. Interactive and Factory stages do not get it, and a [check wait](#waiting-for-a-pull-request-check) is written as lines only.

A valid submission stands when the final line is missing or malformed, and its evidence replaces the `CREW_EVIDENCE` line. An answer that writes another verdict, a check wait, or an approval request beside a result other than `BLOCKED` blocks the stage. That attempt can be retried only when neither side says `REJECTED`. The submission is a claim, never a permission: status, approval, remote head, plan and return limit checks still apply. Without one, the final line works as above. Crew cannot force an agent to call the tool.

Every `blocked` event of the timeline has a `blockCode` and a `blockedOn`, which Crew derives from the code. Older events have neither.

| `blockCode` | `blockedOn` | Set by |
|---|---|---|
| `owner-authorization` | `owner` | agent, Crew |
| `design-decision` | `owner` | agent, Crew |
| `base-drift` | `agent` | agent |
| `ci` | `ci` | agent, Crew |
| `external-access` | `external` | agent |
| `quality-gate` | `agent` | agent, Crew |
| `framework` | `framework` | agent, Crew |
| `no-result` | `agent` | Crew: no result line and nothing submitted |
| `invalid-result` | `agent` | Crew: invalid or contradictory answer |
| `unspecified` | `agent` | Crew: `BLOCKED` written without a submitted code |

### Errors while Crew checks a flow

An error while Crew checks or advances a flow can be passing: too many open files, a busy resource, a `ps` or `git` command that did not answer in time. Crew leaves the flow as it is and tries again after 5, 15, 30, 60 and 120 seconds. If the error is still there, or is of any other kind, the flow blocks with `Could not verify stage or transition`, and the timeline entry carries the error message as `cause`, redacted and without a stack. **Historial** shows it. The server log gets the message and stack of each failure. The retry count is kept in memory, so a server restart starts it again. A retry reads the state on disk and never repeats a reserved attempt: a stage that fails while it is being published blocks at once.

## Free disk space

With `limits.minFreeGb` in `.crew/workflow.json`, nothing starts while there is less free space than that, in GB of 1024³ bytes. Decimals are allowed. It is off until you add it. Upgrade Crew first, as with the [token limits](#token-limits) below.

```json
{"limits": {"minFreeGb": 6}}
```

Crew checks the volume that holds `.crew` and the one of the temporary directory, and takes the lower. A space it cannot measure counts as not enough. The refusal gives the free space, the minimum, what is missing and the command that frees space, [`crew-factory clean`](../factory/README.md).

It applies when a flow starts, with `crew start` or in the dashboard, when a person or an agent retries or relaunches it, and when the [autopilot](autopilot.md) starts or restarts one. A refused start writes nothing, and for the autopilot it is not an attempt. A [Factory stage](#running-a-stage-with-crew-factory) checks again before its base checks and ends `BLOCKED`, ready to retry; the project's minimum replaces `CREW_MIN_FREE_GB` there. A flow that is already running goes on to its next stage, and reading a verified result after a lost exit needs no space.

## Token limits

A project can cap the context of a session and the tokens of a ticket with the optional `limits` key of `.crew/workflow.json`. Every setting is off until you add it. Upgrade Crew first: an older version rejects the unknown key and disables status editing.

```json
{"limits": {"sessionInputTokens": 400000, "ticketTokens": 20000000, "ticketMedianRatio": 2, "commandOutputChars": 12000}}
```

| Key | Meaning |
|---|---|
| `sessionInputTokens` | Largest input of a single request (input, cache read and cache write) in the ticket's previous stage attempt |
| `ticketTokens` | Total tokens of the ticket, archived and discarded runs included: input, cache read, cache write and output |
| `ticketMedianRatio` | Budget as a multiple of the median of delivered tickets. All rounds of a ticket count as one. It sets no budget until 5 tickets with tokens are delivered |
| `commandOutputChars` | Characters of a successful command's output that stay in the context, from 4000 to 128000. Claude Code saves longer output to a file and gives the session its path and a preview |

A ticket includes all its rounds: `<key>`, `<key>-r2`, `<key>-r3` count together, share what a person accepted and have one split proposal.

With both ticket settings, the lower budget applies. Limits are read at each launch, so a change applies to open flows.

The median is read from the stored `.crew/optimization/insights.json`. With `ticketMedianRatio` set, the dashboard server refreshes that report when it starts and hourly, in a worker thread; without the server, only `crew insights` does. A key added while the server runs is picked up at the next hourly pass.

The caps are checked between agents. A running session is never interrupted, so one long session can end well over a limit before the flow pauses. A missing or oversized transcript counts as unknown and never blocks by itself. An answer to a design is never held back.

A flow over a limit is `blocked` before its next agent starts, and shows the tokens used and allowed. A person continues it with the retry button or `crew_retry_flow`:

- **Session cap:** accepts that attempt. The stage starts in a new conversation with the handoff, also after a CI wait.
- **Ticket budget:** allows one more budget from what the ticket has used, then pauses again. The first pause also files a `manual` human action to split the remaining work.

The autopilot never continues such a flow: it asks the owner.

### Inside a Claude session

New and resumed Claude Code sessions also get these settings. Factory and Codex sessions do not.

- **Compaction:** with `sessionInputTokens`, Crew sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to 90% of the cap, between 100000 and 400000, so a long session compacts before it reaches the cap. A value already in the environment is kept. It wins over `autoCompactWindow` in personal settings; to use a lower window, set the variable. Compaction drops detail from the conversation.
- **Command output:** `commandOutputChars` sets the `bashOutputMaxChars` setting. It needs Claude Code 2.1.261 or later. Without it, Claude Code already saves output over about 30000 characters to a file.

Claude Code cannot compact below a window of 100000, so with a cap near or under that, the pause between agents is the safeguard. Compaction that a person turned off stays off. A failed command's output and MCP or file read results keep the limits of Claude Code. An old session resumed in a subdirectory, which already has its own settings file, does not get the command output size.

## Stopping and relaunching a flow

A person can stop any unfinished flow: **Detener** in the task or on the run in **Flujos**, after one confirmation, or by telling the [operator](../crew-ui/INDEX.md). It works while the flow is starting, queued, running, waiting for CI, for an answer or for an approval, advancing or blocked.

Crew records who asked and why, sets the flow to `stopping`, cancels its pending job, approval and CI wait and the autopilot's unblock job for the task, ends its Dagu run and ends the agent. It signals only the process group of the recorded launch, and only after checking that the group leader is that launch (pid, start time and conversation id): `SIGTERM`, then `SIGKILL`. If the leader has exited and processes it started are still in its group, each one is signalled only when its own command line holds the conversation id; the others are named on the page, with their pid, for a person to end. A process it cannot prove belongs to the run is never signalled. While anything may remain, such as such a process, an unblock job that has not ended, a held session lock or a Dagu that does not answer, the flow stays visibly `stopping` with the reason, and the scheduling server tries again on each pass, also after a restart. Then it is `stopped`, shown as **Detenida**. Relaunching and discarding wait while an unblock job of the task is unfinished. Uncommitted work in the worktree stays as it is.

A stopped flow is either relaunched or discarded. It keeps its task key, and nothing else moves it: not the scheduler, the pull request feed or the [autopilot](autopilot.md).

**Relanzar con indicaciones** takes a required text, at most 1500 bytes, and the stage to start from: any stage the flow had reached whose status the project workflow lets the task go back to, the first by default. The relaunch is a new Dagu run of the same record and history. Every stage from there on receives the text whole, as the owner's instruction, apart from the previous handoff, quoted and with Crew's markers neutralized. It widens no permission, evidence rule, scope, limit or approval. A flow linked to GitHub Projects is relaunched only from the stage where it stopped, once its item is synchronized: Crew does not move an item back. A later stage receives what it was handed before. Started at or before a [plan stage](#a-plan-stage), the plan is made again; started after it, the earlier plan and the instruction both reach the stage. Started at or before a design stage, the plan has to be approved again. Return limits count again from the relaunch; a project's own retry rule in the workflow still counts the task's moves.

The page routes, `/flow-stop` and `/flow-relaunch`, make the same checks as an approval. The operator has `crew_stop_flow`, `crew_relaunch_flow` and `crew_discard_stopped_flow`. They work only in a turn with a person in it, never in a scheduled, delegated or automatic turn, a flow stage, a steward or a supervisor, and the reason of a stop or a discard and the instruction of a relaunch must be what that person wrote, word for word: the whole message, or whole consecutive sentences or lines of it. A conversation kept per ticket from earlier Etendo versions cannot use them.

### After the template or workflow changed

A run pins its template and workflow when it starts. When either differs from the current one, a blocked or stopped Dagu flow continues on the current definition under the same task key and history, with no manual archive. The template covers its steps, completion roles and plan path; the workflow covers `flowPolicy`, a global-limit `retry` rule and the commands of local stages. Model routes do not count, and are resolved again.

- **Blocked:** the retry, shown as **Relanzar con la plantilla actual**, starts a new Dagu run at the furthest stage the project allows. A person may do it even where the flow could not be retried; the autopilot only where it could, and its relaunch starts no attempt or return limit over.
- **Stopped:** the relaunch with instructions adopts the current definition, and offers only the allowed stages.

A stage is allowed up to the first one that changed, never past where the flow was. Any change to `flowPolicy` or the return rule, even a small one such as `agentCommands`, allows only the first stage. A plan path that moved allows no stage past the plan or design one. Transitions, required evidence, GitHub Projects, token limits and supervisor authorization apply as before. A definition a start would refuse ends nothing. A deleted or invalid template keeps the retry with the pinned steps, and a verified exit is still recovered first. The timeline records `relaunched` with the cause, and the run keeps `relaunchOf`.

## Discarding a blocked flow

A blocked or stopped flow, whether or not it can be retried, can be ended with **Descartar flujo** on the Crew page, after a confirmation. The operator can discard only a [stopped flow](#stopping-and-relaunching-a-flow), and not one stopped in its design stage. The request carries the current attempt ID, and Crew refuses it while an agent process of the task may still be alive or the stage is being dispatched. It cancels a job still pending, ends the Dagu run and moves its record to `.crew/flows/discarded/`, with the hosted person when there is one. The task key is then free, and the flow no longer counts against the [limit of outside agents](mcp-client.md#limit).

The files the agents made in the workspace stay, as do the task status, the history and a linked board item. A project whose workflow cannot enter the first stage from the current status moves the task before starting again.

Crew does not take an unreachable Dagu as proof that the run is gone: the discard is refused until Dagu answers. A run Dagu no longer has, or has already finished, is discarded. Flows that are running, waiting or completed cannot be discarded: stop them first. A flow blocked in its design stage is discarded [from the design](#approving-a-design), with that section's rules.

The route has the same same-origin check as a manual retry, so it keeps out agents that use Crew's normal channels and is not authentication against a process with shell access on the same machine.

## Etendo operator recovery

Use `ui_snapshot` with `{"view":"flows","task":"ETP-1234"}` to check the scheduler, available templates, current attempt and Dagu checkpoint. Omit `task` for the project overview. The server supplies scheduler state even when the page is closed. `flowEngine.startup` is `on-demand`. Zero Dagu runs is expected when the project contains only legacy runs. An authorized new task uses `crew_start_flow` once. Follow its `runId` with [`crew_wait_flow`](operator-chat.md#mcp-tools) and inspect the same view when intervention is needed. Leave scheduler activation and approval decisions to the owner.

Etendo operator turns expose the installed project CLI as `crew` when its entry and directories can be verified. This is scoped to the turn. Use the Crew MCP tools for flow operations. The server and runner revisions are available under `runnerVersion`.

For a blocked attempt, preview `crew_recover_flow` with the explicit `task` and `attemptId`. A successful preview includes the operation, target, PR, full commit and approved launch rows. To apply on explicit owner instruction, repeat the call with the same identifiers, `confirmed: true` and the exact `commit`. Crew rechecks the evidence, policy, task ownership and current permissions. Confirm the new status with another snapshot. Scheduled or delegated work cannot confirm a recovery.

| Verified case | Result |
|---|---|
| A terminal push succeeded before a provider DNS failure. The detached receipt, prior Review and QA, local branch, open PR and complete green checks agree on the published work. | `record-published` records the existing outcome without pushing again, merging or launching follow-up jobs. |
| QA explicitly rejected the reviewed commit with failed tests and an extra redundant `verdict` field. | `return-rejected` preserves the failure and follows the configured return to context within its budget. |

Recovery covers the first pass of the strict Etendo context, development, review, QA and push workflow. The frozen prompt must identify the approved Goal revision, board rows, repository, PR, work branch and base. Crew checks those references against the current Goal, `.crew/board-state.md` and repository configuration. Ambiguous receipts, changed permissions, grants, a conflicting checkpoint or missing evidence leave the attempt blocked. Ordinary retries still require separate authorization. Recovery never supplies a new permission to publish.

## Audit

Compare `ui_snapshot.flowVersions` with each run's `version`, a SHA-256 digest of the canonical pinned steps including instructions and defaults. The task record keeps the original template even after edits. Its public view exposes `createdAt`, `updatedAt`, `attemptId`, `canRetry`, `retryReason` and a timeline of queued, running, succeeded, rejected, returned, blocked, retry and completed events. New stage events carry the one-based step, workflow status, role, Crew session, scheduler job ID and native Claude session ID. Older entries keep their recorded fields. Manual retries also record their source. Prompts, handoff text and step instructions are omitted from run views. Legacy runs show the matching job timestamp if available, without reconstructing unobserved events.

## Completion analyses

A successful final step schedules one independent Sonnet conversation for each selected project role. The defaults are `mejora-continua` and `token-saver`. Each uses the role name as its session name. Missing roles are skipped. These jobs receive the task key, flow name, pinned version and stage session names, without the original prompt or handoffs. They use the restricted Crew tool set and instructions to analyze local evidence only.

Existing arrays retain both defaults. Alternatively store a template as an object:

```json
{
  "review": {
    "steps": [{"status":"review","agent":"reviewer"}],
    "after": ["token-saver"]
  }
}
```

Use `after: []` to disable both. A supervisor can use `crew_set_flow_after` with an existing flow name and an explicit role list. Updating the steps without specifying `after` preserves the selection. Nondefault selections affect the version hash. Changes apply to future runs. In-flight legacy runs use both defaults and previously completed runs are never backfilled.

Crew saves the successful outcome and the follow-up requests together. It records each prepared job ID before exposing that job to the scheduler. A full queue leaves the request pending. Recovery moves the same prepared file into the queue once. Uncertain dispatch is never replayed.

Inspect `completionJobs` and the timeline for pending, queued, dispatched, skipped, failed or unknown outcomes. Dispatched means Crew launched the conversation. It says nothing about the analysis result. Follow-up failures do not reverse flow completion.

## Optional GitHub Projects synchronization

This requires both project opt-in and an explicit item when starting a flow. GitHub Projects requests are limited to linked runs. The operator can inspect `ui_snapshot.flowBoard` before starting. Use a GitHub CLI identity authorized to read the repository and edit the intended GitHub.com project.

For example, a Fyso project using Dev, Review, QA and Doc could add the following property to its existing `.crew/github-project.json`. Keep the adapter's `owner`, `number`, `projectId`, `statuses` and `completedStatus` fields. Enable this only when the project authorizes Crew to move these stages and workers have instructions to leave board updates to Crew.

```json
{
  "flowSync": {
    "enabled": true,
    "requireGreenReview": true,
    "mapping": {"dev": "Dev", "review": "Review", "qa": "QA", "docs": "Doc"}
  }
}
```

Include the following optional argument in `crew_start_flow`, replacing the placeholder with the exact project item ID. Verify the full repository and number, item type and project independently. A task key alone is insufficient. A linked issue and pull request are distinct items.

```json
{
  "board": {
    "ref": "fyso-dev/fyso-business#539",
    "type": "PullRequest",
    "itemId": "PVTI_REPLACE_WITH_VERIFIED_ITEM_ID"
  }
}
```

With `requireGreenReview: true`, entering `review` requires a non-draft pull request and a successful GitHub status check rollup for its exact current head. Missing or pending CI and issue-only links cannot establish that condition. The guard also applies when starting at review. Other projects may omit this option.

Every stage must map to a distinct configured Status option. The item must already be in the first stage. The scheduler rereads the linked item before launching each stage, checks the pinned project and mapping, and requires verified output with a handoff for transitions. The local stage may already be queued while the remote update is pending. An already matching destination is accepted without a write. Otherwise only the expected source can move. An explicit rejection route can return to an earlier stage. Completion never implies a merge or a move to `completedStatus`.

Inspect `flows[].board` for the link, last observed status, target, reason and check time. A conflicting status, changed configuration, archived item, closed project or failed verification prevents launch. Crew records the write intent before editing and reads GitHub again after the request. A concurrent external edit between reads is possible. If the result is uncertain, reconcile the actual item first. A confirmed manual retry of a refused pre-launch attempt rechecks the current stage and destination. It never repeats an uncertain write or reruns the preceding worker.

## Strict project policy

Merge the following property into the existing project `.crew/workflow.json`. Keep the project's stage labels, role assignments and transition rules. Before enabling this example, configure the board, review outstanding work and verify that both templates match the allowed paths.

```json
{
  "flowPolicy": {
    "strict": true,
    "requireBoard": true,
    "allowStandalone": true,
    "allowedPaths": [
      ["dev", "review", "qa", "docs"],
      ["review", "qa", "docs"]
    ],
    "requiredEvidence": {
      "dev": ["commit", "tests"],
      "review": ["verdict"],
      "qa": ["tests"],
      "docs": ["documentation"]
    }
  }
}
```

In strict mode the flow owns the task and recorded aliases. Manual status changes, launches and resumes cannot replace a reserved step. `allowStandalone` permits independent work under separate names. The regular status selector cannot set `done`. For a completed managed flow bound to a pull request, **Verificar merge y cerrar** requests local completion. Crew verifies the remote merge against the recorded PR head before recording closure. This action does not merge a PR or edit a board item. With `requireBoard`, supply an explicit verified board item for every flow. Review `ui_snapshot.flowPolicy`, `flowOwned`, `flowBoard` and `flows` before launching. Never infer a board item from a task name.

For a strict success or rejection, provide exactly one single-line JSON evidence object immediately before the final result line. Include exactly the required fields, with a concise `summary`, the actual 40-character `head` for a PR, and all fields required by the stage. Use nonempty strings of at most 1000 characters each. When configured, `tests` must be `passed` and `verdict` must be `approved` for success. For rejection use `tests` of `failed` or `passed` and `verdict` of `rejected`. For a PR, `commit` must be the same SHA as `head`. Replace the placeholders below with verified review facts.

```text
CREW_EVIDENCE: {"summary":"<review findings>","head":"<verified 40-character PR SHA>","verdict":"approved"}
CREW_RESULT: OK
```

Use `CREW_RESULT: BLOCKED` when checks or evidence are missing. Never invent an outcome. A completed flow by itself does not close a GitHub issue or merge a PR.

### Exceptional retry

When the configured rejection return limit is exhausted, inspect the blocked attempt in Flows. If `canAuthorizeRetry` is true and the owner explicitly requests an exception, launch the configured `supervisor` role manually through the project's session dialog, using its own session name. Supply the exact task, current `attemptId`, owner decision and reason. The supervisor must verify the project goal and evidence before calling `crew_authorize_flow_retry` with `task`, `attemptId` and a 10–500 character `reason`. Crew verifies the caller against the launched supervisor process. The operator and stage workers cannot grant this authorization.

The exception permits one retry of the same stage. It preserves the return count, CI requirements and evidence rules. It does not enqueue a job. Check the `retry-authorized` timeline event and the current attempt before separately confirming the retry in Flows or through `crew_retry_flow`. The owner may decline to proceed.

## Owner authorization before a stage

`flowPolicy.authorization` stops a flow before a stage until the owner has authorized the task and its repositories. See [authorizations](authorizations.md).

## Human approval for one action

Set `flowPolicy.approvalActions` in the project's `.crew/workflow.json` to opt in. The default is an empty array. This option also works when `strict` is false. Each identifier must be unique, start with a lowercase letter and contain only lowercase letters, digits, underscores and hyphens (64 characters maximum). Use exact identifiers, for example `["publish","force-push","jira-transition"]`. There are no wildcards or aliases. A grant to publish does not authorize a merge. Merge requires the explicit `merge` action in the list, a separate human decision and permission under the project's own rules.

Before acting, the stage ends its output with these two standalone lines. Replace the example values with the actual operation, verified local commit, impact and risks.

```text
CREW_APPROVAL_REQUEST: {"action":"publish","target":"team/tool:feature/ABC-17","commit":"1234567890abcdef1234567890abcdef12345678","summary":"Push the reviewed branch","risk":"Makes this revision visible to collaborators"}
CREW_RESULT: BLOCKED
```

The project adapter chooses the checkout root. Crew considers its Git repository and subrepositories up to two levels below it, excluding symlink directories, hidden folders and node_modules. Branches must be checked out locally. Exactly one repository must match before the SHA is checked.

- `owner/repo:branch` matches the owner and repository in the Git origin URL and the full branch name.
- `repo/branch` matches the repository name from origin, or the checkout directory name when origin is absent. Branch names may contain slashes.
- An exact ticket ID matching the flow task works with a single repository. In a multi-repository workspace qualify it as `ABC-17@team/tool:feature/ABC-17` or `ABC-17@tool/feature/ABC-17`.

The flow pauses in `approval`. The operator reads `ui_snapshot.pendingApprovals` and directs the user to the decision button in the local UI. Only the human decides there. MCP has no approval-writing tool. Approval permits one new attempt of the same stage, scoped to the task, action, target and commit. Crew checks local HEAD at authorization, dispatch and grant lookup. If HEAD changes, stop and request approval again.

The authenticated stage must read `crew_status().grant` immediately before acting and match all four fields. An absent or stale grant gives no permission. Use the authorized full SHA in the operation itself, never a movable HEAD, and verify the intended destination and any additional project safeguards. The grant records consent. It does not execute the operation, change external permissions or replace a required review.
