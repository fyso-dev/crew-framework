# Changelog

## 0.4.0

- Finish one verifiable outcome per evolution turn, record it in task history, and reuse that checkpoint on the next turn.
- Detect repeated blockers and give the supervisor evidence to change approach.
- Record elapsed time and available provider token counts in the private history.
- Allow projects to select the development model and name a separate visual QA model.

## 0.3.0

- Select a project state root explicitly across worktrees with `--state-root`.
- Set the code directory separately with `crew run --cwd` and forward child arguments unchanged.
- Keep sessions, reports, contribution drafts, and evolution evidence in the selected project.

## 0.2.1

- Display recorded USD for each task agent and label null values as USD unknown. Do not infer dollar costs from Codex token telemetry.

## 0.2.0

- Package the reusable protocol and commands separately from the team that maintains them.
- Pin a project's version in .crew/config.json and keep its purpose, specialists, skills, lessons and task history local.
- Add status, explicit upgrades and local contribution drafts. Keep the prior history and project settings during migration.

## 0.1.0

- First local Crew checkout with reporting, lesson recall, session logs and Git evidence.
