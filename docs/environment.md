# Environment variables

The variables that Crew reads from the environment. Most installations set none. Crew processes read their environment when they start, so restart `crew ui` after changing one of its settings. `tests/docs.test.mjs` fails when shipped code names a `CREW_*` variable that is missing here.

## Settings you can change

### Dashboard, scheduler and operator

| Variable | Default | Effect |
|---|---|---|
| `CREW_UI_PORT` | `55124`; `55125` with `npm run dev` | Loopback port of the dashboard. Hosted mode refuses it. |
| `CREW_PREVIEW_PORT` | `55190` | Port of the standalone [interface preview](../crew-ui/preview.mjs) server. |
| `CREW_SCHEDULER` | on | `0` starts no scheduler with `crew ui --claude`. |
| `CREW_THREAD_SUMMARIES` | on | `0` turns off the short Haiku summaries of operator threads and agent sessions in `--claude` mode. |
| `CREW_SUMMARY_PER_HOUR` | `60` | Positive integer. Hourly cap on summary calls, shared by all the summaries of one server process. |
| `CREW_OPERATOR_IDLE_MS` | `180000` | Silence allowed in an operator turn with nothing pending. See [limits](operator-chat.md#limits). |
| `CREW_OPERATOR_TOOL_MS` | `660000` | Silence allowed while a tool or background task is pending. |
| `CREW_OPERATOR_MAX_MS` | `1800000` | Longest operator turn. |
| `CREW_LAUNCH_ADAPTERS` | none | Absolute paths of trusted [launch adapters](launch-adapters.md), separated by the path delimiter. |
| `CREW_HUMAN_ACTION_TERMINAL` | on | `0` disables the handoff of a [human action](human-actions.md) to a local terminal. |
| `CREW_ETENDO_LINK_SYNC` | on | `0` stops the server of an Etendo project from syncing its ticket links. |

### Hosted mode

Setting any of these starts [hosted mode](hosted.md#settings), or stops the start if the settings are incomplete.

| Variable | Default | Effect |
|---|---|---|
| `CREW_UI_SOCKET` | none | Absolute path of the Unix socket. |
| `CREW_UI_ORIGIN` | none | The one public origin. |
| `CREW_UI_ADMIN_USERS` | none | Administrators by user name, comma-separated. |
| `CREW_UI_ADMIN_GROUP` | none | Administrators by group. |
| `CREW_UI_APPROVALS` | `0` | `1` enables decisions in the browser. Read [browser decisions](hosted.md#browser-decisions) first. |

### Dagu

All three are needed to use an [external Dagu](dagu.md#external-dagu). Without them Crew uses its private service.

| Variable | Default | Effect |
|---|---|---|
| `CREW_DAGU_URL` | none | Loopback address and port of the service. |
| `CREW_DAGU_USERNAME` | none | Its user name. |
| `CREW_DAGU_PASSWORD` | none | Its password. |

### Programs, tools and tests

| Variable | Default | Effect |
|---|---|---|
| `CREW_CLAUDE_BIN` | `claude` | Claude Code executable that Crew runs. |
| `CREW_GH_BIN` | `gh` | GitHub CLI that the [autopilot](autopilot.md) runs. |
| `CREW_BOARD_ROOT` | current directory | Project root for the [board cache and cleanup tools](github-project.md). |
| `CREW_BOARD_CLEAN_LOG` | `.crew/tools/board-clean.log` under that root | Log file of `board-clean`. |
| `CREW_REVIEW_VERDICT` | off | `1` makes a review delegation print a [machine-readable verdict](../core/delegation.md). |

### Crew Factory webhook

| Variable | Default | Effect |
|---|---|---|
| `CREW_WEBHOOK_SECRET` | none | Secret for the optional [GitHub webhook receiver](webhooks.md); 32–512 bytes. Never a GitHub API token. |
| `CREW_WEBHOOK_*` | none | Alternative secret name explicitly selected by the trusted local receiver configuration. The receiver removes these names from its environment before dispatching work. |

### Crew Factory disk space

| Variable | Default | Effect |
|---|---|---|
| `CREW_MIN_FREE_GB` | none | Number above zero. `crew-factory` starts, approves and resumes nothing with less free space than this, in GB of 1024³ bytes, on the volume of the repository or of the temporary directory. A [Factory stage](flows.md#free-disk-space) of a project with `limits.minFreeGb` uses that value. |

### Crew Factory provider retries

| Variable | Default | Effect |
|---|---|---|
| `CREW_PROVIDER_RETRY_MS` | `5000` | Base delay in milliseconds before retrying a transient provider failure. The second retry waits twice this delay. |

### Crew Factory OpenCode Go

| Variable | Default | Effect |
|---|---|---|
| `CREW_OPENCODE_GO_ENV_FILE` | none | Absolute path, without symbolic links, of an env file of up to 1 MiB that contains `OPENCODE_GO_API_KEY`. Crew Factory reads the key from it for the `opencode-go` provider, without adding it to its own environment. Ignored when `OPENCODE_GO_API_KEY` is set. |

### Crew Factory audit

These apply to the [pull request audit](../factory/README.md), a script that runs from a source checkout.

| Variable | Default | Effect |
|---|---|---|
| `CREW_AUDIT_WATCH_INTERVAL_MS` | `60000` | Wait between sweeps of `--watch`. A positive integer up to 60000. |
| `CREW_AUDIT_JUDGE_TIMEOUT_MS` | `900000` | Time limit of each judge evaluation. A positive integer up to 900000. |

## Set by Crew for the processes it starts

An agent or a script can read these. Keep the assigned values.

| Variable | Content |
|---|---|
| `CREW_SESSION` | Task or session identity. Set it, with the two below, for participants you start yourself. |
| `CREW_AGENT` | Role name. `local` when unset. |
| `CREW_MODEL` | Model of the participant. `unknown` when unset. |
| `CREW_STATE_ROOT` | Root of the project state. |
| `CREW_CLI` | Absolute path of the JavaScript entry point of `crew`. |
| `CREW_TASK`, `CREW_STAGE` | Task and optional stage of a linked session. Explicit command options take precedence. Markdown memory search uses `CREW_TASK` to include short notes unless overridden with `--task`. |
| `CREW_REPOSITORY` | Repository key passed to the ticket worktree command when Crew launches it for a specific repository. |
| `CREW_TASK_ID`, `CREW_TASK_FILES`, `CREW_TASK_INPUTS`, `CREW_ATTEMPT` | Inputs of the check of a planned queue task. |
| `CREW_VISUAL_QA_MODEL` | Model the project selected for independent visual review. It adds a note to the prompt of an evolution turn. |
| `CREW_TEST_APP_HOME`, `CREW_TEST_CADDY` | Private application home and Caddy executable (from `--caddy`) that [`isolated-test.cjs`](../tools/isolated-test.cjs) gives the tests. |

## Internal: do not set

Crew uses these between its own processes. Setting them can remove a guard or break a run.

| Variable | Use |
|---|---|
| `CREW_MCP_*` | Scope and permissions of the Crew MCP server. |
| `CREW_PUSH_*`, `CREW_GIT_CONFIG_PARAMETERS` | Verification of a Crew Factory push. |
| `CREW_DELEGATING`, `CREW_EVOLVING`, `CREW_MAKING_TOOL` | Stop nested delegation, evolution and tool making. |
| `CREW_LOCK_OWNER` | Owner of the evolution lock. |
| `CREW_REQUIRE_CWD_WITHIN` | Directory a run must stay inside. |
| `CREW_OPERATION` | Kind of command of a launch, used to group runs. |

Names such as `CREW_RESULT` or `CREW_WAIT_CI` are lines that an agent writes in its answer, not environment variables. See [task flows](flows.md).

## Read from other tools

Crew does not own these.

| Variable | Use in Crew |
|---|---|
| `CLAUDE_CONFIG_DIR` | Where Claude Code keeps its sessions. Default `~/.claude`. |
| `CODEX_HOME` | Where Codex keeps its sessions. |
| `GH_REPO` | Repository of a `gh` command, to identify the task of a launch. |
| `GH_TOKEN`, `GITHUB_TOKEN`, `GH_CONFIG_DIR`, `NPM_CONFIG_CACHE` | Read by the Factory pull request audit: the first three sign in `gh` when it fetches the pull request, the last one is the npm cache, also `npm_config_cache`, default `~/.npm`. |
| `JIRA_API_TOKEN`, `JIRA_CONFIG_FILE`, `JIRA_AUTH_TYPE` | Access to the Jira tracker, with the settings of the `jira` CLI. The configuration file defaults to `~/.config/.jira/.config.yml`. |
| `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`, `CI` | Any of them disables the handoff to a local terminal. |
