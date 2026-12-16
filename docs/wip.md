# Project work limits

From a project root, use the framework tools by their installed paths.

```sh
node "$FRAMEWORK/tools/wip.mjs" --json
node "$FRAMEWORK/tools/wip.mjs" --state-root /path/to/project --can project-42-review
```

The read-only report shows live agents, interrupted runs and scheduled work. Pending jobs do not reserve capacity. The root defaults to CREW_STATE_ROOT or the working directory. Use a stage, a numbered session or a configured fixed role with `--can`. Exit codes are 0 for available or report only, 1 for full and 2 for errors.

Create `.crew/wip.json` to enable automatic admission for generic project session starts and resumes. The report uses these defaults even without a file.

```json
{
  "stage": 4,
  "developer": 2,
  "stages": {"dev":"developer","review":"reviewer","qa":"qa","doc":"doc"},
  "fixed": []
}
```

Stage roles share a total cap. The developer role also has its own cap. One stage per numbered task can run at once. Each fixed role has a separate single slot. Role maps replace defaults. Other roles, custom adapters, ticket adapters and direct shell launches bypass admission. The check counts live agent heartbeats and session locks, including reservations before a heartbeat. Concurrent admissions, full capacity and unreadable configuration return busy before launch. Scheduled jobs follow the existing retry policy and expire after 24 hours of contention.

## Project maintenance

- `node "$FRAMEWORK/tools/archive-log.cjs" --keep 120 --top 6` previews archival of the middle of the Markdown section beginning with an exact `## Log` heading in `.crew/knowledge/board-state.md`. Use `--file` for a different trusted file. Review the preview before adding `--apply`. Archives go to the adjacent `log-archivo/` folder. Avoid concurrent writers during application.
- `node "$FRAMEWORK/tools/isolated-runner.cjs" worktrees/example -- spec.test.cjs` runs explicit Node test files under the selected worktree with a temporary HOME and CREW_TEST_APP_HOME. Before the separator, `--node-path` sets NODE_PATH and `--caddy` sets CREW_TEST_CADDY. The runner checks resolved paths and removes its temporary home. It inherits the remaining environment and runs trusted code with normal user permissions.
- Trusted project wrappers may call either CommonJS export with `{root}`. The archive wrapper can set `audit` to an absolute log path. The test wrapper can supply fixed `homeName`, `appFolder` and `caddyName` for project-specific environment conventions.
