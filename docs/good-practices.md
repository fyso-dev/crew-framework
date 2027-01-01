# Good practices for agent-driven development

Read this before you set up or change a flow, in any project. Each practice comes from a run that lost time, blocked or merged badly. The last column says who enforces it today: **Crew**, or the **instructions** you write in `.crew/flows.json` and `.crew/agents/`. A practice that only lives in instructions can be ignored by an agent, so move it to code or configuration when you can.

## Tests

| Practice | Why | Enforced by |
|---|---|---|
| The agent that writes code runs **only the tests of what it changed**, including the existing tests of the callers it affects | A full suite inside an agent session holds the agent for its whole length and repeats at every return | Instructions |
| The **full suite runs outside the agents**, once per commit: CI, or a script that needs no model | It is deterministic. A model adds cost and nothing else | CI, required checks |
| The reviewer runs only what proves a criterion or a suspected defect | Otherwise the same suite runs in development, in review and in CI | Instructions |
| Checks that take seconds run before the ones that take minutes | A formatting error should not cost a full run | Project scripts |
| Every bug fix leaves a test that fails without it | It is the only proof that the fix does something | Review |
| Limit test workers on a machine that also serves something | Load makes healthy tests fail and slows the service | Instructions |

## A red check

Decide whose it is before you touch anything:

1. Read the failure, not only its name.
2. Is the same check red on the base branch?
3. Does that test fail on the base commit?
4. Is the failing file, or what it tests, in the diff?

- **Yours:** fix it.
- **Already red on the base:** do not work around it. Report it with the evidence. Another round does not help.
- **Flaky or infrastructure:** run it again once, on the same commit. If it repeats, it is not flaky.
- **Same commit, same failure:** never run it again hoping for another result. Something has to change first.

Keep a list of known flaky tests as issues. A test everybody re-runs hides a real failure one day.

## Before an agent starts

Check these with code. They take seconds, and a model takes minutes to reach the same answer.

- The task is still open, and no merged pull request already did it.
- What it depends on is merged.
- The account can push, and the repository is not archived.
- The checkout exists where the agent may read and write.
- The base branch is green.
- There is quota and disk space.

If one fails, stop with one clear line that says what a person has to do.

## Stages

- **Plan before code.** The plan names the goal, the files, the few tests that prove it, the acceptance criteria and what is out of scope. Pass it whole to every later stage. See [a plan stage](flows.md#a-plan-stage).
- **Decide with a stronger model, write with a cheaper one.** Plan and review decide what is right. Development and repairs have a checker behind them.
- **The reviewer is not the author.** Give it the request, the plan and the diff, not the author's conclusion.
- **A correction is narrow.** Send back the finding with its file, line and expected result. The correction touches only that.
- **An approval is for one commit.** A new commit needs the review and the checks again.
- **Bring the base branch in before the review, not after it.** A merge is a new commit. Crew can [check it for you](flows.md#keeping-the-base-in-sync) with `flowPolicy.baseSync`.
- **One answer per stage.** The answer ends the session and whatever it left in the background. Run the work in the foreground and answer once, at the end.
- **Limit the returns**, and say what happens when they run out.

## Pull requests

- **Finish before starting.** Merge what is ready, then correct what already has a pull request, then take a new task. Open pull requests age: the base moves and conflicts appear.
- **No file that every pull request edits.** Changelogs, indexes and numbered lists conflict on each merge. Use one file per change and join them at release, as in [`changes/`](../changes/README.md).
- **Close the loop on review threads:** correct or answer, push, reply with the commit and resolve. A thread that was corrected but left open blocks the merge.
- **Merge only what was verified:** the reviewed commit, required checks green, no conflicts, no open threads, the right base branch.
- **Tell a merged pull request to whatever is waiting for it.** Otherwise a finished task keeps its place in the queue.
- Where a merge deploys, treat it as a deploy.

## Stopping and asking

- Say **why** it stopped with a fixed cause, so that a program can act on it: already done, missing prerequisite, base branch red, missing permission, missing information, belongs to another repository.
- Ask a person only for what an agent cannot do: a decision, a credential, a permission. One request, in plain words, with one action.
- **The last thing a person did wins** over any earlier approval.
- An agent never repairs credentials. It names the tool that asks for them and stops.
- Every state shows as moving, waiting for something named, or asking. A task that is none of these is lost.

## Learning

- Write down a lesson when it would save the next agent time: what happens, why and what to do instead, in a few lines.
- Record facts about the code and tools, not a diary of the session.
- Use the narrowest place that is true: the repository, the kind of agent, then everything.
- Correct a wrong lesson. Do not add a second one that contradicts it.
- Look at failed runs regularly and change the process, not only the task. Cite the run that motivates each change, make few changes at a time, and never relax a check to raise the success rate.

## Instructions you can copy

For `.crew/flows.json`. Each one fits the 500-character limit. Adapt the names.

**Development**

> Follow the plan on the task branch, push it and leave a pull request linked to the issue, out of draft. Run only the tests of what you change, in the foreground: CI runs the full suite. Fix or answer each review thread, push, reply with the commit and resolve it. Never wait for CI, merge or close the issue. End with the pull request, commit, files, tests run and what is not verified.

**Review**

> Review the head of the pull request against the issue and the plan. Run only tests that prove a criterion or a suspected defect, never the full suite. Reject with file, line or steps and the expected result. Checks still running, or failures the base branch also has, are not reasons to reject. Name the reviewed commit. Never edit code. Give one final answer.

**Delivery**

> Check the pull request on its current head: linked, right base, no conflicts, no open review thread, every check green, and the head is the reviewed one. If checks are running, wait with CREW_WAIT_CI. If the log of a red check shows a failure the change cannot cause, run it again once. Otherwise reject with the evidence. Never edit code or merge.

## Checklist for a new project

- [ ] CI runs the full suite on every pull request, and its checks are required.
- [ ] The role files say which tests to run for a change, with the exact command.
- [ ] The flow has a plan, an independent review and a limit of returns.
- [ ] No shared file is edited by every pull request.
- [ ] The conditions for a merge are written down, and so is what a merge deploys.
- [ ] A person can stop a task and say what to change.
