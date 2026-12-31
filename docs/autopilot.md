# Autopilot

The autopilot takes one task at a time from a GitHub Projects board to a pull request that a person can merge. It tells the owner only about things a person must do. It is off by default.

Fixed rules in `crew-ui/autopilot.mjs` decide what happens. Models only do the work: the stages of a flow, and one unblock job. The autopilot never merges, closes an issue or approves a pull request.

## Turn it on

1. Write `.crew/autopilot.json` in the project. Only `board` is required.

```json
{
  "board": {"owner": "my-org", "number": 2},
  "flow": "delivery",
  "checkouts": {"my-repo": "~/work/my-repo"},
  "requiredWorkflows": {"my-repo": ["CI"]},
  "note": "This machine hosts live services: run test suites with nice and at most 2 workers."
}
```

2. Check what it would do. This reads the board and the flow records and writes nothing:

```sh
node crew-ui/autopilot.mjs --dry-run /path/to/project
```

A second argument names another settings file, to try settings before saving them.

3. Press **Iniciar** beside the tickets, or switch **Piloto automático** on in **Acciones**. Only the owner's browser session can do this.

**Iniciar** asks for nothing. A pass runs at once, and the task it starts is opened for you; later tasks appear in the list without moving your selection. The same button then reads **Detener**. The form to start a session by hand is under **Sesión manual…** in the **⋯** menu. If another server owns the project's schedule, the task is taken on its next pass, within a minute. Crew records who turned it on and when, in `.crew/autopilot/switch.json`.

It needs the Claude project operator, as with `crew ui --global --claude` or an Etendo project. It runs in the server that owns the project scheduler, so `gh` must be signed in for that process, with access to the board (`project` scope) and the repositories.

Switching it off starts nothing more. A flow that is already running goes on to its end.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `board` | none | `owner` and `number` of the project board. Only cards from that owner's repositories count |
| `flow`, `model` | `delivery`, `sonnet` | What a new task is started with |
| `statuses.queue` | `["Dev"]` | Columns it takes new work from. A flow it owns also goes on from `statuses.dev` |
| `statuses.dev`, `ready`, `blocked`, `merged` | `Dev`, `Review`, `Blocked`, `Merged` | Columns it moves cards to |
| `statuses.reopen` | `["Review"]` | A card here goes back to `dev` when its pull request conflicts or fails checks. Set `[]` to leave these columns alone |
| `statuses.qa` | `QA` | Where people test. Only a merged or closed card leaves it, and a task with a card there is not taken, unless `reopen` names it |
| `requiredWorkflows` | `{}` | Per repository, the Actions workflows that must have a successful run on the head commit. Name them for CI that only runs by `workflow_dispatch` |
| `note` | empty | One line of up to 300 bytes about the project, given to every flow the autopilot starts and to every unblock job |
| `frozen` | `["Plan","Approval","Doc"]` | Columns it never touches |
| `maxAttempts` | `3` | Starts, retries, restarts and unblock jobs per task and head commit. A task also stops after three times this number across commits |
| `exclude` | `[]` | Task keys (`repo-12`) or cards (`repo#12`) to leave alone |
| `requireUnassigned` | `true` | Do not take an assigned card that has no flow yet |
| `checkouts` | `{}` | Local checkout of a repository, named in the task prompt. Required for the repository of a pull request that differs from the issue's |

A card with any value in `Execution` is never touched.

## How it works

The server makes a pass every minute. It reads the board at most every five minutes, or sooner when a flow changes, also while a flow works. Passes never overlap, and a failed pass waits longer each time, up to thirty minutes.

An issue and the pull requests that close it are one task. A pull request in another repository is read and worked on there, with that repository's `checkouts` and `requiredWorkflows`. A task with open or merged pull requests in several repositories, or with one in another repository that has no checkout, is not taken; a dry run says why. When no agent is working in the project, it takes the next task from the queue: pull requests nearest to ready, then pull requests with conflicts, then issues without one, oldest first. Pull requests from forks are skipped.

