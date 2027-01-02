# Pull request feed

`crew pr-feed` looks at the cards of a GitHub project that are assigned to you and starts, one at a time, a [validation of an existing pull request](flows.md#validating-an-existing-pull-request) and, with a [ticket queue](#ticket-queue), the development of the tickets you list. It judges nothing: Crew Factory works and validates, and you merge. You also approve each plan, unless the policy or the ticket makes [plan approval automatic](flows.md#running-a-stage-with-crew-factory).

It never merges, approves, closes or comments on a pull request, never edits issues or the board, never pushes, never approves a plan and never stops or retries a run. It writes only under `.crew`.

## Configure

The project needs what a validation needs: a `pullRequest` policy per repository in `.crew/factory.json` and a flow with a single Factory stage. Then add `.crew/pr-feed.json`. These fields are required, `tickets` is the only optional one, and unknown ones are refused.

```json
{
  "project": {"owner": "etendo-ai", "number": 3},
  "statuses": ["Requiere humano", "Completado"],
  "assignee": "your-github-login",
  "flow": "validar-pr",
  "repositories": {"etendo-ai/etendo_schema_forge": "schema-forge"}
}
```

`repositories` maps each accepted GitHub repository to its name in `.crew/factory.json`. `gh` must be logged in with access to the project.

A pass checks these settings before it reads GitHub and fails if `flow` does not exist or has anything but one Factory stage, or if a mapped name has no `pullRequest` policy or its policy is for another GitHub repository.

## Ticket queue

`tickets` adds work on cards that have no pull request yet. Without it the feed only validates pull requests.

```json
"tickets": {
  "flow": "factory",
  "minFreeGb": 6,
  "queue": [{"ticket": "ETP-6975", "repository": "schema-forge", "brief": ".crew/pr-feed/briefs/ETP-6975.md"}]
}
```

- `queue` is your list, in your order. A card that is not in it never starts.
- `repository` is a name in `.crew/factory.json` with a `task` policy. Its GitHub repository and base branch come from `.crew/repositories.json`, or from `.crew/tools/pr-batch.repos.json` without it, as in [repository preparation](launch-adapters.md#repository-preparation-preview).
- `brief` is a file you write inside `.crew`, of up to 1800 bytes and without links. It is the only requirement text the feed passes, as with `crew start --prompt`; the text of the GitHub issue is never passed. It is not the only text Factory sees: it also reads `.crew-ticket/issue.md`, `brief.md` and `context.md` from the ticket worktree, when present, as reference data. Keep the brief while the ticket is listed: every pass checks it.
- `flow` needs exactly one Factory stage.
- `minFreeGb` is optional. With less free space (in GiB) on the volume of `worktrees/`, nothing starts, pull request validations included, and you are told once. It is separate from the project's [`limits.minFreeGb`](flows.md#free-disk-space), which also refuses a start: with both, each one applies.

The queue comes after every pull request, except one [whose start failed](#when-a-start-does-not-happen). A ticket starts only if one card that names it is assigned to you, in a configured column, open and without an open pull request; a card with an open one is followed as a pull request. The card is the one whose title names the ticket, or else the one whose body names only it. A ticket is also skipped, with the reason:

- if all the pull requests of its card are merged;
- if it has or had a flow, or a session is working on it: nothing is replaced;
- if it already has a worktree and the target repository there has uncommitted or untracked files, or its `HEAD` or `feature/ETP-n` has commits that are not in `origin/<base>`, or it cannot be inspected. That work is yours, and the check only reads;
- if it has no worktree yet and `feature/ETP-n` has commits that are not in `origin/<base>` in any repository `bin/worktree` prepares (`.`, `schema-forge`, `schema_forge_core` and `modules/com.etendoerp.go`): the local branch, the fetched one, or the one `git ls-remote` shows in `origin`, fetched or not. `bin/worktree` would resume it and merge the base into it, so the run would take that work in and the branch would move. The skip names the repository. No answer from `origin` fails the pass.
- if GitHub has an open pull request of that repository whose head branch is `feature/ETP-n` or whose title names the ticket, linked to the card or not. A list GitHub does not give fails the pass.

Each ticket is started once. While its run waits for a plan or an answer, or has stopped moving, the queue waits. It also waits while a session is still working on the ticket, however the run ended: Crew blocks a run it cannot verify too. A session that outlives a completed or discarded run keeps everything waiting, pull requests included: after 60 minutes, or at once when its lock cannot be verified, you are told once which ticket and lock. A completed run is announced. A blocked one is announced, left as it is, and the queue goes on with the next. To repeat a ticket, retry or start it yourself; if you retry a blocked one, the feed waits for it again before starting anything else.

A start that fails is not a run: it [holds the feed](#when-a-start-does-not-happen), and the ticket is tried again. So does a pass that died while `bin/worktree` ran and left half a worktree.

### Where a new worktree would come from

To look up the branches of a ticket without a worktree, every one of those four repositories needs its base in `.crew/repositories.json` (or `.crew/tools/pr-batch.repos.json` without it), and a source checkout, which is the one the worktrees of other tickets use. Partial ticket folders and sparse checkouts count for this, though no stage runs in a sparse one, and the four repositories may be spread over several folders. A repository in no folder is named in the message: create a worktree that contains it. A repository without any such worktree, or whose worktrees come from different checkouts, cannot be looked up, and that is never read as "no branch": no ticket without a worktree starts, and you are told once which repository and why. Pull requests are still validated, and so are queued tickets that already have a worktree. To start the queue on a clean workspace, create one worktree with `bin/worktree`.

### When the base fails its checks

Before a queued ticket starts, the feed runs the Factory checks of its repository (`task.checks`, install command included) on the unchanged base commit of `origin`, in a fresh worktree. If they fail, no ticket starts, no worktree or flow is created, and you are told once with the command, how it ended and its last lines. Pull requests are still validated. The result is kept in `.crew/base-checks/` for that repository, commit and check list, so a new base commit or a changed list releases the queue by itself. For a fix outside Git, such as a login, a cache or a missing dependency, run `crew pr-feed --recheck`. When a queued run ends blocked, the base is checked again before the next ticket. `--dry-run` runs nothing and says whether the base is verified, failing or not checked yet. The same check runs in the [Factory stage](flows.md#checks-on-the-unchanged-base), where `"baseChecks":"off"` is described.

### When the queue stops

Going on after a broken login or a broken machine would only use up the list. No more tickets start, and you are told once, when:

- a queued run is blocked and Factory never produced its plan; or
- two queued runs in a row end blocked. A completed run starts the count again.

It is released when you retry or discard one of those runs, or edit `tickets.queue` in `.crew/pr-feed.json`. Pull requests are still validated meanwhile.

## Before you enable the queue

A queued run from start to end has not yet been proven with the real `bin/worktree`, SSH origins and a scheduled pass.

- Each of the four repositories has a [declared base and one source checkout](#where-a-new-worktree-would-come-from).
- `crew pr-feed --dry-run` names what you expect.
- Take one listed ticket from start to finish before you list more.

## Run

```bash
crew pr-feed --state-root <workspace> --dry-run   # what it would start; writes nothing
crew pr-feed --state-root <workspace>             # one pass
crew pr-feed --state-root <workspace> --recheck   # repeat a failed check of the base
```

`--json` prints the whole result. `--notify` shows a macOS notification when something waits for you, when a pull request ends validated or corrected, and on a new failure. A notice counts once it was shown: a pass without `--notify`, or a notification macOS does not accept, leaves it for the next pass. The exit code is 0 for any normal outcome, including nothing to do, and 1 for a failure such as GitHub being unreachable or a worktree that cannot be created. An unreadable board is a failure, never an empty board. One card or pull request that GitHub will not give, such as a link to a repository you lost access to, fails every pass: the message names it, so you can unlink it or restore access.

`--dry-run` does not ask Crew whether it would accept the start, so a real pass can still refuse it and continue with the next pull request.

## What a pass does

1. If another pass is running, it reports `busy`. If the autopilot is on, or `.crew/autopilot/switch.json` cannot be read, it reports `autopilot-on`; an unreadable switch also waits for you, to repair or delete it. It does not follow the run it started either, which goes on by itself. The switch is read again where a run is reserved, so switching the [autopilot](autopilot.md) on while a worktree is created starts nothing, and the autopilot in turn takes nothing while a run of the feed is at work. Switching it off leaves its own flows running, and the feed [waits for them](#waiting-for-other-flows). The autopilot never retries or discards a run of the feed.
2. If the run it started is unfinished, it starts nothing: `in-progress`, or `needs-person` when the plan waits for you, its Factory stage is paused or the run is blocked. A stage whose saved answer waits for the agent slot is `in-progress`. A blocked validation holds the feed until you retry or discard it; a blocked queued ticket does not, unless [the queue stops](#when-the-queue-stops). A run that has not moved for 30 minutes while starting, queued or advancing is `needs-person` too, and so is a running one after 3 hours without any change in the run or in Factory's record of it: check that Crew is open. A run that is still stopping 30 minutes after the stop was requested is `needs-person` with the reason the stop has not finished, or, with none recorded, asks you to check that Crew is open. The feed keeps waiting for the stop to finish.
3. It reads the cards in the configured columns, open or closed, in column order and then board order. Their pull requests are the closing references and the links inside the `<!-- board-sync:pr -->` section of the issue.
4. It drops, with its reason, every pull request that is closed, a draft, from a fork, in another repository, whose branch and title do not name exactly one `ETP-n`, or whose ticket has an unfinished flow.
5. It reads the board and the pull request again and starts the flow. A completed run of the same ticket moves to `.crew/flows/completed/`, so a ticket with pull requests in two repositories is validated one after the other.
6. With no pull request to start, it takes the first ticket of the queue that can start.

The board is read at most twice: the second read happens before the first start and serves the later cards.

### Waiting for other flows

The feed starts nothing while the flow of another task is starting, queued, running, advancing or stopping, whoever started it: the autopilot before it was switched off, or you by hand. It does not wait for a flow that is blocked, stopped, or waiting for CI or for a person. The pass reports `in-progress` with that task, before it checks or creates anything, and `--dry-run` says the same. It reports `needs-person` once that flow has not moved for the same time as a run of the feed. For a stopping flow the 30 minutes count from the stop request, whatever is written afterwards, and the feed still starts nothing: its agent may be alive. The question is asked again where the run is reserved, so a flow that starts while a worktree is created still comes first. The worktree stays for a later pass.

## When a start does not happen

The same applies to pull requests and to queued tickets.

- Crew refuses it before touching the worktree: the pass says why and tries the next one. If every one is refused, the result is `refused`, with their number and the first reason.
- It fails while creating the worktree or later: the pass stops with `failed` and exit code 1. Until this is resolved, later passes start nothing and report `needs-person`, so one broken machine does not leave a partial worktree per pull request or use up the queue. It is resolved once the ticket worktree is usable or there is none, or what it was for moves on: the pull request gets new commits or leaves the configured columns, or the ticket can no longer start or is taken off the queue. A failure that left no worktree behind is therefore tried again on the next pass.
- A pull request or ticket whose start failed this way goes after every other pull request and ticket until it starts, or the pull request gets new commits, the oldest failure first. One ticket that cannot get a worktree does not keep the rest waiting. Each pass still makes one start and stops at its first such failure.

A head is handled once: validated, corrected and published by Crew, or rejected by you (you discarded its run). A head that a run you started with `crew start --pull-request` validated or published counts too, while that run is the ticket's current one. New commits make it eligible again. `.crew/pr-feed/state.json` keeps this; delete it only to start over.

The runs advance only while the Crew server of the project is running (`crew ui`).

## Schedule

```bash
crew pr-feed --state-root <workspace> --print-dag > <your Dagu DAGs folder>/crew-pr-feed.yaml
```

The DAG runs every 10 minutes and calls `crew pr-feed --notify` with absolute paths. Two passes never work at once, whatever Dagu does. It carries the `PATH` of the shell that printed it, which `gh`, `git` and `bin/worktree` use: print it again if those move. Crew does not install it.

A board with many completed cards costs many GitHub reads. A refresh stops with a failure after 100 requests or two minutes.
