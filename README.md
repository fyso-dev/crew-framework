# Crew Framework

Crew is a portable Node.js framework for agent teams. It installs a small CLI and reusable core while each project keeps its identity, instructions, history, and session evidence locally in `.crew/`.

Node.js 22 or later is required. Crew needs a POSIX system (macOS or Linux) with `ps` and `python3` on `PATH`; native Windows is not supported. From a source checkout, create and install a package with:

```sh
npm run package
npm install --global ./dist/fyso-dev-crew-framework-0.7.0-<short-sha>.tgz
```

`npm run package` refuses a checkout with uncommitted changes, records the source commit in the packaged `package.json` and writes `dist/crew.json` with the version, commit, file name and SHA-256. Pass another output directory after `--`.

To tell which Crew is running, read `build` in `crew status`, the Crew entry in the dashboard's top bar, or `framework` in a `.crew/sessions/run-cwd.jsonl` record. It reads `<version>+<commit SHA>`, with `-dirty` when tracked files were modified and `-unverified` when Git could not say. Only the version appears when the commit is unknown, as in a plain `npm pack` tarball.

The package includes the CLI, versioned core, dashboard, skills, tools, templates, changelog, and the unreleased entries in `changes/`. It excludes `.crew/` project data and runtime logs.

## Run Crew Factory directly

The Framework package installs `crew-factory` alongside `crew`. Use it to
run the bundled Factory CLI from a Git project or point it to one with `-C`.

```sh
crew-factory -C /absolute/path/to/project status
crew-factory -C /absolute/path/to/project mcp /absolute/path/to/factory.json
```

Use `crew` for Framework project commands, including the dashboard, Dagu, and
Framework MCP. Dagu steps can invoke `crew-factory` directly. The
[Factory command guide](factory/README.md) uses `crew` for the standalone
Factory package. Substitute `crew-factory` when using the Framework package.


## Start a project

