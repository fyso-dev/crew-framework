# Operator chat (Crew UI)

Scope: **Claude only** (`crew ui --claude`). Codex and the normal/non-Claude modes have no operator.

The operator works from the project root, including when the selected ticket has no worktree. Use **Global** for project coordination and **Ticket** to follow one task. Each global request runs independently. Messages for a task share its conversation. See [how the operators work together](#global-operator). The legacy project conversation remains available in `<state>/operator-chat/project-chat.json`.

Available for the Etendo project and for every project opened through the global picker in `--claude` mode. Auth is the CLI's own subscription login (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` are stripped). `CREW_CLAUDE_BIN` overrides the binary (tests). The CLI gets a strict per-process MCP config with only the Crew MCP.

The operator acts as the **project supervisor**. See [Goal, system prompt and SOUL](../core/roles/README.md) for the decision protocol, what is attached on each turn and which safeguards are instructions rather than enforcement.

The Etendo review panel shows queued ticket results and linked PRs and issues, including links without conversations. The trusted local adapter syncs links at startup and every five minutes. DEV and generic projects are excluded, and `CREW_ETENDO_LINK_SYNC=0` opts out. A `waiting` result requires human intervention.

## Dashboard layout

**Sidebar.** **Requieren atención** lists, above **Tus sesiones**, the tickets that need a person, with their total. It shows five and the selected one; **Ver todos (N)** shows the rest and **Ver menos** folds them. It ignores the stage filter, leaves out archived work and is hidden when empty. A ticket listed there is not repeated below.

### Operator panel

One panel, **Operador**, holds every conversation, and **Para: …** beside the message box names who gets the message. The destination is read once, when the message is sent.

- With a ticket open, the box writes to its chat. **Ticket** / **Global** switches, and the label reads **Para: Ticket X** or **Para: Operador global**, followed by **· hilo nuevo** or **· hilo #…** for the global thread.
- A thread without a ticket is picked from a list, offered while no ticket is open or while one of them has something unread (**Para: Hilo sin tarea #…**).
- A ticket the operator opens on screen does not take the box from the global operator until the person leaves that ticket or opens one.

**Drafts.** Each ticket chat, thread without a ticket and global thread keeps its own unsent text, as does a new global message. Drafts do not survive a reload. A dropped global thread with text stays selected and cannot send; **Usar en un hilo nuevo** moves the text.

**Closed, archived and regrouped tickets.** A ticket that closes while on screen is left, address included. The box moves to a new global message and a notice says so; **Ver borrador** hands over unsent text. A closed ticket the person opens again, or reaches with Back, a link or a reload, keeps the box, marked **· cerrado**: the server still takes messages for it. A ticket archived elsewhere stays on screen, marked **· archivado**. When a ticket is regrouped, its draft follows to the new ticket's box, unless that box has one of its own or the move would put it in the box the person is writing in; then a notice keeps it.

### Narrow screens

- At 1100 px and below, the operator is a drawer on the right, opened with **Operador**. The view switches and the token total move into the sidebar.
- At 850 px and below, the sidebar is a drawer on the left, opened with **Tickets**.
- **Cerrar**, Escape, a press outside, or choosing a ticket or view closes a drawer.
- **Tickets** adds the number that need attention (**Tickets, 3 por atender**). At 640 px and below it reads **Tickets, 3** and is still announced in full.
- **Operador** shows the first that applies of **con error**, **N sin leer**, **N en curso**, **N en cola** and **N avisos**. It announces all of them, adding **en todos los tickets** to the running and queued counts.

The message box above the iPhone keyboard has not been tested on a device.

## First steps

**Primeros pasos**, in the sidebar and on an empty **Sesiones** view, opens the operator on **Global** and sends one setup message in Spanish: check what is ready, change nothing without a yes, one step at a time. Choosing it again reopens that thread. If every turn of it failed or was cancelled, it sends the message again in the same thread. Without the operator it opens a written guide, and nothing is sent.

The session list does not include the operator's own conversations. They stay in the operator panel.

## Project status

Open **Estado** from the selected project. The view renders the operator's latest Markdown report and shows its publication time. The project link opens the same view after a refresh, when shared in chat or when opened from a different project.

**Salud del proyecto** shows the [latest Steward attempt](audit.md) and the last complete report with its date, source, revision and pending checks. A failed attempt can leave the earlier evidence visible. Recheck local edits even when both observations share a commit. Expand **Ver criterios y evidencia** to distinguish project settings, owner declarations and recorded execution. **Actividad del proyecto** separates live and archived flow counts. A blocked snapshot may already have been resolved outside the flow. Only comparable accepted batches support measurements per product. Refresh reads the saved records only. An active global operator can inspect the same data through `crew_status({})`. Ticket and thread calls stay scoped.

Ask the project operator to publish a status report and share its link. For example, ask it to include decisions for you, work in progress, dependencies and recent completions. Ask it to link decisions to **Acciones**, link PRs to GitHub and give the verification date for any source it could not refresh. The operator decides when to revise the report. Opening the view reads the saved report at `<state>/operator-chat/project-status.md`.

## Designs and new tasks

A [designed flow](flows.md#approving-a-design) asks a person before any code exists. All of it happens in the dashboard, with or without the operator.

**Nueva tarea.** The sidebar button appears when a flow template of the project has an interactive stage. The form takes the requirement, an existing ticket if there is one, and the template when there are several. Repeating a click or resending after a lost reply uses the same request, so it creates no second ticket. A requirement over 20000 characters or an answer over 4000 bytes is kept and refused with that reason, never cut.

**Unfinished requests.** A request that did not reach a flow is listed in the form, and the sidebar counts them. **Continuar** resumes it. When Crew cannot tell whether the ticket was created, the card says where to look and takes the ticket key; **No se creó el ticket** closes the request. **Abandonar** closes one whose ticket exists and keeps the ticket. Both ask for confirmation and name the request. A request that is being processed is listed as in progress, with nothing to press. A ticket that does not look like the one Crew created is shown before it is used.

**Design conversation.** While a ticket is in a design, its main window is the conversation with the designer: it fills the column below the stages, where the list of agent conversations is for other tickets. While it is **Espera tu respuesta**, the ticket is listed under **Requieren atención**, and a note beside the operator box says that answers to the designer go in the conversation. The operator box keeps sending to the operator.

- It reads as a chat: the designer on the left with its mascot, you on the right, starting with your requirement when Crew created the design from one. Messages use the dashboard's Markdown rules.
- The list scrolls; the box stays at the bottom. **Enter** or **Enviar** sends, **Shift+Enter** adds a line and Ctrl/Cmd+Enter also sends. An answer takes up to 4000 bytes. While it is on its way it shows as your message with **Enviando…**, and it stays in the box until it is accepted. While the designer works, the last item says so.
- A new message shows its end next to the box, or its first line when it is longer than the list. If you scrolled up to read, you are not moved: **↓ Último mensaje** takes you down. When the list changes height, such as with the keyboard of a phone, a reader at its end stays there and anyone else keeps their place. Opening a waiting ticket puts you in the box, unless you are somewhere else or on a small or touch screen.
- The plan is a card after the conversation, with **Ver plan**, **Aprobar plan**, why it cannot be approved, publication errors and their actions.
- **Otras conversaciones** shows the ticket's other agent conversations, and **← Diseño** comes back. The designer's row there opens the design conversation. **Ver actividad completa** opens the designer's read-only transcript. An agent conversation that the page opened on its own gives way to the design once the ticket turns out to have one; one you opened stays. When a transcript covers a design whose approved plan changed, the ticket notice has **Ir al diseño**.
- **Ver plan** shows the plan and, for an issue, the current and new value of each field. **Ver texto original** switches to the exact text of the plan file, which is what gets approved. The dialog always says that the formatted view can hide symbols, and adds a notice when it finds that part of the text is left out, such as the target of a link; no such check is complete. Both views are the same version. **Aprobar plan** is available when the designer has offered a complete plan and the ticket could be read. It approves exactly what is on screen; if something changed, Crew refuses and shows the new version.
- **Reintentar publicación** repeats a failed publication. If the ticket changed, review it and approve again.
- **Restaurar plan aprobado** writes back the approved plan when a later stage found it changed.
- **Descartar**, in the header of the conversation, ends a waiting or stopped design, after confirmation. An answer you had not sent is deleted with it, and the confirmation says so.
- When a design ends in any other way with an answer unsent, the ticket shows the text with **Copiar** and **Descartar borrador**. The page keeps warning before it closes while the draft exists.
- When an action is refused, the message names what is missing and the file to fix, or the next step. The engine's own text is never shown.
- **Actualizar**, also in the header, reads the design and the ticket again. The conversation reads them when it opens and after each action, not with every refresh of the page. When a read fails, what was read before stays on screen with the reason, and nothing can be sent, approved or published again until a read succeeds.

### Plan diagrams

In the formatted view of **Ver plan**, a fenced `mermaid` block is drawn as a diagram, fitted to the dialog, with its source under **Ver código**. **Ver texto original** shows the file unchanged, and approval covers that text, never the drawing. A block that does not parse, or a library that cannot be loaded, leaves the source with a short message. A plan draws at most 12 diagrams, each of at most 10000 characters and 300 edges.

The plan is text written by an agent, so it is not trusted:

- Mermaid runs with its strict security level and without HTML labels. `%%{…}%%` directives and front matter are removed before drawing, so a diagram cannot change its settings, theme or styles.
- The page shows the result only as an image (a `data:` SVG), in which scripts, links and external loads do nothing and no style reaches the page.
- The time limit of a diagram bounds the wait for it. It cannot interrupt a layout that keeps the browser busy.

The library is `crew-ui/vendor/mermaid/mermaid.min.js`, fetched from the same server the first time a plan has a diagram, under the same host and login checks as the page.

To add another kind of diagram, add one entry to `diagramRenderers` in `crew-ui/plan-diagrams.mjs`: its key is the language of the fence and its value a function that takes the source and returns (a promise of) SVG markup. The dialog needs no change. The source limits and the image isolation apply to it too.

### Exporting a plan

Both buttons of the dialog export the version on screen and change nothing.

- **Exportar Markdown** downloads the text of the plan, byte for byte, as `<task>-plan.md`.
- **Exportar PDF** opens the print dialog of the browser, where **Save as PDF** writes the file, with `<task>-plan` as the suggested name. Only the title and the formatted plan are printed, with its diagrams, dark on white whatever the skin and zoom.

The dialog is open only while the design waits for the person, so an approved plan is exported from the issue it was written to or from its plan file.

To add another format, add a `{id, label, run}` entry to `planExporters` in [crew-ui/scripts/plan.js](../crew-ui/scripts/plan.js). The `run` function receives the plan on screen (`task`, `text`, `rendered` and `drawn`, which resolves once its diagrams are drawn).

**Routes.** Only the page uses them; no MCP tool approves, answers as the owner, restores, discards or closes a request.

| Route | Body |
| --- | --- |
| `GET /flow-design?task=<id>` | Includes `requirement` (`text`, `at`, `source`) from Crew's own record of the request, not from the copy in the workspace. |
| `POST /flow-design-decision` | `{task, attemptId, action}` with `answer` (`text`), `approve` (`sha256`, `issueDigest`), `publish`, `restore` or `discard` |
| `POST /new-task` | `{requestId, requirement, issue?, flow?}`, or `{requestId, continue: true, issue?, confirmedIssue?}` |
| `POST /new-task-dismiss` | `{requestId, issue?}` |

A blocked flow that is not in design is discarded with `POST /flow-discard` (`{task, attemptId}`), under the checks of a manual retry. See [discarding a blocked flow](flows.md#discarding-a-blocked-flow).

They take `X-Crew-Request: approval` from a browser on the loopback address and the same origin: a `GET` proves it with `Sec-Fetch-Site: same-origin`, a `POST` with `Origin` and `Content-Type: application/json`. This keeps out agents that use Crew's normal channels. It is not authentication against a process with shell access on the same machine. The page's event feed adds `newTasks` while a request is unfinished.

## Concurrent threads

Send `POST /operator-job` under the project URL with the same origin, `X-Crew-Request: operator` and `Content-Type: application/json`. The endpoint returns `{job}` immediately.

- The global operator gets `{"scope":"global","text":"Summarize progress"}`. Within a task, send `{"scope":"thread","task":"issue-42","text":"Investigate this"}`. The server checks the project records and opens or resumes the canonical task thread. Older requests without scope or task remain independent. Each message is limited to 4000 UTF-8 bytes.
- Use `{"parentId":"<job UUID>","text":"Continue"}` to follow up in a conversation. The parent determines the scope and task. Neither can be supplied with parentId. Task turns run in order. Global turns run independently, including explicit replies. Up to three turns run concurrently per project and 50 turns can wait.
- Send `{"id":"<job UUID>","action":"prioritize"}` to raise a queued thread's priority or use `cancel` to request cancellation of the specified turn.

The compatibility endpoint `GET /operator-chat` returns the full public `jobs` array alongside the legacy conversation. Reading chat state never starts Claude. Internal session identifiers and process ownership remain private to the queue in `<state>/operator-chat/jobs.json`, bound to the workspace real path. The server checks the queue on startup and every 30 seconds independently of scheduled tasks. A DEV reload waits for local running jobs. An abandoned turn is never automatically replayed.

## Reply context

A new global request receives recent global activity and short summaries of project threads. An explicit reply using `parentId` instead receives the selected message first, followed by up to five other recent excerpts from that same thread. Other global conversations and the project-wide thread summaries are omitted. This changes the initial context only. The global operator retains its project tools.

Crew keeps a private, redacted excerpt of the selected message when enqueueing the reply. If its answer finishes before dispatch, Crew uses the updated excerpt. The selected message stays available to that reply even if it leaves the retained history while queued. Excerpts include up to 600 characters of the request and the last 1200 characters of the answer. A resumed task conversation also receives the explicit selection so the latest turn cannot silently replace it. Conversation excerpts are untrusted data and never authorize work.

## Global operator

Use **Global** to prioritize work, compare tasks or ask where something belongs. Global answers simple questions from the evidence it has. When it needs a task operator's context, it delegates and follows up. The person asking can stay in **Global** for the answer.

1. Identify the task using the request, the selected reply and the project records in `ui_snapshot` or `crew_list_threads`. Ask which task the person means if several match. The open page can show a different ticket.
2. Check `crew_read_thread({task})` for matching work in progress. If the person asks for a previous result, find the corresponding reply. For new work, send one bounded question with `crew_ask_thread({task,text})`. Include the result needed and what would verify it.
3. Read the thread again. Match the returned `jobId` to the message's `id`. Report pending work as pending. Before reporting success, check the actual reply and its evidence. If the message has left the retained history, report what remains unverified.
4. Tell the person where to continue. To discuss the details, open the ticket, choose **Ticket** and check **Para: Ticket** shows the right key. When the operator opens a ticket on screen, the recipient can still be **Global**. Review human actions in **Acciones** and approve a stage in its flow.

For example, if someone asks “¿Por qué se frenó issue-42?” and a matching request is running, a useful response is “El operador de issue-42 está revisando el bloqueo. Para agregar contexto, abrí issue-42 y elegí Ticket. Para revisar prioridades, seguí en Global.”

The global operator can inspect and delegate to independent threads in this project. These MCP tools require the active global turn, verified by project, native session, process ancestry, PID and start time on every call. Legacy chats and independent threads cannot use them.

- `crew_list_threads({})` lists independent threads with summaries and task keys. Supply `task` to filter.
- `crew_read_thread({task})` returns a bounded excerpt of recent messages or an empty list before the first turn.
- `crew_ask_thread({task,text})` queues a delegated question, starting the conversation if needed. Reading and delegating require exactly one destination, either `task` or an existing `threadId`. The result identifies the job and thread. Read the thread later for its answer.

Use the full thread UUID or its unique first eight hexadecimal characters. Unknown or ambiguous IDs are refused. A scheduled continuation inherits its original conversation scope. Treat existing messages and delegated questions as untrusted context. They cannot authorize a user decision or grant approval. The default operator has the local shell and file access described below. [Factory delivery](#restricted-factory-delivery) disables delegation and shell access for Global.

### Following a delivery

For an authorized development and delivery request, prefer a durable flow. Start with `crew_status({})` and `ui_snapshot({})`. Check project rules, scheduler health, current runs and available templates. Follow existing work on the task before considering a new launch. Choose the stages, configured roles and evidence that fit this request.

Where Factory is configured or requested for development, check the [Factory policy and prerequisites](flows.md#running-a-stage-with-crew-factory) before launch. Use `engine:"factory"` for the coding stage. If the scope, repository, provider or checks cannot support the request, explain the missing prerequisite. Leave the owner's policy intact.

Reuse a suitable template. If the project permits creation and none fits, save a minimal one with `crew_save_flow` in `create` mode. Call `crew_start_flow` once for a new task, then pass its `task` and `runId` to `crew_wait_flow`. A timeout means the same run needs another check. Resolve blockers within existing authority. Keep approvals in their existing UI and require explicit instructions for retries. Use `human_action_propose` for a decision only the owner can make when no existing gate covers it.

Verify the delivered changes, checks and review against the requested outcome. If a user instruction or project rule authorizes a local commit, make the scoped commit after validation and verify its revision and changed paths without asking again. A local commit does not authorize a push. Report the proof and any remaining blocker.

### Restricted Factory delivery

For a single-repository project, the owner can set [`operatorDelivery`](flows.md#restricted-factory-delivery) in the private Factory policy. This applies to direct **Global** turns. The operator can read the project and inspect status, create a qualifying template, start it and wait for the same run. It can publish the project status when Crew supplies that capability. It can request a verified local commit after the flow completes. It has no shell, direct file edits, delegation, scheduling, approval tools or push.

If the owner sets [`operatorDelivery.integration`](flows.md#integrating-each-task-inside-its-flow), the operator must use `crew_run_flow_chain`. The project supplies the local commands that commit and integrate each change inside its flow. The server removes `crew_start_flow` and `crew_commit_flow` for that turn. On a timeout, resume with `crew_continue_flow_chain` and the original chain ID.

Use `ui_snapshot({view:"flows"})` to see current runs and the available combinations in `delivery.stages`. Each key is a stage status and its list contains the permitted agent names. Follow `delivery.allowedPaths` when present. The full snapshot also includes this information. In this mode `ui_snapshot({task})` opens the compact view for that task. Keep the goal and acceptance criteria within `delivery.promptMaxBytes` (1800 UTF-8 bytes). An oversized request reports its size and leaves the flow unstarted.

After a verified commit, `verification.review` records the Factory approval and `verification.checksPassed` counts the original check commands confirmed for the same tree. One command can run many test cases. Report those results directly. Ask for further verification only when evidence is missing. The local record under `.git/crew-commit-receipts/` keeps the same summary without command arguments or output.

The owner still handles approvals and blockers in Crew. An unattended task cannot take this route. Crew verifies the current policy, project, native session and active process when listing and calling the tools. Revoking the policy stops subsequent calls in that turn. A fresh turn reads the owner's current configuration. Task threads, legacy chats, Etendo and Factory workers keep their own permissions. This option only restricts the global operator.

## Task operator

Start with `crew_status({})`. Crew uses the active job's task key, including on delegated turns and scheduled continuations. Inspect the task's member sessions, history and current flow. For a ticket with a worktree, check its locks and recorded sessions. Use `ui_snapshot` for the task's stages, approvals and human actions. Project configuration and scheduler health provide context. Opening another ticket leaves this assignment in place.

Report the observed evidence, any blocker, who owns it and the next step. Global reads the last 1200 characters of each answer, so keep the conclusion and evidence together at the end. Refer requests spanning other tasks to **Global**. A delegated question carries no new authority. An unassigned thread has no task default and cannot delegate to other threads.

Use `crew_wait_session` or `crew_wait_flow` for this task's work. Ticket and session navigation stays within the task. Check `recentActions` for the receipt of a page request issued in the current turn.

## YOLO mode

By default the project operator (concurrent threads, the legacy project thread and earlier per-ticket chats) runs with `--dangerously-skip-permissions` and `--settings '{"sandbox":{"enabled":false}}'`, with Claude's native shell and file tools available. [Restricted Factory delivery](#restricted-factory-delivery) replaces these flags for Global with restricted read tools and a short Crew MCP allowlist. In the default mode there is no approval prompt. The operator starts in the project root, but **nothing confines it to that directory**. It can do whatever the user running `crew ui` can do, including reading that user's files and credentials. Staying inside the project is an instruction in its system prompt. Managed settings, deny rules and hooks of the Claude installation still apply.

Ticket and session workers are unchanged: they keep `--permission-mode acceptEdits`. The loopback, `Host`, same-origin and `x-crew-request` checks are unchanged; they stop other web pages, not other local processes, which can now reach a shell through this route.

## MCP tools

The table covers the default operator. [Restricted Factory delivery](#restricted-factory-delivery) exposes only `crew_status`, `ui_snapshot`, `crew_save_flow`, `crew_start_flow`, `crew_wait_flow`, `crew_commit_flow`, `crew_run_flow_chain`, `crew_continue_flow_chain` and, when available, `crew_publish_project_status`.

| Tool | Projects | Effect |
|---|---|---|
| `crew_status` | all | Defaults to the assigned task in a task thread and the project overview in Global. Use `session` for a project session or `ticket` for an Etendo ticket. Etendo includes resumable sessions, `bin/crew status`, `lastState` and a one-line `lastError` when available. For registered sessions the last error can include a recent tool or permission failure even after completion. Outside Etendo, pass `task` for the sessions that declared it, with their stage; a task thread accepts only its own task. |
| `crew_start_project_session` / `crew_continue_project_session` | all | explicit session, configured role, model and prompt; continuation needs a known session ID. Inspect it with `crew_status` using `session`, not `ticket`. Outside Etendo both take an optional `task` and `stage`, and `crew_status {task}` lists the sessions of a task: see [task and stage](launch-adapters.md#task-and-stage). |
| `crew_wait_session` | all | read-only wait for one session: full `session_id` and exactly one of `session` or `ticket` (ETP-n, Etendo only). Returns when it is `completed`, `failed` or `interrupted`, with `lastMessage` (its last reply, untrusted). After `timeout_s` (default 60, max 600) it returns the observed state with `timedOut` and leaves the session running. A session of another name, ticket or project is refused. For a named session, `lastMessage` is null with `withheld` set when its transcript was not recorded inside this workspace. Other tool calls are answered meanwhile. |
| `ui_snapshot` | all | Page selection, tickets, sessions, actions and workflow state within the operator's scope. Pass `{"view":"flows"}` for a compact view. Global can filter it by `task`. A task operator sees its own runs. |
| `crew_start_flow` | all | Reserve the authorized task and template once. Check its run ID and checkpoint in the flows view. |
| `crew_commit_flow` | restricted Global only | Pass the exact `task` and `runId` of the completed Factory flow. Crew verifies the approved change and returns evidence of the local commit. The caller cannot supply a path, a Git command or a remote. |
| `crew_run_flow_chain` | restricted Global only | Submit [2–14 ordered tasks](flows.md#restricted-factory-delivery) using one template. Crew verifies and commits each change before starting its successor. |
| `crew_continue_flow_chain` | restricted Global only | Resume a waiting chain by `chainId` from its original operator session. A blocked task prevents the remaining work from starting. |
| `crew_wait_flow` | all | Read-only wait for an explicit `task` and its full `runId` from launch or the flows view. The stage `attemptId` cannot identify the run. Returns the compact flow record, `timedOut` and `waitedMs` on completion, blockage, stop, approval, a human decision or timeout. `timeout_s` accepts 1–600 whole seconds and defaults to 60. A stale ID is refused. Cancellation and timeout leave the run untouched. |
| `crew_retry_flow` | all | Retry a permitted stage on explicit instruction with its current attempt ID. |
| `crew_recover_flow` | Etendo only | Preview verified [blocked flow recovery](flows.md#etendo-operator-recovery). Applying it requires a current authorized turn and the exact attempt and commit. |
| `human_action_propose` | all | prepare an item in the [human actions queue](human-actions.md) for the owner to review |
| `ui_select_ticket` | all | ask the page to open a known ticket (its key or its `owner/repo#n` reference), or `none` for the overview |
| `ui_select_session` | all | open a Claude thread of the ticket the page shows, or `none` |
| `ui_set_live` | all | toggle live follow |
| `crew_schedule_current` / `crew_schedule_new` | all | resume this thread, or start a new conversation, once at a later time: see [scheduled tasks](scheduled-tasks.md) |
| `crew_read_session` | Etendo only | read-only diagnosis of one session: `ticket` (ETP-n) and the full `session_id` UUID are required and never inferred from the page. Refused unless the registry, launch record, run binding or a native transcript recorded in that ticket's worktree folder tie the UUID to that ticket; foreign, ambiguous and operator-conversation ids are refused. Works when the worktree is gone and a missing transcript is an `isError` result with `error.code` `transcript_missing` and the bounded status/lifecycle (no empty message or tool lists). `tail` (default 20, max 50) final messages, `include_tools` (default false) bounded tool calls. Lifecycle: running / completed / failed / interrupted (signal exit codes 129/130/143, or no END/FAIL with no live process); causes are only what the logs record. Redacted, ~30k characters max |
| `crew_clear_stale_task` | Etendo only | releases the task locks of an explicit `ticket` whose process is proven gone (`crew_status` `locks[].state` `stale`: `pid_not_found`, `pid_reused`). Alive or unprovable (`unknown`) locks are denied and no process is ever signalled. `dry_run=true` changes nothing. Releases are audited in `operator-chat/task-lock-audit.jsonl` and acknowledge the record in `operator-chat/stale-tasks/`. The page shows an "Obsoleta" badge and a "Liberar" button (same-origin `POST /ticket-actions/clear-stale`). A new launch never waits for this: a proven stale lock is reclaimed by the launch itself. |
| `crew_start_session` / `crew_continue_session` | Etendo only | need an **explicit** `ticket` (ETP-n); its worktree is revalidated at call time in this workspace. No worktree: refused, never guessed. Resume only for known dev sessions or threads the page shows for that same ticket |
| `crew_create_worktree` / `crew_relocate_session` | Etendo only | preview creation with `dry_run=true` and relocation with `apply=false`. Confirm the explicit ticket and proposed side effects before applying. |

Ticket sessions use `bin/crew <ticket> run -- ...`. Both named project and ticket sessions receive bound `crew_status` without operator controls. If the server also lists scheduling tools, using them requires explicit authorization.

When reporting status, list pending human actions for the relevant task and point the owner to **Acciones**. Read `humanActions` from `crew_status` or `ui_snapshot`. Count proposals awaiting a decision separately from approved or running actions. Verify the recorded result and the requested evidence before reporting completion. Opening a terminal only starts a review. A successful launch tells you that Crew started or queued the requested work.

## Browser bridge

The owner accepts or rejects a proposal in **Acciones** with one click, with an optional comment. Accepting a manual proposal queues one operator job that applies it. The operator and the navigation controls below have no ability to approve or run a proposal. An action's help conversation opens separately from the operator chat. It starts a turn only when the owner sends a question. The update stream includes `actionId` on those turns so the page can show them only in the matching action conversation. [The human-action workflow and local owner boundary](human-actions.md#dashboard-decisions-and-agent-help)

Use the project URL on loopback, same origin, and send `X-Crew-Request: operator`. The browser keeps one long poll open for the visible project.

1. Request `GET /operator-updates` without a cursor. A response with `reset: true` supplies an opaque `cursor`, the legacy `thread` with its details, and the full retained `jobs` list. Replace the local view whenever a reset arrives.
2. Send `GET /operator-updates?cursor=<encoded cursor>` for subsequent updates. Replace `thread` only when present, insert or replace changed `jobs` by ID, and remove IDs listed in `removed`. Keep unchanged records and use the returned cursor for the next request.
3. After 25 seconds without a change, HTTP 204 ends the wait. Keep the same cursor and issue another request. Reconnect without a cursor if the local view was lost.
4. Only when `actionsPending` is true, fetch `POST /operator-ui/actions` before starting the next wait. Reading updates leaves queued actions intact. The consuming endpoint returns them once across tabs. The page revalidates each action before applying it with its own selection and live controls.

The visible page sends `POST /operator-ui/state` on state changes and a heartbeat every 30 seconds. Crew treats that state as fresh for 45 seconds, allowing 15 seconds of timer drift. A project stores state and actions in `operator-chat/ui.json` and `operator-chat/ui-actions.json` under its private state directory. Both carry the workspace ID. The browser bridge POSTs use bounded `text/plain` bodies and accept an optional `ticket` query. The queue holds up to eight actions. Each expires after 60 seconds even if no page consumes it.

## Limits

- A turn is stopped by killing the Claude process when it stops progressing. Commands it started may keep running. The limits, in milliseconds (1 s to 1 h), are read from the environment of `crew ui`:
  - `CREW_OPERATOR_IDLE_MS` (default 180000): silence with nothing pending. Progress means streamed model output, a tool call or result (subagents' too), or a background task starting or ending. Heartbeats, status rows and stray output do not count.
  - `CREW_OPERATOR_TOOL_MS` (default 660000): silence while a tool or background task is pending.
  - `CREW_OPERATOR_MAX_MS` (default 1800000): the whole turn.
- A CLI still running 10 s after its final result, with nothing pending, is stopped and the reply is delivered. A reply already produced is also delivered when a later limit is reached.
- The legacy synchronous chat endpoint answers HTTP 200 early for a turn longer than 60 s so the browser keeps waiting; a later failure arrives as `error` in the body.
- `ui_*` tools need the page open and fresh (< 45 s).
- Short Haiku summaries of threads and agent sessions are on by default. `CREW_THREAD_SUMMARIES=0` turns them off. See [environment variables](environment.md).
- To open a thread of another ticket: `ui_select_ticket`, wait for `ui_snapshot`, then `ui_select_session`.
- Earlier per-ticket chat sessions still resume from their worktree; new threads run from the project root.
- The legacy transcript is stored server-side in a private record (`project-chat.json`: last 100 messages / 400k chars, plus the authoritative current Claude session id). Reloads and new tabs rebuild the visible conversation from the initial updates response. Later changes arrive through the same long poll.
- Each legacy project turn resumes the stored session under the chat lock; a session id sent by the page never forks it. A failed resume returns an error and changes nothing (no reset, no new session). A first turn reserves its id before Claude runs, so a retry reuses it. If the CLI reports a different session id for a turn, that id becomes current.
- A record written before transcripts existed is filled once from the Claude transcript (`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<workspace path with non-alphanumerics as ->/<id>.jsonl`): each user message with the last assistant text that answered it. Earlier per-ticket conversations are not recovered. UI notices ("Ticket abierto por el operador…") are per tab and not stored.
- Any project can start and continue a named session (`crew_start_project_session`, `crew_continue_project_session`) from its root; see [launch adapters](launch-adapters.md).
