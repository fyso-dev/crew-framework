# GitHub Projects adapter

Run from the project root or set `CREW_BOARD_ROOT` to that directory. Install Node.js, Bash, jq, column and an authenticated GitHub CLI with project access. Provide `.crew/github-project.json` locally.

```json
{
  "owner": "example",
  "number": 1,
  "projectId": "PVT_REPLACE_ME",
  "completedStatus": "Done",
  "statuses": ["Backlog", "In progress", "Done"]
}
```

Use the same GitHub project for the owner, number and node ID. The board needs a single-select Status field. Supply its option names for offline previews. Keep a separate cache for each project.

- `node <framework>/tools/github-project/board-cache.cjs list --json` reads the cache, refreshing after 15 minutes when quota allows. Use `refresh` to force a read, `quota` to inspect GraphQL availability and `set repo#42 Done` to preview a change. The cache is `.crew/cache/board.json` and applied changes go to `.crew/tools/board-cache.log`.
- `bash <framework>/tools/github-project/board-clean plan` compares up to 500 board entries against GitHub. Merged PRs and completed issues move to the configured completed status. Closed unmerged PRs and discarded issues are archived. Use `help` for list filters, individual edits, archive and restore commands. The audit log defaults to `.crew/tools/board-clean.log` and can be overridden with `CREW_BOARD_CLEAN_LOG`.

Mutations are previews unless explicitly authorized and invoked with `--apply`. Previews may read GitHub and update the local cache. These commands are independent of Crew task status and do not synchronize the UI.
