# Project data

`config.json`, `purpose.md`, and `goal.md` define this self-hosting Crew project. The reusable framework lives in `core/`, `skills/`, `tools/`, and `templates/`.

`history/tasks.jsonl`, `debug/`, `live.log`, `sessions/`, and `proposals/` are private local evidence and are ignored by Git. Workflow runs, approvals and Dagu state stay private under `flows/`, `approvals/` and `scheduler/`. The project can version its templates in `flows.json` and policy in `workflow.json`.

## How Crew develops itself

- `flows.json` is the flow that the tasks of this repository follow: `planner`, `developer`, `reviewer` and `ship`. The first stage writes the plan, and the last two can send the work back to `developer`.
- `agents/` has the instructions of those four roles.
- `workflow.json` names the task statuses, including `ship`, which Crew does not have by default.
- [`built/`](built/INDEX.md) has one record for each finished issue: its plan, what review rejected, the answers and the merged pull requests. They are generated and filtered before publishing, so do not edit them by hand. Issues whose record does not pass the filter are missing.

Change them here, in a pull request, like any other file. An installation that develops this repository from another project folder copies them, so bring back to this folder what it changes.

These stay out of Git because they are local to an installation:

- `autopilot.json` and `autopilot/`: repositories, local checkouts, exclusions and permission to merge.
- `flowPolicy.agentCommands`: the commands that agents may run on that machine. It lives in `workflow.json`, which Git does not ignore, so leave it out when you commit that file.
- Everything else listed in `.gitignore`: conversations, prompts, queues, runs, approvals and logs.

This repository is public. Before committing anything here, check that it has no host names, local paths, private repositories, people or tokens, and no task text outside the filtered records.
