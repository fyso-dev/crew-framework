# Templates

contribution.md structures a proposal for independent review. It contains no project history.

[board-pm.md](board-pm.md) is a reusable board triage prompt. Adapt it to the project's approved goal and save it as `.crew/agents/board-pm.md`. The generic launcher supplies the role identifier, so include the prompt in the assignment. For example, after configuring the [board monitor](../docs/board-operations.md) and choosing future dates for the [schedule](../docs/scheduled-tasks.md), run the following from the project root.

```sh
crew schedule new --agent board-pm --model sonnet \
  --at 2030-12-22T09:00:00-03:00 --repeat daily --until 2030-12-24 \
  --only-if-board-changed --prompt "$(cat .crew/agents/board-pm.md)"
```

The scheduler stores the prompt at creation time. Keep it under 4,000 bytes. Check the project's scheduler status in the dashboard before relying on it.
