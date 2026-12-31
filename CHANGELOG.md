# Changelog

## Unreleased

- `crew pr-feed` makes one pass over your cards of a GitHub project and starts, one at a time, the validation of their open pull requests. `--print-dag` prints the Dagu schedule that repeats it. A completed run of a ticket moves to `.crew/flows/completed/` when the feed validates it again, and `crew audit` counts it as archived. It starts nothing while the [autopilot](docs/autopilot.md) is on. See [pull request feed](docs/pr-feed.md).

- `crew pr-feed` can also work through cards without a pull request: an optional `tickets` queue in `.crew/pr-feed.json` starts the listed tickets one at a time, each once, with the brief you write for it. A ticket with work of its own, in its worktree, in the branch it would be created from or in an open pull request, is skipped. A blocked run is announced and the queue goes on; it stops after a run that got no plan or two blocked runs in a row, until you act on one or edit the list. Nothing starts while a session still works on the last ticket, and `tickets.minFreeGb` stops every start when the disk is nearly full. See [ticket queue](docs/pr-feed.md#ticket-queue).

- A GitHub board refresh that fails on a card or pull request that GitHub will not give now names it.

- `crew-factory monitor` now opens the terminal view without a native runtime. Existing `monitor --defrag` commands still work.
- Crew Factory can validate an existing pull request and, with an approved plan, fix it on its own branch: `crew start ETP-n --repo <name> --flow <flow> --pull-request <n>` with a `pullRequest` policy in `.crew/factory.json`, or `crew-factory request <policy> <id> --pull-request <n>`. A pull request that passes gets no worker or commit. Publication is off unless the policy says `"push": true`, adds one commit on the validated head, never overwrites a branch that moved and never writes to `main`, `master`, the default branch, a protected branch or one in `protectedBranches`. The flow has a single Factory stage. See [validating an existing pull request](docs/flows.md#validating-an-existing-pull-request).

- Add the [autopilot](docs/autopilot.md), off by default. Switched on by the owner with **Iniciar** or from **Acciones**, it takes one task at a time from a GitHub Projects board, starts its flow, retries or unblocks it within fixed limits and keeps the board columns current, until the pull request is ready for a person to merge. It asks for a person with one comment on a blocked card. It never merges, closes an issue or approves a pull request. One agent works at a time: a flow that waits for a GitHub check lets the next task start. The queue, what waits and what needs you show beside the tickets and in **Acciones**. `node crew-ui/autopilot.mjs --dry-run <project>` shows what it would do.
- Fix a CI wait that stayed pending after its check had succeeded when the run came from `workflow_dispatch`: the check runs of the exact commit are read too.
- A stage that ends `CREW_RESULT: BLOCKED` keeps the start of its report, so its retry reads why it stopped.

- A Crew Factory project can define its own stages in `task.workflow.flow` of `.crew/factory.json`: which workers implement in what order, where checks and review run, and where a rejection returns. Every change still has to pass the checks and then an approved review. `crew-factory flow check <file.json>` validates a file without creating anything or calling a model. Projects without the field are unchanged. See [project flows](factory/README.md#flujos-por-proyecto).

- A Crew Factory check that uses `--offline` now blocks the stage before any agent runs, and `crew start` refuses it before creating a worktree, instead of failing after the worker when a package version is missing from the cache. Checks have network: use `--prefer-offline` with npm. See [running a stage with Crew Factory](docs/flows.md#running-a-stage-with-crew-factory).

- The Crew Factory Codex worker now has network access by default, also on a resumed session. `"network": false` in `task.workflow.worker` of `.crew/factory.json` disables it; a worker with network can send out whatever it can read. Runs approved earlier stay without network. See [the worker network](factory/README.md#red-del-worker).

- A Crew Factory check that fails with npm's own dependency, network or authentication error now pauses the run without spending another worker attempt. **Reanudar**, or `crew resume`, repeats the checks on the same change. See [environment failures](factory/README.md#fallos-del-entorno).

- Install `crew-factory` alongside `crew` for direct access to the bundled Factory CLI and its MCP server.

- A code stage of a flow can run with **Crew Factory**, the development core now shipped in `factory/`: `"engine":"factory"` in the template and `.crew/factory.json` in the project. **Flujos** shows its plan, blocks, attempts, changed files and tokens, and the person approves or rejects the plan there. Flows without the field are unchanged. It needs the `codex` command. See [running a stage with Crew Factory](docs/flows.md#running-a-stage-with-crew-factory).

- **Acciones** is decided with one click on each card: **Aceptar** or **Rechazar**, with the rest under **Ver detalles**. Accepting a `manual` proposal now queues one job of the project operator that applies it and records the outcome, instead of recording that the owner did the work; a failed or expired one offers **Volver a intentar**. A server without the Claude operator refuses the acceptance and leaves the proposal pending, and the terminal CLI is unchanged. When the browser cannot decide, the page says why and offers **Recargar para decidir** if that helps. See [human actions](docs/human-actions.md#dashboard-decisions-and-agent-help).

- Add the [Steward audit](docs/audit.md). `crew audit --json` inspects a clean revision. Steward sessions and `--record` save bounded local observations, recurring proposals and available measurements per accepted product for **Estado** and project-wide `crew_status`. A separate private state root can be bound to an owner-selected checkout and exact revision. The UI and verified project-wide MCP report the last attempt separately from historical evidence, without running Git on reads. Existing permissions and gates stay in force.

- Extend the audit with role capabilities, multi-language test and CI detection, dated answers and project criteria. Separate planned coverage from live and archived flow activity. Preserve review conflicts and policy problems even when a project declares an exception.

- **Costos**, a new dashboard view after **Token Saver**, shows what each task cost: total, average per delivered ticket, what blocked or failed attempts, rejections apart, stages repeated after passing and undelivered tickets cost, which tickets are unusually expensive, and a breakdown by stage, model, ticket and attempt, for all time, today, yesterday, the last 7 or 30 days or chosen dates, and for one stage or all. A period or a stage counts only its own attempts. It is what Claude Code reports, not a subscription invoice, and it does not count the project chat, standalone sessions or agent summaries. See the [dashboard guide](crew-ui/INDEX.md#costs-view).
- **Costos** also shows what the project's operator cost, in its own **Operador** block with its sessions and cost by model, and a **Flujos + operador** figure. It follows the period, not the stage filter, and no ticket or flow figure includes it.

- **Primeros pasos**, in the sidebar and on an empty **Sesiones** view, asks the project operator for a setup guide: it sends one message on **Global** and later reopens that thread. Without the operator it shows a written guide. See [first steps](docs/operator-chat.md#first-steps).

- Outside Etendo, the operator's own conversations are no longer listed as project sessions, and the start and end of a flow stage in the activity now open its conversation.

## 0.5.2

- The designer's plan stays available after the design stage: **Ver plan del diseñador**, in the ticket's **⋯** menu, opens it read-only.
- `flowPolicy.agentCommands` in `.crew/workflow.json` lists command prefixes, such as `node --test` or `npm test`, that flow stage agents may run without approval. It is empty by default and pinned when a run starts. A test command runs code the agent wrote, with everything the user account can do. See [commands a stage may run](docs/flows.md#commands-a-stage-may-run).
- **Descartar flujo**, beside the retry of a blocked flow, ends it: Crew ends its Dagu run, archives it and frees the task key, which also frees a place of the outside-agent limit. The task's files stay. See [discarding a blocked flow](docs/flows.md#discarding-a-blocked-flow).

## 0.5.1

- **Zoom**, beside **Apariencia**, scales the dashboard from 80 to 150 %. It is remembered per browser and reaches its other tabs. See the [dashboard guide](crew-ui/INDEX.md#appearance).
- A `mermaid` block in a design plan is drawn as a diagram, with its source under **Ver código**; what is approved is still the text of the plan. Mermaid 12.4.1 ships with the package and is loaded only for a plan with a diagram. The page's content security policy now also allows `data:` images, which is how a diagram is shown. The designer is asked to draw a flow, state or data relation when that is clearer. See [plan diagrams](docs/operator-chat.md#plan-diagrams).
- The plan dialog has **Exportar Markdown**, the exact text of the shown version, and **Exportar PDF**, through the print dialog of the browser. See [exporting a plan](docs/operator-chat.md#exporting-a-plan).
- While a ticket is in a design, the conversation with the designer is its main window: a chat that fills the column below the stages, with your requirement first, the box always at the bottom (**Enter** sends, **Shift+Enter** adds a line), your answer shown with **Enviando…** and a note while the designer works. The plan is a card inside it, and the other agent conversations stay under **Otras conversaciones**. A failed read keeps what was on screen, and an answer left unsent when a design ends stays in the ticket to copy or discard. See the [dashboard guide](docs/operator-chat.md#designs-and-new-tasks).
- A task can start from a requirement and be designed with you before any code is written. **Nueva tarea** in the dashboard, or a request to the project operator, creates the issue when you give none, prepares the workspace and starts a designer. When it has a question or a plan, the ticket shows **Espera tu respuesta** under **Requieren atención**, and you answer or approve in its **Diseño** conversation. After your approval Crew writes the plan to the issue and development starts. Only you can approve, from the page. A plan changed afterwards stops the flow until you restore it, and a design you no longer want can be discarded. A project opts in with `extends: "design"` in `.crew/flows.json` and names its Jira or GitHub tracker in the `issues` block of `.crew/config.json`. See the [dashboard guide](docs/operator-chat.md#designs-and-new-tasks), [approving a design](docs/flows.md#approving-a-design) and [new tasks](docs/launch-adapters.md#new-tasks).
- Add `crew insights [--since] [--until] [--ticket] [--json]`: deterministic usage facts computed from flow timelines and Claude and Codex transcripts (first-pass yield, owner wait, block causes from a versioned rules file, tokens and cost, ranked recommendations with evidence). `--ticket` prints the fact sheet that `token-saver` and `mejora-continua` should read instead of logs. The background loop feeds the detectors into the improvement lifecycle with predefined success criteria, and the token audit adds provider, model, effort, cost and attempt per session. See [usage insights](docs/insights.md).
- A flow stage can name its own `model`, also in an extended template. Crew pins it when the run starts and keeps it for retries, continuations and recovery; a stage without one uses the model of the flow launch. See [task flows](docs/flows.md).

## 0.5.0

- Add `crew mcp --state-root <path>`, a stdio MCP server for agents Crew did not launch. It only offers `crew_flows`, a bounded status, and `crew_start_flow`, which reserves a saved flow for the project scheduler to start. Such runs are marked `outside-agent` in their timeline, and a project accepts at most 3 unfinished ones. See [MCP for outside agents](docs/mcp-client.md).
- Add `crew roles import <file.json|->`: role definitions from a JSON document become `.crew/agents` files. Importing again updates and removes only the files it generated; a manual or edited file, a role of another source and a removed role that a flow uses are reported as conflicts. See [imported roles](docs/roles.md).
- Task flows can run on an external Dagu: set `CREW_DAGU_URL` (a loopback address and port), `CREW_DAGU_USERNAME` and `CREW_DAGU_PASSWORD`. Crew then only calls its API, keeps the credentials away from every process it starts, and never falls back to the private service. A run stays with the kind of service that started it. Without these settings nothing changes. See [external Dagu](docs/dagu.md#external-dagu).
- Add hosted mode: with `CREW_UI_SOCKET`, `CREW_UI_ORIGIN` (HTTPS, or HTTP on `localhost`) and `CREW_UI_ADMIN_USERS` or `CREW_UI_ADMIN_GROUP`, the dashboard serves one project behind a login proxy over a Unix socket, which may sit in `/tmp`, for those administrators. Browser decisions are disabled unless `CREW_UI_APPROVALS=1`, because a process of the same user could forge the identity. Without these settings the loopback dashboard is unchanged. See [hosted mode](docs/hosted.md).
- The dashboard has two skins, chosen with **Apariencia**: **Crew**, unchanged and still the default, and **VS Code**, a dark one. The choice is remembered per browser. See the [dashboard guide](crew-ui/INDEX.md#appearance).
- The sidebar lists tickets that need attention first, under **Requieren atención**: the total, five rows and **Ver todos (N)**, whatever the stage filter says. One **Operador** panel holds the ticket chat and the global operator, switched with **Ticket** / **Global**, and **Para: …** names the recipient beside the message box. At 1100 px and below the operator is a drawer, and at 850 px and below the sidebar is one too. The message box above the iPhone keyboard has not been tested on a device. See the [operator chat guide](docs/operator-chat.md#operator-panel).
- The dashboard shows one status per ticket, with the same label and color in every view. A blocked or failed state is red, waiting for CI or approval is amber, running takes the accent color of the skin (purple in Crew) and completed is green. A finished run says **Terminó**, adding **Etapa bloqueada** or **Etapa rechazada** only when the flow recorded it, and a failed one says **La ejecución falló**. In an agent conversation the author shows only when it changes, and a long opening request is collapsed behind **Ver encargo completo** / **Ver menos**. See the [dashboard guide](crew-ui/INDEX.md).
- The ticket view says why a ticket is stopped or waiting in a notice with its actions, shows the flow stages in one line with **Ver cronología** for the full timeline, and keeps secondary details in a **⋯** menu. **← Conversaciones** and Escape leave a conversation, **Seguir mensajes nuevos** follows its end, and a button counts the messages that arrived while you were reading above. See the [dashboard guide](crew-ui/INDEX.md#ticket-view).
- New project task flows run on Dagu. The enabled scheduler starts a private engine on demand, resumes the same run after an interruption and checks the waiting stage before launching an agent. Existing flows retain their original execution path. Install Dagu 2.25.2 on the server's `PATH`. See [setup and recovery](docs/dagu.md).

- Add a project queue for human actions. Agents can propose a command, Crew session, flow or manual task. The owner can inspect one item in the dashboard or CLI and confirm it in a terminal. Crew rechecks the requirements and records the actor, time and result. The operator reports pending actions separately from verified outcomes.
- The operator chat is now a global channel of independent threads: each request is a queued job (`POST /operator-job`, followed through `GET /operator-updates`), threads open as their own view with **Volver** (back to the last message), a **↓ Último mensaje** pill, and short Haiku thread summaries. A global operator can list, read and delegate to threads through `crew_list_threads`, `crew_read_thread` and `crew_ask_thread`, and `crew_schedule_current` resumes the same thread. Tool calls are kept with their title, input and output, redacted and bounded like session evidence. See `docs/operator-chat.md`.
- Add an allow list of Crew process sessions (default `crew-steward` and `crew-improve`, configurable with `stewardSessions` in `.crew/config.json`, case-insensitive). They always launch from the project root through the generic adapter, even in Etendo projects, with a `steward` Crew MCP mode (read/continue/relocate/clear-stale and ticket-aware status in Etendo, project session start/continue, scheduling; never `ui_*`, `crew_create_worktree` or `crew_start_session`) and a read-only command allow list passed with `--settings`. Other sessions are unchanged. See `docs/launch-adapters.md`.
- The project page can archive every session named by a bare UUID in one reversible step (**Archivar sesiones UUID**) and restore them (**Restaurar sesiones UUID**). Explicitly named sessions stay visible, live or task-locked sessions are skipped, and only the view preference `.crew/operator-chat/archive.json` changes (now up to 5000 names).
- Replace the operator chat's fixed 120 s deadline with configurable inactivity, pending-tool and whole-turn limits. Stop a CLI that lingers after its result, and keep the page waiting for long turns.
- Each operator chat turn shows a compact activity line between the message and its reply, updated while the turn runs.
- The operator chat’s per-response details show elapsed time, per-tool timing, safe metadata about each call and result (never commands, patterns, prompts or contents), observed Crew files and skills, and a per-response token total.
- Outside Etendo, the project page with `--claude` now shows only the Claude sessions its own records bind to it (Crew launches and the project operator), under their session name and role. Native sessions started by hand under the project folder, and sessions of nested or other Crew projects, no longer appear. Etendo is unchanged.
- Add durable one-shot scheduled tasks: `crew_schedule_current` resumes a Crew-launched Claude conversation and `crew_schedule_new` starts one, from the Crew MCP or `crew schedule`. Claude-mode UI servers dispatch them once. Launched sessions can now call both tools. See `docs/scheduled-tasks.md`.
- Allow planned queues to check operator-pinned output hashes before review and to control worker preference and diagnostics separately. Skip obsolete or independently rejected corrections.
- Add `crew plan NAME pilot` for independent product grades, assisted work, corrections, handoffs and cost per correct result. See the [engineering guide](docs/self-management.md).
- Quarantine the source of an independently rejected lesson reuse across restarts, planning, dispatch and recall. Keep human time unknown until explicitly measured. Add equal-skill comparisons and an optional observer for paired trials.

- The project operator chat now runs in YOLO mode: Claude's native shell and file tools, no approval prompts, no command sandbox. It is not confined to the project directory. Ticket and session workers are unchanged.
- The project page has **Iniciar** (in Claude operator mode: explicit session name, configured role, model and prompt, with the same launch rules as `crew_start_project_session`) and **Archivar** / **Restaurar** for sessions that are not Etendo tickets. Archiving only hides a name from that project's page (`.crew/operator-chat/archive.json`); running sessions are refused and no record or native log is changed.
- Require reviewed reference files for simple evolution completion. Pending checkpoints and exhausted turn budgets exit 2. Queue users retain independent behavioral checks and review.
- Include chat, recovery and optimization records in local Git exclusions on initialization and compatible updates.
- Run approved, pinned tools as local workers under an explicit grant, with the same acceptance checks and review as model edits.
- Preserve pending candidates and retry limits across unrelated revisions. Recheck carried work before issuing a new review proof.
- Report current per-criterion evidence and per-role usage, with optional operator-recorded costs and human interventions.
- Prefer a still-authorized worker who completed a verified correction. Record excluded sources and honor revocation before dispatch.
- Execute planned criteria in isolated copies with cumulative budgets, optional role substitution, fresh review and recoverable delivery.
- Compile approved checks, file scopes and unordered criteria into versioned local plans with explicit revisions.
- Add opt-in local task queues with bounded corrections, durable handoff, fresh acceptance checks, read-only review and revocable preflight lessons.
- Allow explicitly authorized queue workers to suggest inactive tool candidates. Reserve tool-maker for its restricted workflow.
- Compare tool output on fresh pairs and include setup and re-reads in measured net tokens. Quarantine versions that lose required information.
- Keep new tools inactive until an operator reviews fresh tests. Versioned revisions support quarantine and rollback. Mi Crew lists approved recipes without exposing their inputs.
- Include a default tool-maker role and `crew tool` for tested, reusable text and JSON transformations. Local use records input and output byte counts.
- Reject stale supervised completion and failed model streams. Correct relative CI watcher roots, initial heartbeat timing and a first-turn chat reload race.

- Operator chat reads the Claude CLI's `stream-json` output and stores, per response, the Crew MCP tools it reported (name and outcome) and its reported input/output/cache tokens. A collapsed "Detalles por respuesta" panel beside the chat shows them; earlier messages and missing usage are stated as missing. Tools of a running turn follow the existing 3 s thread poll (not real time). No quota, cost or totals are computed.
- Etendo launches validate the ticket worktree (real git checkout, no symlinks, no fallback) before `bin/crew run`; `crew run` refuses a real directory outside `CREW_REQUIRE_CWD_WITHIN` and records the real directory in `.crew/sessions/run-cwd.jsonl`.
- `crew_status` and the UI show each session's placement (inside, outside with its real path, or unknown for sessions without evidence).
- New `crew_create_worktree` MCP tool and UI button run the workspace `bin/worktree <ticket>` (idempotent, never overwrites a partial worktree).
- New `crew_relocate_session` MCP tool and UI action: scoped stop of the exact launched process, hashed recovery artifact, provable changes carried without overwriting, and a verified context handoff to a new session in the worktree.
- Generic project sessions: `crew_start_project_session`, `crew_continue_project_session` and `crew_status {session}` start, continue and inspect a named session (for example `token-saver` on `crew-optimization`) from the project root through the core `crew run` in any project, with role/workspace validation, per-name ownership (`session-<name>.lock`) and continuation checks. Launches go through trusted local launch adapters (`CREW_LAUNCH_ADAPTERS`, `createHandler({adapters})`); Etendo is one adapter and its ticket tools and safeguards are unchanged. See `docs/launch-adapters.md`.

- Task locks (session, worktree creation, relocation) now carry a real identity (token, process start time and command, session, agent, cwd, timestamps) in a `<lock>.lockmeta.json` sidecar; the lock file keeps its legacy pid-only content, and legacy locks are enriched from the matching launch record. Liveness is `alive`, `stale` (`pid_not_found`, `pid_reused`) or `unknown` (a legacy pid-only lock with no independent identity, or a malformed/unsafe file; blocks like alive, never released). `crew_status` also returns top-level `liveness`, `running` (true only when verified alive) and `blocked`, chosen across all lock kinds. `crew_status` exposes `task`/`locks`; new `crew_clear_stale_task` (explicit ticket, `dry_run`, audit); startup reconcile records stale locks without touching healthy or detached-alive ones; a proven stale lock no longer blocks a launch; the page shows "Obsoleta" and "Liberar".
- New read-only `crew_read_session` MCP tool (operator, Etendo only): explicit ticket plus full session UUID, authorized only by Crew's own records for that ticket (never by page state); returns agent, model, real directory, run count, final lifecycle (running/completed/failed/interrupted with exit code or cause), the latest recorded error and the last redacted messages, capped near 30k characters. `crew_status` sessions now carry `lastState` and a one-line `lastError`.

- Etendo ticket sessions now always start in the ticket worktree root (Etendo core) for every role. The other three repositories (`schema-forge`, `schema_forge_core`, `modules/com.etendoerp.go`) are reached from it. Exception: an older native Claude session that began in a directory inside the same worktree resumes from exactly that validated directory (with `--add-dir <worktree>` and `--settings <worktree>/.claude/settings.local.json` passed to the Claude executable only); the exception is returned and recorded in the launch record.
- One shared `<worktree>/.claude/settings.local.json` generation (`crew-ui/ticket-settings.mjs`, also a CLI: `node ticket-settings.mjs <worktree>`), identical for developers, QA and reviewers: `Read`, `Edit`, `Write` and `Bash(git -C <repo> *)` allow rules per existing, symlink-free repository directory. It merges into any existing file (keys, rules, deny, hooks, mode preserved), is idempotent, refuses symlinked `.claude` or settings files and invalid JSON, and writes no `defaultMode`, bypass or global setting. Written when `crew_create_worktree` creates a ticket (so an older adapter toolchain still gets it), by `bin/worktree` when the installed toolchain has the generator, and at every launch.
- Relocating a session carries its changes into the ticket repository that shares the original checkout's Git repository, not only the worktree root.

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