See [agent contracts and the supervisor's Goal](core/roles/README.md) for the system instructions, role identities, MCP limits and acceptance examples. A session starting or a PR merging is not project completion.

Run `crew init` once at the project root. It creates `.crew/config.json`, `.crew/purpose.md`, project-local `agents/`, `skills/`, `knowledge/`, and `history/tasks.jsonl`. Existing project files are preserved. It migrates the previous `.crew/project.json` configuration and `.crew/tasks.jsonl` history; a root `tasks.jsonl` moves only when the checkout has the recognized Crew 0.1.0 project marker.

Use `crew status` to see the project name, pinned framework version, installed version, exact-pin compatibility, and installed core instructions path. `crew update` advances to a compatible installed version without changing the project's purpose, history, or other config fields. It rejects downgrades and major-version changes.

## Transfer a project profile

Use `crew profile export` to describe portable project configuration, `crew profile preview` to check another installation, and `crew profile stage` to prepare inert candidate files. Nothing is activated. Profiles may be stored separately from the code repository. See [portable project profiles](docs/project-profile.md).

## Audit a project

Run `crew audit --json` on a clean Git checkout to inspect the nine [Steward audit checks](docs/audit.md) and optional [project criteria](docs/audit.md#project-criteria). The report separates planned reviews, owner declarations, live and archived activity, and verified delivery evidence. Use `crew audit --record` to save the result privately for **Estado → Salud del proyecto**. Normal Steward sessions also record observations automatically. The panel separates the last attempt from the last complete report. If the code and private Crew state live in different directories, [verify their binding](docs/audit.md#choosing-the-project-and-source) before using `crew audit --state-root /private/project --workspace . --json`. Recurring findings become proposals for review. Keep the owner's decision, execution receipts and product acceptance separate.

## Run task flows with Dagu

New [task flows](docs/flows.md) require the [Dagu 2.25.2 binary](https://github.com/dagucloud/dagu/releases/tag/v2.25.2) on the Crew server's `PATH`. Start `crew ui --claude` in the project. From a source checkout, run `npm run dev -- /absolute/path/to/project` and select **Flujos → Reanudar** for the project when ready to dispatch work.

The enabled scheduler starts a private Dagu service when a workflow needs it. Dagu holds the graph and releases each stage. Crew verifies evidence and project permissions, runs agents and records decisions. Inspect **Flujos** for the run ID, active stage and any pending transition. See [Dagu setup and recovery](docs/dagu.md) for manual startup, authentication and restarts.

## Import roles

`crew roles import roles.json` creates `.crew/agents` files from a JSON list and keeps them in step on later runs, without touching roles a person wrote or edited. Preview it with `--dry-run`. See [imported roles](docs/roles.md).

## Review human actions

Agents use `human_action_propose` to prepare a command, a new Crew session, a flow or a manual task. Inspect the [human actions queue](docs/human-actions.md) in the project dashboard or run `crew actions list`. Review the complete proposal with `crew actions show <id>`. From your own terminal, use `crew actions run <id>` or `crew actions reject <id>` and confirm one decision. Check the recorded result against the expected proof.

In **Acciones**, click **Aceptar** or **Rechazar** on the proposal; **Ver detalles** shows the exact command and preconditions, and a comment is optional. Accepting a manual proposal asks the project operator to apply it, which needs the Claude operator. Open the resulting session or flow from the recorded launch. To ask an agent for help, open the conversation for that action and send a question. [Dashboard decisions and agent help](docs/human-actions.md#dashboard-decisions-and-agent-help)

## Review a project board

The optional [board monitor](docs/board-operations.md) reads an assignee's open GitHub Projects items, compares evidence with the previous snapshot and shows pending decisions in the dashboard. [Configure the source](docs/board-source.md) and review the [board PM template](templates/board-pm.md) before assigning a role. [Scheduled tasks](docs/scheduled-tasks.md) can check for changes on a finite daily or weekly schedule. The scheduler must be running for that project.

The monitor records human decisions locally. Closing an issue, moving a card, starting a delivery flow and publishing a change each remain separate actions.

## Share project state across worktrees

Crew uses the invocation directory as its state root by default. To share one project's roles, knowledge, history, and logs, pass `--state-root <directory>` after the Crew command. Use an existing directory that contains, or will contain, the project's `.crew/` directory. Relative paths are resolved from the invocation directory.

```sh
crew init --state-root ../team-state "Verify project releases"
crew status --state-root ../team-state
crew run --state-root ../team-state --cwd ../app-worktree tests npm test
crew report --state-root ../team-state
```

Put Crew options before the run label. Everything after the label is passed to the executable as written. The run's code directory defaults to the invocation directory and can be set separately with `--cwd`. Child processes receive the resolved `CREW_STATE_ROOT` and the absolute JavaScript entry point in `CREW_CLI`. The context and show commands use that state root automatically. For other Crew commands, pass `--state-root` explicitly.

`status` returns the resolved `stateRoot`. Use that directory for `.crew/agents/<agent>.md`, `.crew/knowledge/`, and the task history. `evolve` reads the selected project's goal and matching role and runs in the invocation directory with its existing permissions. A selected state directory outside the model's writable workspace may be read-only to the model. `contribute` writes a local proposal to the selected state directory and reads the prepared summary relative to the invocation directory. Keep summaries outside Crew state.

## Coordinate and observe

Set `CREW_SESSION`, `CREW_AGENT`, and `CREW_MODEL` for every participant. Publish concise progress through `crew say`, and read completed public agent messages with `codex exec --json | crew listen`.

Notices and blockers written by code rather than by an agent are signed by `autopilot`, and the dashboard shows them as "Piloto automático" with a gray gear icon.

`crew run <label> <command> [args]` records a start and exit result. It records no command arguments, output, or prompts. Commands run with the caller's permissions; this logger is not a sandbox. The local report and retrieval commands need no model call:

```sh
crew recall session privacy
crew report
```

The project history lives in `.crew/history/tasks.jsonl`. Each record contains a task outcome, verifiable evidence, participants and known costs, and an optional lesson. Initialization and compatible updates add Git exclusions for history, debug traces, proposals, live and session logs, operator chat, recovery artifacts and optimization data. These rules keep new records private in ordinary Git workflows. Check previously tracked files separately.

Use the optional [Markdown memory](docs/markdown-memory.md) workflow for project notes with QMD search and short-, medium-, and long-term retention.

For an independent lesson review, `crew recall --review <lesson-id>` returns one resolved local lesson with its original evidence from the selected project. Use that evidence alongside the independent check and record the review in a new outcome. The lookup leaves the original history intact.

## Keep noisy checks readable

Use `crew context` by default for noisy, non-sensitive tests, build logs, and diffs. Both commands require an assigned `CREW_SESSION`. Select the same project state and session when recovering output.

```sh
crew context --state-root ../team-state --cwd ../app-worktree tests npm test
crew context --state-root ../team-state changes git diff
crew show --state-root ../team-state <id> 10 30
```

In an agent launched through `crew run`, use the entry point and state supplied by the launcher, including from a separate worktree.

```sh
node "$CREW_CLI" context tests node --test
node "$CREW_CLI" show <id>
```

`context` runs the original executable once through the normal run path, with hooks and run evidence intact. It returns the executable's exit code and combines stdout and stderr into a private original. Small results pass through in full. For suitable large logs and diffs, Crew tries the optional `rtk` executable on `PATH` with the captured output on stdin. Crew uses its own previews when RTK is unavailable or fails, and retains useful test totals and failure excerpts. Output arrives after the check exits, so use `crew run` for interactive commands or when live output is needed.

When a preview shortens the result, it includes the ID for `crew show`. Omit the range for the entire original or give an inclusive, one-based line range to inspect a smaller excerpt. Stored results and byte measurements live in `.crew/optimization/context/` under the selected state root. Measurements count original bytes, returned bytes, and recovery reads. They do not measure provider tokens or billing.

Keep credentials, environment dumps, private records, and other sensitive output out of context commands. Crew guards common sensitive invocations, and arbitrary programs can still emit sensitive data. Original files are unredacted and stay on disk until removed. Session scoping applies to Crew lookups, and users with filesystem access to the project data can read the files directly.

## Ask the tool maker

`crew init` and compatible `crew update` install a default `tool-maker` role in `.crew/agents/` and preserve existing custom profiles. Use it when the same extraction or grouping keeps coming up. Check `crew tool list` first. For a one-off preview with recoverable original output, use `crew context`.

```sh
crew tool make failures "Keep lines containing FAIL or ERROR. Remove exact duplicates in first-seen order."
crew tool show failures
# Review the candidate, then check independent cases and inspect the receipt.
crew tool test failures <<'JSON'
[{"input":["FAIL q","ok","FAIL q"],"output":["FAIL q"]},{"input":["ok q"],"output":[]}]
JSON
crew tool approve failures "$RECEIPT"  # Set RECEIPT to the value from the previous step.
printf 'ok\nFAIL one\nFAIL one\nERROR two\n' | crew tool run failures
```

A natural-language request uses one ephemeral, read-only Codex turn in an empty temporary directory. Crew uses the assigned or configured development model and the selected project's tool-maker profile. The host validates a declarative recipe and checks 2–10 distinct synthetic examples before saving an inactive candidate. These examples come from the designer. Inspect the steps and check a fresh case before relying on a summary. The result of the example above should be `FAIL one` and `ERROR two`, each on its own line.

You can also create a tool entirely offline with a recipe and your own examples. The following alternative uses a different name.

```sh
crew tool make failed-ids --spec <<'JSON'
{
  "steps": [
    {"op":"where","key":"status","equals":"failed"},
    {"op":"pick","keys":["id"]},
    {"op":"unique"}
  ],
  "examples": [
    {"input":["{\"id\":1,\"status\":\"ok\"}"],"output":[]},
    {"input":["{\"id\":2,\"status\":\"failed\"}"],"output":["{\"id\":2}"]}
  ]
}
JSON
crew tool test failed-ids <<'JSON'
[{"input":["{\"id\":5,\"status\":\"failed\"}"],"output":["{\"id\":5}"]},{"input":["{\"id\":6,\"status\":\"ok\"}"],"output":[]}]
JSON
crew tool approve failed-ids "$RECEIPT"  # Use the new receipt for this candidate.
printf '%s\n' '{"id":3,"status":"failed"}' '{"id":4,"status":"ok"}' | crew tool run failed-ids
crew tool show failed-ids
crew tool disable failed-ids
```

Use a name of up to 48 lowercase letters, digits and single hyphens, starting with a letter. A tool can combine 1–8 operations on UTF-8 lines. `include` matches any case-sensitive literal in `any`. For one JSON object per line, `where` checks scalar equality and `pick` keeps named scalar fields. Missing or malformed fields stop the run. `unique` keeps first occurrences, `sort` orders lines by UTF-16 values and `count` emits each frequency, a tab and the original line. Input is limited to 2 MiB and 50,000 lines. Use only non-sensitive data and parameters.

Reusing a tool makes no model calls. A successful run emits only the transformed text. Check the original command's exit status separately when filtering logs. Summaries can omit important details. `show` reports setup usage when available, the tested steps, runs and original and returned byte counts. Bytes alone cannot establish token or cost savings.

To evaluate a tool, copy the active version's `proof` from `show`. Prepare 2–100 distinct reference cases outside both earlier suites. Keep the input, acceptance criteria, model and cache policy fixed for each pair. Alternate the order and include unsuccessful attempts, verification and coordination. Pass total design, validation and maintenance tokens once as `setupTokens`. For each case supply total tokens without the tool, tokens with the tool excluding re-reads, and the re-reads separately. Avoid counting cache or reasoning twice. These numbers are illustrative.

```sh
crew tool evaluate failures "$PROOF" <<'JSON'
{"setupTokens":700,"cases":[
  {"input":["ok","FAIL example A"],"output":["FAIL example A"],"baselineTokens":250,"toolTokens":50,"rereadTokens":20},
  {"input":["ERROR example B","ERROR example B"],"output":["ERROR example B"],"baselineTokens":250,"toolTokens":50,"rereadTokens":20}
]}
JSON
```

Crew checks the actual output against each reference and quarantines a revision that loses required information. `show` reports accepted cases, bytes and runtime alongside operator-supplied paired counts. Net tokens subtract usage, re-reads and setup from baseline. The example is still 340 tokens short after two uses. At that rate, the fourth use would give the first positive balance. Omit unavailable counts. The result then has unknown savings. Revise or disable a recipe if repeated measurements show a net loss.

The designer's examples only produce a candidate. Inspect the steps with `show`. Test 2–10 new cases from stdin using `test` and inspect the results before calling `approve` with the exact test receipt. Use cases whose inputs the designer never saw. A wrong result quarantines that candidate. The operator authorizes these actions outside a supervised turn. `run` and Mi Crew's catalog use only the approved revision. The catalog exposes its name, revision, operation names and test count. Literal parameters and session records remain private.

Use `crew tool revise NAME --spec` or `crew tool revise NAME "request"` to create a replacement. The active tool keeps working until an approval. `show NAME` describes the newest candidate and names the active revision. `show NAME 1` inspects a specific revision. `rollback NAME 1` selects another previously approved revision. `disable NAME` retires the entire name, including rollback. Keep the private tool history and its decision seals together. A missing, incomplete or mismatched sealed decision makes the tool unavailable. Restore the original verified files from a trusted backup before reusing it. Legacy definitions without input hashes remain inspectable. Revise and independently check them before reuse.

Definitions, decisions and measurements stay in `.crew/history/tools/`. The append-only decision chain links each approval to the tested version, session and actor. Crew stores hashes of the cases and byte counts without retaining example bodies or run data. Use `crew tool --state-root ../team-state list` to select another project. Inside `crew run`, the tool command inherits `CREW_STATE_ROOT`. Keep this trusted state outside writable agent worktrees.

## View live Crew sessions

Start the dashboard from an initialized project or choose its state root explicitly.

```sh
crew ui
crew ui --state-root ../team-state
crew ui --global
crew ui --state-root ../team-state --codex
crew ui --state-root ../team-state --codex --transcript-root ../application --transcript-root ../library
crew ui --state-root ../team-state --claude
```

In global mode, use the project picker in the top bar to open a saved workspace or register the path to an initialized Crew project. The registry is stored in the launching project's private `.crew` directory.


Open [http://127.0.0.1:55124/](http://127.0.0.1:55124/) and stop the server with Ctrl+C. The dashboard listens on IPv4 loopback. Set `CREW_UI_PORT` when you need a separate local instance. From this source checkout, use `node crew.mjs ui` with the same options.

To serve one project behind a login proxy, over a private Unix socket and a public origin, see [hosted mode](docs/hosted.md).

The dashboard shows recent Crew messages, run results, agent activity, and improvement proposals backed by repeated observations. Token Saver shows reported completed-turn token counts from `crew listen` and Context Optimizer measurements when available. Missing measurements are shown explicitly.

Provider transcripts are off by default. With `--codex`, Crew opens recent Codex transcripts that match an exact thread ID recorded by `crew listen` with an assigned `CREW_SESSION` and `CREW_AGENT`. When listening from a repository that shares state, pass the same `--state-root` to `listen` and `ui`. The transcript's canonical working directory must be within the state root or a directory explicitly approved with the repeatable `--transcript-root` option. Project state does not grant access to additional roots. Codex reads `~/.codex/sessions` or `$CODEX_HOME/sessions`.

With `--claude`, Crew opens recent transcripts from `~/.claude/projects` or `$CLAUDE_CONFIG_DIR/projects` only for sessions this project's own records bind to it: sessions started or continued through Crew (including launch adapter worktrees) and the project operator conversation. Other native sessions under the project folder, including those of nested projects, are not opened. The selected data is available to clients that can access the live loopback server.

### Etendo workspace adapter

After review and installation into the Etendo workspace toolchain, use the workspace-relative symlink `bin/crew-ui -> ../.crew/toolchain/node_modules/@fyso-dev/crew-framework/crew-ui`. From the workspace root, run `node bin/crew-ui/install-entry.mjs` to point the toolchain's `.bin/crew` back through the adapter. Re-run the installer if npm restores its stock executable link. The installer also works with the legacy `bin/crew-ui/` directory.

Etendo continues to use `bin/crew ui [--codex|--claude]`, `bin/crew token-saver`, and its guarded ticket commands. The Etendo adapter remains under `crew-ui/`. Token Saver scheduling uses macOS launchd.

## Plan from acceptance criteria

Use `crew plan --state-root ../state batch` to check a request offline. The operator controls the goal, checks, scope and coordinator grants in the same external project as a manual queue. Keep the request and manual queue formats separate. For this example add the following settings inside `evolution.queue` in `../state/.crew/config.json`.

```json
{
  "agents":{"operator":["start","review","complete","block","retry","plan","revise","substitute"]},
  "checks":["normalize","count"],
  "roles":{
    "editor":{"capabilities":["normalize"],"read":["raw.txt"],"write":["clean.txt"]},
    "counter":{"capabilities":["count"],"read":["clean.txt"],"write":["total.txt"]}
  }
}
```

Save the following request as `../state/.crew/history/batch.request.json`. The inputs that have no producer must already exist. Provide a trusted check for each capability in `../state/.crew/skills/`. The operator's goal and checks set the quality bar. A request cannot add commands, roles or permissions.

```json
{
  "objective":"Prepare a normalized sample and its character count.",
  "constraints":{"maxTurns":10},
  "criteria":[
    {"id":"total","requirement":"Count the characters in the normalized line.","check":"count","inputs":["clean.txt"],"output":"total.txt"},
    {"id":"line","requirement":"Trim and lowercase the source as one line.","check":"normalize","inputs":["raw.txt"],"output":"clean.txt"}
  ]
}
```

Each of 1–100 criteria names one output, a check and an array of inputs. Use regular files in the worktree. Hidden paths and agent instruction files are excluded. Crew infers dependencies by matching outputs to inputs and sorts eligible steps by ID. Each worker must have the capability and access to all declared files. A role may set a shorter `timeoutMs` and can suggest tools only with both `proposeTool: true` and the coordinator grant. With no comparable history the first eligible role in name order starts. A prior failed check followed by a correction, changed content, passing test and independent approval can favor the worker who fixed it. The plan records considered lessons, the selected evidence ID and reasons for skipping other sources. Crew rechecks the original journal and revocation list before acting on the selection. Revoking a lesson before execution restores the initial choice and skips its diagnostic. No profile or prompt is rewritten. Planning distinguishes a missing capability from denied file access. It makes no provider calls.

Repeating the same plan returns the stored version. To change an input or a requirement, review the request and run `crew plan --state-root ../state batch revise preserve-accents` with a short reason code and the separate `revise` grant. Each new version records its author, parent and invalidated criteria, including dependent steps. A revision cannot increase the original turn limit. An unchanged pending review resumes with the same candidate and a fresh check bound to the revised plan. A pending correction retains its single attempt. Finish recovery before revising an in-flight worker, reviewer or delivery. A changed deliverable requires an explicit revision to replace its stale receipt and invalidate dependent steps.

Execute the request with `crew evolve --state-root ../state --queue batch --supervise 6`. This also creates the first plan if needed. The per-invocation budget is capped by the remaining `maxTurns` across restarts and revisions. Each worker or reviewer launch consumes a turn. The report separates local recipe runs from model turns. Missing scope blocks that criterion, while independent criteria can continue. With both `retry` and `substitute`, the single correction may use another eligible worker with a fresh attempt and diagnosis. An unchanged upstream approval remains valid only while the files still match.

Planned workers, trusted checks and reviewers receive separate temporary copies of declared inputs and at most one output. Each check gets the input paths as the JSON array `CREW_TASK_INPUTS`. The worker environment is limited to runtime settings and Crew identity. Use a trusted sandbox and operator-controlled credentials. A temporary directory and a filtered environment alone do not provide operating-system isolation. Candidate files up to 8 MiB stay in private history until the check and read-only review succeed. Crew verifies the destination again before installing the approved result. Keep the private state and the worktree together across restarts.

To run an approved deterministic tool in place of an editing model, grant the coordinator `use-tool` and add `"tool":{"name":"find-failures","proof":"ACTIVE_DEFINITION_HASH"}` to the selected worker's role. Use the exact active proof from `crew tool show`, one input and one output. The host runs `crew tool run NAME PROOF` locally with a deadline. The ordinary check and separate review still apply. A failed deterministic transform needs another eligible worker and substitution permission to retry. Roles that point to the same definition cannot substitute for each other. A preference earned by a role applies only while that role still uses the same implementation and tool proof. An unavailable or retired definition blocks that role. If the approval changes during a pause, explicitly revise the plan to discard the obsolete candidate. Missing capabilities produce an inactive specialist proposal with the required files and time limit. Only the operator can grant that access.

Use `crew plan --state-root ../state batch report` to read the current result without dispatching work. It returns JSON and exits 0 only for a complete plan. It rechecks approved files and dependencies. Each criterion includes its requirement, responsible worker, status, reason, attempts, check and exact review proof. Its counters cover work since its last invalidation. Overall and role totals include earlier attempts and replaced versions. `turnMs` and `checkMs` measure recorded operation durations. Provider tokens sum input and output once. Missing observations stay unknown.

For optional human activity and actual charges, supply `../state/.crew/history/batch.measurements.json`. Use the current plan ID and the event IDs of the launches into `working` or `reviewing`. The operator supplies these observations outside the model. Example values below are illustrative.

```json
{
  "plan":"PLAN_ID",
  "through":"LAST_EVENT_ID",
  "coverage":"partial",
  "interventions":[{"task":"line","kind":"approval","seconds":30}],
  "charges":[{"event":"WORKER_LAUNCH_EVENT_ID","usd":0.02}]
}
```

Use `approval` for a mandatory decision, `assistance` for an extra human intervention and `consultation` for a status inquiry. Exclude the initial request. Use `complete` only if every relevant human channel was observed across the run. Copy `through` from the latest report and include an explicit `interventions` list. An observed run with no activity uses `[]`. Missing or partial coverage leaves `interventionStatus` at `unmeasured` and active seconds at `null`. `knownCostUSD` counts supplied charges. `actualCostUSD` needs a charge for every turn in the subtotal. Invalid, duplicate or out-of-date measurements cannot contribute to totals or change acceptance.

### Optional controls for planned queues

Use the [engineering guide](docs/self-management.md) for a complete example, the recovery rules and a reproducible comparison of learning policies.

- For deterministic results, set `evolution.queue.references` to a map of queue names to output paths and expected lowercase SHA-256 digests. Every output of the selected queue must be covered. A mismatch prevents review and delivery. A match still requires the normal checks and a separate approval.
- Set `evolution.queue.reuse.mode` to `off`, `worker`, `diagnostic` or `both` (default). Add check names to `reuse.draftOnly` to skip those lessons when the destination is absent. Inspect `criteria[].learning` and `criteria[].reference` in the plan report. An invalidated or independently rejected correction cannot guide a new attempt.
- Both settings belong in the operator's external project. Either setting requires a planned queue. Use `revise` with a reason for changes affecting an existing plan.

For a [measured pilot](docs/self-management.md#measure-a-pilot), include `through` from the current report in the measurements file alongside `plan` and complete intervention coverage. Supply proof-bound `assessments` for products without pinned references. Run `crew plan --state-root ../state batch pilot` to measure correct deliveries, automatic handoffs, `humanSecondsPerStart` and verified corrections. The command exits 0 only for a verified pilot. Inspect its counts before drawing conclusions about autonomy.

Run the pilot before rotating measurements. A valid rejection of a reused product quarantines the actual source across restarts. Inspect `quarantine` and preserve the private journal and cursor. See the [validation checklist](docs/learning-validation.md) for the controls and remaining live trial.

## Evolve a project

Set the agreed goal in `.crew/goal.md`. Run `crew evolve` with an assigned `CREW_SESSION` and reuse that session for the same goal. A turn pursues one verifiable outcome and leaves its changes for independent review. The next turn reads the prior checkpoint. If two turns report the same blocker, the supervisor is prompted to change approach or identify the specific intervention required.

Set the project's default development model in `.crew/config.json` under `evolution`. An assigned `CREW_MODEL` takes precedence. Use model IDs available to the Codex account running Crew. The optional visual QA model is recorded in the review instructions for a separate reviewer.

```json
{
  "evolution": {
    "model": "gpt-6.2-sol",
    "visualQaModel": "gpt-6.1-terra"
  }
}
```

Crew accepts a single completed provider turn per launch. A message after completion, a duplicate end marker or an unfinished additional turn invalidates that launch. A blocked turn's lesson stays in the private report as a draft. A verified checkpoint may inform the same session and goal. Only lessons with a recorded goal acceptance enter general recall from simple evolution. The historical report describes the original decision. Run the goal again to verify that the files still match.

A one-shot `verified` result records a **checkpoint** and exits 2. A blocked outcome or an exhausted turn budget also exits 2. Failed providers or malformed results exit 1. Only a verified goal exits 0. `crew report` separates checkpoints from resolved tasks and preserves the time and provider token counts when available. Cached input is part of the input count. Missing counts stay unknown.

For an exact deliverable, the operator can pin a reviewed reference in the selected project's private `.crew/config.json` under `evolution.acceptance`. Generate the value from an independently approved file outside the worktree. Keep the policy in a separate, trusted state directory. The worker never selects which files or hashes to accept.

```sh
node --input-type=module - ../state/.crew/goal.md ../references/approved.txt <<'JS'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const sha = data => createHash('sha256').update(data).digest('hex')
const goalSha256 = sha(readFileSync(process.argv[2], 'utf8').trim())
const files = { 'result.txt': sha(readFileSync(process.argv[3])) }
console.log(JSON.stringify({ goalSha256, files }))
JS
```

The file map accepts 1–100 relative output paths. The host checks every byte against the references, rejects links and binds the proof to the goal, workspace, file modes and attempt. It checks the current files again on replay. A missing policy, a legacy claim without proof or a changed output leaves the goal pending. To replace an old acceptance, review the new reference and start a fresh session. For behavioral criteria or a separate reviewer, use a queue below.

Use `crew evolve --contribute <summary-file>` to authorize a local contribution draft if the turn records a verified candidate lesson. Choose a writable file in the current code workspace outside private Crew state. The worker receives the file path and can write a sanitized summary there during the turn, or you can supply a prepared summary. Crew saves the draft in the selected project's private `.crew/proposals/` directory for independent review. Sharing requires separate approval.

If draft creation fails, the candidate remains recorded and the command exits with code 1. Correct the summary and rerun with `--contribute` for the same goal and `CREW_SESSION`. Crew retries the latest opted-in candidate before starting a worker. An identical draft can be reused and an existing draft with different content is preserved. Use plain `crew evolve` to advance a verified checkpoint. You can also use `crew contribute <lesson-id> <summary-file>` to prepare a draft manually.

### Run bounded follow-through

`crew evolve --supervise 3` authorizes up to three sequential worker turns for the current goal and session. The budget accepts 1–100 turns and counts attempted worker turns. A blocked result allows another turn only if it includes `"retryable": true` for a materially different action within the current authority. Independent review and decisions requiring the operator are stop points. Plain `crew evolve` still runs one turn.

The supervised command prints its stop reason and turn count and records them in the session log. It exits 0 only on verified completion. A budget stop exits 2 and leaves the goal unfinished. It exits 2 on a blocked outcome (including a retryable blocker on the last turn), repeated blocker ID, repeated verification evidence, or a changed goal. Model errors exit 1 even if followed by a completion event. Crew compares both `verified` and `complete` against prior verified evidence in the same goal and session after normalizing whitespace. The host checks the reviewed reference independently of the worker's evidence text. The turn budget leaves per-turn duration and provider cost variable. Crew checks the starting goal file between turns and after the worker returns. If it changed during a turn, review the workspace before resuming.

You can combine `--supervise` with `--contribute <summary-file>` to authorize one local draft. A successfully created or replayed draft consumes that authorization. Later turns can still record lessons and reuse prior ones. A draft error stops the run so you can correct the summary.

Both evolution modes use a nonblocking OS file lock in the selected private history directory. Evolution requires Perl with `flock` support and a filesystem that supports advisory locks. Use the same `--state-root` from each worktree sharing project state. A competing invocation exits 2 before starting a worker. When a runner crashes, its worker retains the lock until it exits. The OS then releases the lock automatically. Leave the lock file in place.

### Run a local queue with independent review

Add `--queue <id>` to supervised evolution to hand off between tasks in the same worktree. The operator supplies a separate state directory, a goal, the allowed agents and a trusted acceptance check for each context. Queue turns use these inputs and a fixed worker or reviewer prompt. Include all mandatory constraints in the goal and checks. Queue mode is opt-in. Its journal is local and separate from issue trackers. It does not change a board, merge code or publish a contribution.

For example, start in a disposable Git worktree with two sample text files, `a.txt` and `b.txt`. Create an empty sibling directory `../state` and run `crew init --state-root ../state` once. Set `../state/.crew/goal.md` to “Normalize the samples to one trimmed, lowercase line each. Preserve the words.” Add the following `queue` field inside the existing `evolution` object in `../state/.crew/config.json`, keeping other settings.

```json
{
  "queue": {
    "agents": { "operator": ["start", "review", "complete", "block", "retry"] },
    "checks": ["normalize"],
    "timeoutMs": 120000,
    "revokedLessons": []
  }
}
```

The caller needs an assigned `CREW_SESSION` and an authorized `CREW_AGENT` (`operator` here). The grants `start`, `review`, `complete` and `block` are required. Omit `retry` to forbid automatic corrections. To allow a worker to suggest a tool, explicitly add `propose-tool` to the coordinator's grants. A ready response may include `toolProposal` with a name and a declarative spec using synthetic examples. The host records at most one inactive candidate per task, tagged with the queue, task, attempt and author. The proposal supplies no acceptance evidence. Test fresh cases and approve separately. The dedicated `tool-maker` role cannot launch general commands or writable workers through Crew.

The host reserves `reviewer` for separate read-only Codex processes. Use a trusted launcher to assign identities and protect state outside the worker's writable workspace. The local policy checks the assigned name and relies on the launcher's existing access controls.

Save this array in `../state/.crew/history/sprint.queue.json`. Use 1–100 tasks, distinct worktree-relative output files and optional dependencies on earlier task IDs. Include every file needed to verify each result. Files may be created during the turn. Aliases, symlinks and shared output paths are rejected.

```json
[
  {"id":"A","goal":"Normalize the first sample","context":"normalize","files":["a.txt"]},
  {"id":"B","goal":"Normalize the second sample","context":"normalize","files":["b.txt"],"after":["A"]}
]
```

Create the operator-reviewed check at `../state/.crew/skills/normalize.test.mjs`. Crew runs it directly with Node in the worktree. The check receives `CREW_TASK_ID`, `CREW_ATTEMPT` and `CREW_TASK_FILES` (a JSON array). It executes with the host's privileges. Keep it self-contained and read-only. Treat workspace contents as data and never evaluate commands from tasks, files, model messages or history. A short test name such as `newline-required` supplies a diagnostic for a correction.

```js
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('newline-required', () => {
  for (const file of JSON.parse(process.env.CREW_TASK_FILES)) {
    assert.match(readFileSync(file, 'utf8'), /^[^\r\n]+\n$/)
  }
})
```

With the assigned environment and a working Codex CLI, run the following commands from the worktree.

```sh
crew evolve --state-root ../state --supervise 6 --queue sprint
crew report --state-root ../state
```

- The 1–100 turn budget counts each worker and reviewer launch. Each process and check has its own deadline (500–900000 ms, default 120000). A worker can request a retry for a temporary failure. Failed checks, requested changes and interrupted edits allow at most one correction with a new attempt ID and diagnosis. An interrupted review or timed-out check can repeat the read-only stage once with new evidence.
- Crew records each transition in `../state/.crew/history/sprint.events.jsonl`. A task needs a successful check with at least one passing test, no skips or failures and a separate approval tied to the exact attempt, file digests and check run. A merge alone cannot complete a task. Permanent blockers leave dependents pending and allow independent tasks to proceed.
- Exit 0 means every task passed and the reviewed files still match. Exit 2 covers a blocked queue, exhausted budget, changed evidence or busy lock. Invalid arguments and runner errors return a nonzero status. Repeat the same command after a budget stop or restart. The deadline process keeps the lock until the active worker exits or times out, even after a runner crash. Preserve the journal and its adjacent `.events.head` cursor together. A lost tail or modified record stops dispatch even if the remaining JSON is readable. A single complete event written just before an interruption can be recovered. For changed inputs, stale approvals or a terminal blocker, inspect the evidence and use a new queue ID for revised work. Keep the same worktree, model, goal, manifest and checks while resuming.
- Only a failed check followed by changed output, a fresh pass and approval can earn a local lesson. Its only effect is to run the same check before a comparable edit in this worktree, goal, context and model. The diagnostic comes from the new run. The normal check and review are still mandatory. A reuse that needs another edit or ends blocked retires the lesson. To revoke one manually, add its task history ID to `revokedLessons`. Prior evidence stays visible in `crew report`.

Reproduce the two-task comparison offline from source with `node crew.mjs run tests node --test tests/evolution-queue.test.mjs tests/distribution.test.mjs`. Only the model calls are simulated for this comparison. The fixture measures both launches and retries and verifies the resulting files.

### Measure follow-through

Run `node crew.mjs run compare-tools node tests/fixtures/compare-tools.mjs` to reproduce the two 100-line samples with locally approved recipes. It checks exact outputs, quarantines the distinct-only recipe when frequencies matter, then tests a counted replacement on new inputs. Every approval is scripted in an isolated fixture. The JSON Lines include the tool proof, bytes, elapsed time and unknown token savings.

Run `node crew.mjs run compare node tests/fixtures/compare-plans.mjs` in the source checkout for a controlled comparison of cold, learned, revoked and changed-context plans. It alternates input variants, checks held-out file contents, and reports preparation runs, recoverable failures, a pause and expected rejections as JSON Lines. Records include event IDs, handoff intervals, attempts, check runs, reviews and scripted resumes. The fixture programs the worker's response to a diagnostic. It measures the CLI, orchestration and review protocol. It cannot establish provider quality, token savings or a production autonomy rate.

Compare one-shot and supervised runs on comparable goals with the same acceptance checks, model, and permissions. Count operator launches and interventions, time from the first launch to verified completion, repeated checks or blockers, and final acceptance results. Use the timestamps and stop reasons in the private session log and the durations, evidence, and available provider usage in `crew report`. Keep unavailable usage and cost marked unknown.

The offline two-turn fixture uses two operator launches in one-shot mode and one in supervised mode. Both paths run two workers and record the same verification evidence. Run `node crew.mjs run tests node --test tests/supervisor.test.mjs` from the source checkout to reproduce that comparison.

## Version boundaries

`VERSION` identifies the installed core. Project settings live in `.crew/config.json`, separate from the reusable framework files. Updates require the same major version and cannot move the project pin backward. Review the [changelog](CHANGELOG.md), its [unreleased entries](changes/README.md), [working agreement](core/constitution.md), and [release validation skill](skills/validate-release.md) before adopting a new release.

In the source checkout, run `node crew.mjs` in place of the installed `crew` command. The local `./watch` utility can follow public messages or inspect a private debug trace by session ID; traces are not included in packages.

`./watch [--state-root DIRECTORY] [--debug SESSION]` uses the checkout's `.crew/` by default. Pass `--state-root` to follow an existing project's public agent messages and recorded tool activity. Relative paths are resolved from the invocation directory. Pass `--debug SESSION` to view a private debug trace explicitly.