One agent works at a time. A flow that waits for a GitHub check has no agent, so another task starts, with at most three flows waiting. When the check answers and another agent is working, the result is saved and the flow goes on when that agent stops, before a new task is taken. This holds while the autopilot is on, and for the flows it started also after it is switched off. A retry, approval or answer you give yourself is not held back.

Beside the tickets, under **En cola**, and in **Acciones** you see what the last pass read: the running task, the tasks in the order they would be taken, what waits for GitHub and since when, and what needs you. With the autopilot off the list stays, dimmed, as last read. The page never asks GitHub.

A flow is the autopilot's own when the autopilot started it, launched work on it or moved its card to `statuses.dev`. Such a flow goes on while its card is in the queue or in `statuses.dev`, also when `statuses.dev` is not a queue column. A card a person moves elsewhere stops it.

When the flow of a task it can take is blocked:

| What happened | What it does |
|---|---|
| No result line, or missing evidence | Retries the stage once, then discards the flow and starts again |
| Return limit reached | Discards the flow and starts again with the last findings |
| `CREW_RESULT: BLOCKED` | Queues one unblock job, retries the stage if it succeeds, then starts again |
| A pending approval or a design question | Asks for a person |
| The same reason a third time on the same head commit | Asks for a person |

The unblock job runs with the limits of a flow stage: the project's `flowPolicy.agentCommands`, no skipped permissions and no Crew tools. Up to three pending `manual` proposals that the blocked task filed go to the job as data. When the job succeeds, **Acciones** lists those as resolved by the autopilot, with nothing to accept or reject; the others stay pending. Its record is not changed, so it is never counted as the owner's decision. Proposals of other kinds stay for the owner.

Agents say what blocks them first, so Crew keeps the first 2000 characters of a `CREW_RESULT: BLOCKED` answer. The unblock job, the retry, the restart and the step for a person read that start.

A retry and the unblock job get `note` as it is now. If you change or remove it, the retried flow is told that it replaces the earlier one.

## When it needs a person

It moves the card to `Blocked`, writes one comment in Spanish with the reason and the step, and shows the task in **Acciones** under **Necesitan tu atención**. It updates that same comment later instead of adding more. Then it takes the next task.

After an unblock job, the step is the one `PASO:` line the job ends with. Without a usable one, it is the first sentence of its answer. The full answer stays in the job's conversation.

Do the step, then either move the card back to the queue or press **Ya lo hice, continuar**. The button moves the card to `statuses.dev`, or to the first queue column when the task has no flow and `statuses.dev` is not a queue column.

A flow you [stopped](flows.md#stopping-and-relaunching-a-flow) shows **Detenida por ti**: the autopilot does not restart, retry, unblock or move it until you relaunch it. A relaunch is your act, and the task's attempt limits start over.

## Board upkeep

From facts only: a merged or closed card goes to `merged`; a task with a running flow goes to `dev`; a finished flow whose pull request is open, not draft, mergeable and green goes to `ready`. An issue follows its pull request forward; it goes back to `dev` only for a running flow, a conflict or a failing check. Green is judged on the exact head commit: the latest run of each Actions workflow, including runs started by `workflow_dispatch`, plus the other checks and statuses. Nothing may be failing or running, something must have succeeded, and every workflow in `requiredWorkflows` needs a successful run. A skipped or neutral run alone is not a success. If the runs cannot be read, the checks count as pending. If a person moves a card, the autopilot leaves it there until something about the task changes.

## Limits

Agents run as your system user. A shell command in a flow stage or unblock job can write files under `.crew`, including the autopilot's. The same limit applies to the rest of Crew.

A [Crew Factory stage](flows.md#running-a-stage-with-crew-factory) that waits for you to approve its plan still counts as working: the autopilot does not ask for you and takes nothing else until you decide in **Flujos**. In an Etendo project it cannot start a flow with a Factory stage, because it does not choose the repository.
