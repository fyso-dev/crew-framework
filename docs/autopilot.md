# Autopilot

The autopilot takes one task at a time from a GitHub Projects board to a pull request that is ready to merge, and merges it where you [allow it](#merge). It tells the owner only about things a person must do. It is off by default.

Fixed rules in `crew-ui/autopilot.mjs` decide what happens. Models only do the work: the stages of a flow, and one unblock job. The autopilot never closes an issue or approves a pull request. No agent merges: only the server does, and only with [`merge`](#merge) set.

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

A second argument names another settings file, to try settings before saving them. With `merge` set, the output also says which finished tasks it would merge, and why not the others.

3. Press **Iniciar** beside the tickets, or switch **Piloto automático** on in **Acciones**. Only the owner's browser session can do this.

**Iniciar** asks for nothing. A pass runs at once, and the task it starts is opened for you; later tasks appear in the list without moving your selection. The same button then reads **Detener**. The form to start a session by hand is under **Sesión manual…** in the **⋯** menu. If another server owns the project's schedule, the task is taken on its next pass, within a minute. Crew records who turned it on and when, in `.crew/autopilot/switch.json`.

It needs the Claude project operator, as with `crew ui --global --claude` or an Etendo project. It runs in the server that owns the project scheduler, so `gh` must be signed in for that process, with access to the board (`project` scope) and the repositories.

Switching it off starts nothing more. A flow that is already running goes on to its end.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `board` | none | `owner` and `number` of the project board. Only cards from that owner's repositories count |
| `flow`, `model` | `delivery`, none | What a new task is started with. Without a `model`, the [flow routing](flows.md#model-and-effort) decides |
| `statuses.queue` | `["Dev"]` | Columns it takes new work from. A flow it owns also goes on from `statuses.dev` |
| `statuses.dev`, `ready`, `blocked`, `merged` | `Dev`, `Review`, `Blocked`, `Merged` | Columns it moves cards to |
| `statuses.reopen` | `["Review"]` | A card here goes back to `dev` when its pull request conflicts or fails checks. Set `[]` to leave these columns alone |
| `statuses.qa` | `QA` | Where people test. Only a merged or closed card leaves it, and a task with a card there is not taken, unless `reopen` names it |
| `requiredWorkflows` | `{}` | Per repository, the Actions workflows that must have a successful run on the head commit. Name them for CI that only runs by `workflow_dispatch` |
| `note` | empty | One line of up to 300 bytes about the project, given to every flow the autopilot starts and to every unblock job |
| `frozen` | `["Plan","Approval","Doc"]` | Columns it never touches |
| `maxAttempts` | `3` | Starts, retries, restarts and unblock jobs per task and head commit. A task also stops after three times this number across commits |
| `exclude` | `[]` | Task keys (`repo-12`), cards (`repo#12`) or whole repositories (`repo#*`) to leave alone. A task or issue of an excluded repository gets no work, no move, no comment and no merge. A pull request there, beside others of the task, is [set aside](#pull-requests-in-several-repositories). A pull request or an issue named by number (`repo#12`, `repo-12`) leaves its whole task alone, with a card or without one, so no merge closes that issue |
| `statuses.queued` | the first of `queue` | The column `enqueue` puts cards in. It must be one of `queue` |
| `enqueue` | none | [Fill the queue](#fill-the-queue) with open issues: `max`, `from`, `repositories`, `skipLabels` |
| `merge` | `{}` | Per repository, the base branches it may [merge](#merge) into, such as `{"my-repo": ["main"]}` |
| `requireUnassigned` | `true` | Do not take an assigned card that has no flow yet |
| `checkouts` | `{}` | Local checkout of a repository, named in the task prompt. Required for the repository of a pull request that differs from the issue's. Their order is the order a task's pull requests are merged in |

A card with any value in `Execution` is never touched.

## Fill the queue

`crew autopilot enqueue --state-root <project> [--dry-run] [--json]` is one shot, for a scheduler. It adds open issues to the board and puts them in `statuses.queued`. It starts no agent. It does nothing, and ends well, without an `enqueue` block:

```json
"enqueue": {"max": 3, "from": ["Plan"], "repositories": ["my-repo"], "skipLabels": ["epic"]}
```

`max` (3) is the most tasks waiting in the queue, those already there included. `from` (`["Plan"]`) are the columns it may take cards from, also a frozen one, for this command only; cards without a status and issues without a card count too. `repositories` defaults to the keys of `checkouts`: no other repository's issues are queued.

An issue is queued only when it is open, its author is an owner, member or collaborator, it has no assignee, label of `skipLabels`, `Execution`, exclusion, open or merged pull request, or flow (a discarded one does not count), and none of its task's cards is in another column. Cards of the board go first, then issues without one, oldest first. Every waiting card of a task moves with it and counts once; when one of its issues cannot be queued, none does, and neither while a closed card of it stays in a frozen column. If GitHub fails between the cards of a task, a later run moves the rest, in the same place of the queue; not when a person moved one of them meanwhile. Each issue and card is read again right before writing. Runs can overlap and repeat: one holds a lock, and adding a card that exists returns that card.

If your board sets a status on every card it receives, name that column in `from`.

## How it works

The server makes a pass every minute. It reads the board at most every five minutes, or sooner when a flow changes, also while a flow works. Passes never overlap, and a failed pass waits longer each time, up to thirty minutes.

An issue and the pull requests that close it are one task. A pull request in another repository is read and worked on there, with that repository's `checkouts` and `requiredWorkflows`. A task with an open pull request in another repository that has no checkout is not taken; a dry run says why. When no agent is working in the project, it takes the next task from the queue: pull requests nearest to ready, then pull requests with conflicts, then issues without one, oldest first. Finishing comes first: a task with a flow or a pull request goes before one that would start from nothing. With `merge`, a pass moves the cards of finished tasks and judges their merge before it chooses, so a task that needs another round is taken up before a new one; after a merge the choice waits for the next pass, which reads the board again. Pull requests from forks are skipped.

### Pull requests in several repositories

A task may have one open pull request per repository, in several repositories at once, whether each closes the issue or says `Part of`. Two open ones in the same repository ask a person, who is told which.

- A round is given all of them, with each one's checkout, branch, head and failing checks, within the prompt limit: when space runs out the details are cut, never the names or the rules. What is wrong with each is kept too while it fits; with too many pull requests one sentence tells the agent to check each for conflicts, checks, threads and draft. If even that does not fit, no flow starts and a person is asked. With more than one checkout, the prompt allows a new pull request in another repository of the issue.
- The task is ready only when every one is ready. A conflict, a failing check or a draft in any of them starts a round; it waits for checks only when nothing else needs work. A push to any of them counts as a new head for the attempt limits.
- They are [merged](#merge) in the order of `checkouts`, one per pass. Nothing in an issue or a description changes that order: put a repository that others depend on first.
- A pull request in an excluded repository is never worked on or merged, its card is not touched, and it does not hold the others back. With no open or merged one elsewhere, the whole task is left alone. While one of them is open and the issue stays open after the others are merged, the task is not done: it waits, says which one is left, and starts no round for it.
- The page shows each with its link and state: ready, checks running, needs something, merged or excluded.

### A pull request that does part of an issue

GitHub links a pull request to an issue only when it closes it. For a task that has a flow, the autopilot reads every issue of the task, with a card or not: the pull requests that close it, and its cross references, where it takes a pull request that closes nothing only when all of this holds:

- Its description has a line of its own that says `Part of #n` (in its own repository), `Part of owner/repo#n` or the issue's address, and names no other issue. A mention, a quote or code does not count.
- Its author is an owner, member or collaborator, it is not from a fork, it closes no other issue, and its repository is in `checkouts`.
- It was opened while a flow of the task ran, a later round was given it, or, while open, its branch was last pushed during a flow.

One open pull request like that per repository is the task's, with everything that applies to any other, the [merge](#merge) conditions included (read again right before merging). With several in one repository, it asks a person and names them. In an excluded repository it is never merged and no round is started for it.

Merging the last open one when it is a part leaves the issue open: unless a pull request that closes the issue was merged too, its card does not go to `statuses.merged`, the task does not show **Mergeada**, and one more round does what is left, told which parts are merged and which repositories are excluded. This also applies to a part a person merged, and to an issue that was reopened after an older merge. A task with several issues is done only when each one is closed or was closed by what was just merged. A round that adds no pull request is not repeated: a person is asked, with what is merged and what is missing. The rounds count towards `maxAttempts`. The prompt asks agents to write the `Part of` line.

One agent works at a time. A flow that waits for a GitHub check has no agent, so another task starts, with at most three flows waiting. When the check answers and another agent is working, the result is saved and the flow goes on when that agent's stage ends, before that flow's next stage and before a new task is taken. The flow that stood aside goes right after it: they take the slot in the order they began to wait, so later checks cannot postpone it. If the one whose turn it is does not start while the slot stays free for a minute, the next one goes. This holds while the autopilot is on, and for the flows it started also after it is switched off. A retry, approval or answer you give yourself is not held back.

While the autopilot is on, each task it will take is a row of the ticket list with the status **En cola** and its position, also in the ticket's own view. When it starts, its card moves to `statuses.dev` at once and the row shows its real stage. A task the autopilot merged says **Mergeada**. Beside the tickets, under **Piloto automático**, you see the running task, what waits for GitHub and since when, and what needs you. **Acciones** also lists the queue in order. With the autopilot off both lists stay, dimmed, as last read. The page never asks GitHub.

A flow is the autopilot's own when the autopilot started it, launched work on it or moved its card to `statuses.dev`. Such a flow goes on while its card is in the queue or in `statuses.dev`, also when `statuses.dev` is not a queue column. A card a person moves elsewhere stops it.

A task with an open card in the queue and another card in a `frozen` column is not taken, such as after an enqueue that stopped half way. **En espera** names the card and its column; move it to the queue to go on.

When the flow of a task it can take is blocked:

| What happened | What it does |
|---|---|
| No result line, or missing evidence | Retries the stage once, then discards the flow and starts again |
| Return limit reached | Discards the flow and starts again with the last findings. A stage with [`smallFixes`](flows.md#one-last-round-for-small-findings) may first send small findings back one last time |
| `CREW_RESULT: BLOCKED` | Queues one unblock job, retries the stage if it succeeds, then starts again |
| A pending approval or a design question | Asks for a person |
| A [token limit](flows.md#token-limits) | Asks for a person; no retry, restart or unblock job |
| A missing [owner authorization](authorizations.md) | Asks for a person; no retry, restart or unblock job. The stage continues by itself once a row covers it |
| The same reason a third time on the same head commit | Asks for a person |
| A Factory stage found the [base failing its checks](flows.md#checks-on-the-unchanged-base) | Asks for a person; no retry, restart or unblock job, and no task starts from nothing. **Ya lo hice, continuar** or your retry runs the check again |

The unblock job runs with the limits of a flow stage: the project's `flowPolicy.agentCommands`, no skipped permissions and no Crew tools. Up to three pending `manual` proposals that the blocked task filed go to the job as data. When the job succeeds, **Acciones** lists those as resolved by the autopilot, with nothing to accept or reject; the others stay pending. Its record is not changed, so it is never counted as the owner's decision. Proposals of other kinds stay for the owner.

Agents say what blocks them first, so Crew keeps the first 2000 characters of a `CREW_RESULT: BLOCKED` answer. The unblock job, the retry, the restart and the step for a person read that start.

### Diagnosis and earlier cases

The unblock job gets the stop reason and its code, what the agent said, the failed check of the blocked Factory attempt when there is one, and up to five earlier cases. It names the cause in one `CREW_CASE:` line. This adds no permission or command; the cause can only limit what happens next:

| Cause | The job ends with `DONE` | `NEEDS_PERSON` or `FAILED` |
|---|---|---|
| `environment` (machine, tools or access) or `request` (the task) | Retries the stage | As above |
| `crew` (a defect of Crew), `decision` (a decision is missing) or `drop` (abandon the task) | No retry: asks a person | `NEEDS_PERSON` asks a person, naming the cause; `FAILED` as above |

Without a usable line, nothing changes. A case is recorded only when the job ended with `DONE` and a later attempt of that stage got past its block. It is offered again for the same stage and block code; once it worked twice, for any block of the project.

Cases live in `.crew/autopilot/cases.json`, at most 100, dropping the least used and oldest first. Edit or delete an entry there to correct it. Their text comes from agents and issue authors, so a job gets it as untrusted data, as a hint to verify. It is not kept in [`crew memory`](markdown-memory.md), whose search needs QMD, whose notes expire and which counts no successes.

A retry after the template or workflow changed [relaunches the flow](flows.md#after-the-template-or-workflow-changed) on the current definition, and starts no attempt limit over.

A retry and the unblock job get `note` as it is now. If you change or remove it, the retried flow is told that it replaces the earlier one.

## Merge

Off by default. `merge` names, per repository, the base branches the autopilot may merge into. Only the server's pass merges, only while the autopilot is on, one pull request per pass, with a merge commit when the repository allows it and a squash otherwise. Everything below is read again right before merging, and what cannot be read counts against it. A failed read holds back its own task only, which waits saying so, while the others and new work go on; a GitHub rate limit stops the whole pass. When what a sent merge left cannot be read, nothing else is merged until it can.

- The pull request is open, not a draft, not from a fork, into a listed base and without conflicts.
- Every other open pull request of the task passes all of these conditions too, each on its own head, or none is merged. With several, one into a base that is not listed asks a person. So does a task with two open ones in a repository, one of its own in a repository without a checkout, or more linked pull requests than can be read.
- Its checks are green, `requiredWorkflows` included. A check GitHub refused to start, for billing for example, is not green.
- No unresolved review thread (a cut list counts as unresolved) and no review asking for changes.
- The authors of the pull request and of every linked issue are owners, members or collaborators.
- The latest flow of the task is completed and its checking stages saw this exact head. The writing stage is the last one that a later stage returns to with `onRejected` (`dev` in the delivery flow, after context and planning). GitHub must have recorded the head as the branch's latest push before the last time that stage succeeded, every later stage must have succeeded after that, and the flow was given that pull request or it was opened between the flow's start and its last stage. A push made during review, QA or ship is not verified. The head is recorded in `.crew/autopilot/state.json` when the flow is seen completed. A flow where no stage is returned to is never merged: it asks for a person.
- The issues it closes are read again, with every pull request that closes or is part of each one: a new one, or one of an issue without a card that the task does not have, stops the merge. An issue closed with nothing of the task merged, or as not planned or duplicate, stops it too and asks a person. An issue the merge would close without being one of the task's is held to the same, `exclude` included.
- With several pull requests, after all of them passed, the one about to be merged is checked whole again, last.
- Every card of the task is in `statuses.ready`, none has `Execution`, the task is not excluded, waits for no person and has no pending proposal in **Acciones**; while that store cannot be read whole, nothing is merged.
- No check of any listed base of that repository fails or is running. A failing one stops every merge in the repository and shows once under **Necesitan algo de ti**, until it passes.

With several pull requests, one is merged per pass and every one still open is checked again before the next. While a base the task was already merged into is red or running its checks, the rest waits. If a later one fails a condition, it stops there: the task stays open and says which are merged and which are not, also when GitHub already closed the issue. Moving the issue card out of `statuses.ready` (or `statuses.merged`, where GitHub may put a closed issue) stops the next merge.

A task whose flow is the autopilot's, or that it merged something of, and that is half done is followed until nothing of it is left open, although its issue is closed. If its card is where no work is taken from, such as `statuses.blocked` or a column of your own, a person is asked. It is left as it is when a card of it is in a frozen column or has `Execution`, when its issue is assigned and the autopilot did not start it, and while an open card stays where a person moved it and nothing about the task changes.

After a merge, if an issue of the task cannot be read, nothing is done with the task until it can: no round, no move and no request.

A new commit after the flow finished, or unresolved threads, give the task one more round, and then a person. A round on a pull request is told to reply to each review thread it addressed, naming the commit, and to resolve it, leaving open only what needs a person; the autopilot itself resolves none. A rejected merge is tried again up to `maxAttempts` times, then asks for a person, as do a review asking for changes, an outside author and a branch rule that blocks the merge. Once no pull request of the task is left open, and its issue is closed or one that closes it was merged, every card of the task goes to `statuses.merged` (not after only [a part](#a-pull-request-that-does-part-of-an-issue)); no issue is closed. Each merge is recorded with task, pull request, head, merge commit and time in the state file and the activity log, also when the task was excluded after the merge was sent; its cards are then left alone. A card left in `statuses.blocked` of a task with a pull request into a listed base is not moved to `statuses.ready`.

When someone else merges every pull request of a task and no issue of it is open, its unfinished flow ends as `El PR se mergeó fuera del flujo`, shown as **Mergeada**: no agent is launched, and a stage already working finishes first. No approval, review or evidence is recorded for it, so a strict project's flow stays blocked and says so. A flow that waits for an approval or an answer is left to the person. So is one started or relaunched after the merge, and an open pull request of the task in a repository without a checkout asks a person instead.

The push time comes from GitHub (`GET /repos/{owner}/{repo}/activity`, the one REST call) and the stage time from this machine's clock, with ten seconds of margin: keep the clock synchronized. Branch protection is still your last gate: an account that administers a repository can be allowed by GitHub to bypass it.

## When it needs a person

It moves the card to `Blocked`, writes one comment in Spanish with the reason and the step, and shows the task in **Acciones** under **Necesitan tu atención**. It updates that same comment later instead of adding more. Then it takes the next task.

After an unblock job, the step is the one `PASO:` line the job ends with. Without a usable one, it is the first sentence of its answer. The full answer stays in the job's conversation.

Those two clear the request and the attempt limits, and so does what a person does to the task's flow: deciding an approval, answering, retrying on the page or from an operator turn a person is in, or discarding it and starting another. A new commit or anything else an agent does never does, and neither does a supervisor's authorization or a scheduled or delegated operator turn. After a person's act the blocked card goes back to `statuses.dev`; while the flow still waits for a person or is blocked, the card stays and the request says why. None of this clears the request while a card of the task has `Execution` (it is done once that is removed), or while the card is where nothing would take it from, such as `Review` with an approval still pending. Do the step, then either move the card back to the queue or press **Ya lo hice, continuar**. The button moves a blocked card, or a half done task's card from a column of your own (not an open one in QA), to `statuses.dev`, or to the first queue column when the task has no flow and `statuses.dev` is not a queue column. A pass runs at once, and the card says what became of the request: started, behind the task in progress, or asked again with the reason. With the autopilot off the request is kept and applied when you press **Iniciar**.

The latest thing a person does wins, and moving a card to `statuses.blocked` is one. It withdraws a pending **Ya lo hice, continuar**, card move or flow decision of the task, also one seen in the same pass, and while the card stays there nothing of the task is moved, started, retried or merged. A later act counts again: the button, moving the card out, or deciding or retrying its flow. GitHub's time of the status change tells that a card was put back, even while the autopilot was off.

A flow you [stopped](flows.md#stopping-and-relaunching-a-flow) shows **Detenida**: the autopilot does not restart, retry, unblock or move it, or merge its pull request, until you relaunch it, and `crew autopilot enqueue` leaves its task where it is. A stop is not one of the acts above: it clears no request and releases no card held in Blocked, and the button or a card moved back waits too. The relaunch is your act: it answers what was asked, and the task's attempt limits start over.

## Board upkeep

From facts only: a merged or closed card goes to `merged`, as do the cards of a task the autopilot merged; a task with a running flow goes to `dev`; a finished flow whose every open pull request is not draft, mergeable and green goes to `ready`. An issue follows its pull request forward; it goes back to `dev` only for a running flow, a conflict or a failing check. Green is judged on the exact head commit: the latest run of each Actions workflow, including runs started by `workflow_dispatch`, plus the other checks and statuses. Nothing may be failing or running, something must have succeeded, and every workflow in `requiredWorkflows` needs a successful run. A skipped or neutral run alone is not a success. If the runs cannot be read, the checks count as pending. If a person moves a card, the autopilot leaves it there until something about the task changes.

## Limits

A refused CI run (billing) is treated as a failing check: the autopilot tries to fix it like any other. Exclude the repository while that lasts.

Agents run as your system user. A shell command in a flow stage or unblock job can write files under `.crew`, including the autopilot's. The same limit applies to the rest of Crew.

A [Crew Factory stage](flows.md#running-a-stage-with-crew-factory) that waits for you, to approve its plan, to answer a result without changes or to **Reanudar** a pause, does not count as working once it recorded that nothing of it runs: the autopilot asks for you once and takes the next task meanwhile. If you answer while that other task works, your answer is saved and the stage goes on when it is its turn, before a new task is taken. In an Etendo project it cannot start a flow with a Factory stage, because it does not choose the repository.
