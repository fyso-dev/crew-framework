# How Crew builds itself

Crew Framework is developed with Crew. Issues of this repository enter a Crew project, agents plan, write and review the change, and the [autopilot](autopilot.md) merges it. This page says how that works, what it produced so far, what people still did and what is not proven.

The figures come from the flow records of one Crew project, read on 2027-01-02. They describe that period and are not a promise of results.

## The loop

1. **An issue is the input.** It states the problem, the expected behavior and the acceptance criteria. The autopilot takes the issues of the board in order.
2. **Four roles do the work**, each in its own session with its own instructions:

   | Stage | Role | Model | What it does |
   |---|---|---|---|
   | `planned` | planner | Opus | Reads the issue and the code, and writes the smallest plan that can be verified. Edits nothing |
   | `dev` | developer | Sonnet | Implements the plan in a worktree and opens the pull request |
   | `review` | reviewer | Opus | Compares the pull request with the issue and the plan. Edits nothing |
   | `ship` | ship | Sonnet | Checks that the head is the reviewed one, every check is green and no thread is open |

3. **A rejection goes back to `dev`** with the findings, up to three times for each of the last two stages.
4. **GitHub runs the full test suite** on each pull request and again on `main`. Agents run only the tests of what they change.
5. **The autopilot merges** the exact head that was validated, and only while `main` is green. A red `main` stops the merges of that repository.
6. **The new version is installed in the same project**, so the next tasks run on what the previous ones built.
7. **What goes wrong becomes an issue**, and enters step 1.

## What it produced

Period: 2026-12-31 to 2027-01-02. Only this repository is counted.

| Measure | Value |
|---|---|
| Issues with at least one completed flow | 42 |
| Flows started | 66: 53 completed, 9 discarded, 3 blocked, 1 still running |
| Completed without any rejection | 32 of 53 |
| Rejections | 37: 29 by the reviewer, 8 by `ship` |
| Median time of a completed flow | 35 minutes |
| Sessions started | planner 67, developer 106, reviewer 117, `ship` 81 |

An issue can need several flows, because a pull request may deliver only part of it. The time includes waiting for checks and for the agent slot, and part of the period ran on a host with reduced CPU capacity. Token cost is not included.

## Problems Crew found in itself

Running every day on its own code is the main source of its corrections. Some examples:

| What happened | What followed |
|---|---|
| A task whose checks had finished waited behind the next stage of another task | It now goes first: #173, in #250 |
| `main` turned red at random. A worktree was reported as created while a write was still pending | The write is now awaited and has a regression test: #156, in #239 |
| A failed process lookup was read as a stopped process | It is now treated as unknown: #209, in #254 |
| A stage that fixed a failed check could not wait for the checks again, so the whole task started over | Open: #234 |
| Two parallel blocks created their worktrees at once and Git failed | Open: #251 |
| A test read a file while another process was writing it | Open: #257 |

Not every result was good. In the only full replay of a pull request validation by a real reviewer, the run asked for changes three times and ran out of corrections (#159, [results](../factory/docs/changes/existing-prs/results.md)).

## What people and the supervising session did

Crew did not do this alone:

- A person set the goals, the permissions, the repositories the autopilot may merge in and the exclusions.
- A supervising Claude Code session, outside Crew, wrote several of the issues, installed new versions, ran failed checks again, closed issues whose pull request did not close them and merged some pull requests.
- Some tasks stopped for a decision or for access that no agent had, such as #86 and #160.
- Work from before this period, and some pull requests within it, did not come from these flows.

## What is not proven yet

**These tasks did not use the Crew Factory engine.** Every stage above was a Claude session ordered by Crew's flows. [A stage can run with Crew Factory](flows.md#running-a-stage-with-crew-factory), which controls the scope, the checks and the review itself, but not yet in a project with several repositories (#258). When this repository is developed with that engine, record its first tasks here with the same measures.

Also unproven:

- That these figures hold in another project, team or host.
- That an unattended reviewer catches what a person would. The number of defects found after merging was not measured.

## Keeping this page true

Update it when the loop, the roles or the engine change, and when a new period is measured. Take the figures from `.crew/flows/` (with its `completed/` and `discarded/` folders) and `.crew/live.log`, state the period, and keep the failures in. Do not add task prompts, session text, host names or the data of other projects: this repository is public.

To apply the same loop elsewhere, start with [good practices](good-practices.md) and [implementing a flow](implementing-flows.md).
