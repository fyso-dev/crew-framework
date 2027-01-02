# Crew UI and task execution

`index.html` holds the dashboard markup and fixed include markers. `dashboard-source.mjs` fills those markers at startup, and `server.mjs` applies its existing substitutions before serving the page. `dev.mjs` reloads local source changes, including CSS. `mcp-crew.mjs` exposes project operations to authorized agents. `mcp-client.mjs` is its bounded mode for [agents Crew did not launch](../docs/mcp-client.md).

Edit markup in `index.html`, behavior in the relevant file under `scripts/`, and styling in the relevant file under `styles/`. The loader lists the files in their assembly order. The main script pieces share one script scope, with startup in `scripts/start.js` at the end. Keep that order and the separate boot script positions when editing.

A catch that lets work continue reports it with `log-once.mjs` (one stderr line per cause and process) or says inside why the failure is expected.

To smoke-test CSS reload, run `CREW_SCHEDULER=0 CREW_UI_PORT=0 npm run dev -- /path/to/disposable-project` from a disposable copy of the package. Fetch the printed loopback URL with `curl -fsSL`. Add a temporary rule such as `:root { --crew-css-watch-probe: 31415; }` to `crew-ui/styles/base.css`. With the original dev command still running, fetch the newly printed URL and confirm the rule appears. Restore the file and confirm the rule disappears from the response after the next automatic reload, then stop the command.

`request-boundary.mjs` decides which requests reach the dashboard and from which origin, both on loopback and in [hosted mode](../docs/hosted.md).

The [flow contract](../docs/flows.md) connects `flows.mjs`, `flow-policy.mjs`, board checks and human approvals. `model-routing.mjs` resolves the [provider, model and effort](../docs/flows.md#model-and-effort) each stage is pinned with. `base-sync.mjs` measures [base drift](../docs/flows.md#keeping-the-base-in-sync) with local Git. `ci-wait.mjs` validates stage wait requests and reads checks from GitHub. `dagu.mjs` builds and inspects the graph. `dagu-local.mjs` resolves the private project connection. `dagu-service.mjs` owns the [local Dagu service](../docs/dagu.md). `dagu-external.mjs` holds the settings of an [external Dagu](../docs/dagu.md#external-dagu) and keeps them out of child processes. `dagu-requests.mjs` is the private file queue through which processes without those settings ask the server. `scheduler.mjs` claims and dispatches authorized work through the launch adapters, and with a median ticket budget refreshes the [usage insights](../docs/insights.md) hourly through `insights-worker.mjs`. `owner-lock.mjs` holds the owner records that keep its admission lock and the operator-state mutex from being taken from a live process. `retention.mjs` [limits finished jobs and logs](../docs/scheduled-tasks.md#retention); `../tools/live-log.mjs` reads `live.log` across its rotation. `state-io.mjs` reads and writes JSON state and keeps a damaged file aside instead of replacing it. `authorizations.mjs` checks the [owner authorization](../docs/authorizations.md) a flow can require before a stage, and serves `crew authorizations`.

In **Estado**, [Steward audit](../docs/audit.md) shows static findings, declarations and runtime receipts. `audit-stack.mjs` checks test and CI conventions, `audit-graph.mjs` follows review paths and `audit-standard.mjs` assigns verdicts. `audit-operations.mjs` counts project activity separately. `steward-audit.mjs` validates the saved projection before it reaches the dashboard or MCP.

`insights.mjs` computes the [usage insights](../docs/insights.md) behind `crew insights`, with rules in `insights-rules.json`; `improvement.mjs` and `token-background.mjs` use them for the improvement lifecycle.

**Designed flows.** A flow can start from a requirement and talk with a person before any code exists. `flow-templates.mjs` holds the templates Crew ships and how a project extends them. `human-wait.mjs` records the questions and answers of an interactive stage, and `plan-approval.mjs` holds the plan file, its header and its approval. `issue-origin.mjs` reads the `issues` settings and publishes the plan through `issue-jira.mjs` or `issue-github.mjs`. `new-task.mjs` turns a requirement into an issue, a workspace and a design run, with a journal per request. `design-http.mjs` serves the page's routes for all of it and `design-messages.mjs` words their errors in Spanish. See [approving a design](../docs/flows.md#approving-a-design), [new tasks](../docs/launch-adapters.md#new-tasks) and the [dashboard guide](../docs/operator-chat.md#designs-and-new-tasks).

`review-round.mjs` decides whether a returned [review](../docs/flows.md) continues its conversation: which attempt, and whether its cache is still warm. It also says what a new conversation is told about the rejected round.

`stage-plan.mjs` holds the plan of a [plan stage](../docs/flows.md#a-plan-stage): how it is read from the answer, Crew's copy and what later stages receive. `scripts/stage-plan.js` shows it in the task.

`flow-errors.mjs` decides which [errors of a flow](../docs/flows.md#errors-while-crew-checks-a-flow) are retried, and words their timeline cause and log line.

`token-limits.mjs` pauses a flow over its [token limits](../docs/flows.md#token-limits) before the next agent starts.

`stage-result.mjs` holds the [block codes](../docs/flows.md#the-result-tool-and-block-codes), the evidence rules and the result a stage submits through `crew_submit_result`.

`result-schema.mjs` checks the [structured data](../docs/flows.md#structured-results-between-stages) a stage with `resultSchema` hands to later stages.

`autopilot.mjs` takes one board task at a time to a mergeable pull request with fixed rules; `autopilot-merge.mjs` merges it when the owner allowed that, `autopilot-parts.mjs` finds a pull request that does only part of an issue, `autopilot-cases.mjs` keeps what the unblock job diagnosed and the fixes that worked, and `autopilot-enqueue.mjs` is the one-shot `crew autopilot enqueue`. Its page code is `scripts/autopilot.js`, a second script tag that runs after the main one has started. See [Autopilot](../docs/autopilot.md) and `autopilot.test.mjs`.

`local-stage.mjs` is the process of a flow stage that runs [a command without a model](../docs/flows.md#running-a-stage-without-a-model). `factory-stage.mjs` is the process of a flow stage that runs [Crew Factory](../docs/flows.md#running-a-stage-with-crew-factory). `factory-state.mjs` holds its private snapshot and the person's decisions, `factory-park.mjs` holds the rule for which runs count for the agent slot, and `factory-card.mjs` draws the request in **Flujos**; the page inlines it. `base-checks.mjs` runs a project's [checks on the unchanged base](../docs/flows.md#checks-on-the-unchanged-base) before a task starts, for the stage and the feed.

`ticket-status.mjs` decides the one status shown for a ticket and how a flow closed each stage run; the page inlines it.

The first match wins:

1. Flow blocked or awaiting approval.
2. A task lock whose process cannot be verified (**Estado incierto**).
3. A review queue entry in `waiting` (**Requiere intervención**).
4. Any other flow status.
5. Without a flow: local task status `blocked` or `approval`; then the process state (**En curso**, **Interrumpido**, **La ejecución falló**, **Terminó**); then the local task status label.

Cases 1 to 3, and `blocked` or `approval` in case 5, need attention. Status is never read from message text.

Visible labels: a finished run says **Terminó** (was **Finalizó** or **Ejecución finalizada**), with **Etapa bloqueada** or **Etapa rechazada** only if the flow recorded it for that run. A failed run says **La ejecución falló** (was **Falló** or **Ejecución fallida**). A long opening request is collapsed behind **Ver encargo completo** / **Ver menos**.

## Factory configuration

**Configuración de Factory** reads the selected project's current settings with a bounded, allowlisted projection. It distinguishes the local checkout (GitHub owner/name if known, branch and HEAD) from declared repository targets, current policy from a pinned run, Factory-internal model routing from the outer workflow, and valid/default/unavailable settings. It never displays raw commands, prompts, environment values or remote URLs.

For a validated flat template with an agent stage, the view can prepare a model/effort change draft for the project's global operator. The draft shows the template version and the requested difference; it does not send the message or save anything. The existing `crew_save_flow` operation validates and saves the complete template after the operator verifies the version and the person confirms. Extended templates, Factory/local command stages, repository definitions, workflow policy and authorization settings do not gain a browser writer. See [Factory configuration](../docs/factory-configuration.md) for the editable boundary and the paths used today.

## Appearance

**Apariencia** chooses the skin: **Crew** (the default) or **VS Code** (dark). It is in the top bar, and at 1100 px and below in the sidebar with the other view controls. The choice stays in this browser (`localStorage['crew-skin']`) and reaches its other tabs; an unknown value or blocked storage means **Crew**. Changing it keeps drafts, focus, scroll and open panels.

**Zoom**, beside it, scales the whole page: 80, 90, 100, 110, 125 or 150 %. The choice is applied before the first paint, stays in this browser (`localStorage['crew-zoom']`) and reaches its other tabs; anything else or blocked storage means 100 %, where the page is as without it.

It is the CSS `zoom` property on the root, which current browsers also apply to viewport units, but not to media queries or to what the pointer and `getBoundingClientRect` report. Follow these conventions in the dashboard scripts and styles.

- A size relative to the window is written as `calc(N * var(--dvh))`, `var(--vh)` or `var(--vw)`, never as a plain viewport unit.
- A media query asked from a script goes through `screenQuery()` or `zoomedQuery()`, which scale its pixels. The queries of the style sheet are rewritten by `showZoom`.
- A script that sets a style from `getBoundingClientRect`, `clientX`, `innerHeight` or the width of the window divides it by `pageZoom()`.

To add a skin:

1. Add its name and label to `crewSkins` in `scripts/skin-boot.js`. The controls mount from `scripts/skin-mount.js`.
2. In `styles/base.css`, add a `:root[data-skin=NAME]` block after `:root`, with custom properties and `color-scheme` only. Give a value to every color token, the corner tokens (`--fy-r1`, `--fy-r2`, `--fy-r4`, `--fy-r-grip`) and `--fy-pill`, and the two `--fy-backdrop*` tokens again on `:root[data-skin=NAME] ::backdrop`.
3. Set compact control heights inside `@media not all and (any-pointer:coarse)`, so touch keeps its sizes.

The selector and the tests read `crewSkins`, so a new skin is checked for contrast and missing tokens with no other change.

## Ticket view

**Status.** The status sits beside the ticket title. **Seguimiento** does not show it there.

**Notice.** Below the title, a notice says why a ticket is stopped or waiting: a blocked flow or one awaiting approval, **Estado incierto**, **Requiere intervención**, a local task that is blocked or awaiting approval, or a flow with a recorded reason or waiting for CI. The first cause heads it (**Bloqueado en …**, **Esperando tu autorización en …**) and the others follow as short lines. When nothing needs a person, a flow with a recorded reason or waiting for CI gets one muted line without buttons; an advancing flow with no recorded reason gets no notice. **Seguimiento** shows the notice too.

- **Relanzar paso N** or **Revalidar salida** asks for confirmation. Neither is offered when the flow does not allow a retry, or while it is awaiting approval or CI. A blocked notice then adds the recorded explanation, if there is one. At the return limit it asks for a supervisor's authorization.
- **Descartar flujo**, on a blocked flow, ends it after a confirmation: the task's files stay and its name becomes free. It is also on the run in **Flujos**. See [discarding a blocked flow](../docs/flows.md#discarding-a-blocked-flow).
- A stage with `smallFixes` can get one last return, limited to declared lint or static-analysis findings, when its return limit is reached. `small-fix.mjs` reads the declaration and writes the prompt text; `flows.mjs` grants the round. See [flows](../docs/flows.md).
- **Detener**, on an unfinished flow, stops it after one confirmation. A stopped flow offers **Relanzar con indicaciones** and **Descartar flujo**, under the task's notice and on the run in **Flujos**. `flow-stop.mjs` holds the agent stop and the instruction, `scripts/flow-stop.js` the controls. See [stopping and relaunching](../docs/flows.md#stopping-and-relaunching-a-flow).
- A pending approval shows its action, target, commit, summary and risk, an optional comment, **Autorizar** and **Rechazar**.
- **Ver conversación** opens the flow's own latest readable stage run, which wins over a newer run outside the flow; without one, it opens the ticket's latest readable run. **Ver flujo** opens the run in **Flujos**. Each appears only when there is one.

**Stages.** A ticket with a flow shows its stages in one line, in template order, with the current one highlighted. `✓` is completed, `●` current, `!` blocked, rejected or failed, `○` the rest. `×N` counts attempts. A stage with a readable conversation links to it. At 850 px and below the line shows only the current stage and its count. **Ver cronología** opens the full timeline, with roles, times and runs outside the flow. A board sync error or recorded board reason shows without opening it. **Seguimiento** shows the timeline directly.

**⋯ menu** (**Más opciones del ticket**). It holds, when they apply: why the stage cannot be changed by hand, **Nota personal**, **Entrega** (the latest handoff and earlier ones), Crew instructions and token usage of the open conversation, **Cuota Codex** once a reading is recorded, Dagu run details, and **Archivar** / **Restaurar**. When both archive buttons appear, the review queue's reads **Archivar de la cola**. In **Seguimiento** it only holds **Entrega**. Escape or a press outside closes it.

Outside the menu: the stage selector when it can change something, **Iniciar** or **Iniciar supervisor**, the review queue's **Continuar** / **Detener**, **Verificar merge y cerrar**, pull requests and the review result. If the personal note cannot be saved or read, **Nota sin guardar** or **Nota no disponible** appears outside and opens it.

**Revisar entrega** opens a dated read-only check of the linked PRs. Each result shows the head and current base tip, CI and evidence for review and QA, plus the responsible role and next step. **Ver plan de repositorios** opens the local checkout preview. It appears in the ticket menu and next to **Crear worktree** when an Etendo worktree is missing. Both dialogs refresh only on request. `task-inspection.mjs` collects known task keys and linked PRs from local records. [Delivery](../docs/delivery.md) and [launch adapters](../docs/launch-adapters.md) describe the evidence and checkout policy.

The board filter **Propuestas de limpieza** shows advisory actions and potential related issues from the stored board report. **Abrir tarea** opens the project ticket when it is visible in Crew. Board selections are still available when returning to the ordinary filters.

In **Acciones**, the owner decides a proposal from its card with **Aceptar** or **Rechazar**, and can add a comment; **Ver detalles** holds the exact order and preconditions. Accepting a manual proposal queues one operator job that applies it, handled by `human-action-apply.mjs`. A recorded launch links to the resulting session or flow when available. The proposal links to its originating conversation when Crew can verify it. Help opens a conversation scoped to the action and starts a turn when the owner sends a question. `operator-jobs.mjs` keeps the action conversation separate, and `human-action-help.mjs` supplies its abbreviated proposal context. **Copiar comando** reveals the alternative terminal commands, which stay selectable if clipboard access is unavailable.

The task's **Decisiones registradas** section shows the recorded decision, its owner and time, and any observation or rejection reason. Crew also shows the notice in the verified conversation that filed the proposal. [Decision history in tasks and conversations](../docs/human-actions.md#decision-history-in-tasks-and-conversations) covers how Crew verifies the origin and shows older records.

**Conversations.** **← Conversaciones** returns to the list the conversation was opened from, the ticket's or all tasks, keeping its role filter, scroll and focus. Without one behind, it shows the ticket's list. A reload keeps the way back, but not the filter or the scroll. With the focus in the conversation, Escape returns the same way, unless the supervisor question has unsent text. With **Seguir mensajes nuevos** on, the conversation follows new messages while you are near its end. Scrolled up, a button reads **↓ Último mensaje**, or counts what arrived (**2 mensajes nuevos ↓**), and takes you to the end.

## Costs view

**Costos** (`#view=costs`, in every project) shows what the flows cost and where the money goes: totals, one row per stage, per model and per ticket with its attempts, and apart from them what the project's operator cost. It reads `GET /costs` when it opens and on **Actualizar**; it does not poll.

- `costs.mjs` builds the report from `computeInsights`. It carries identifiers and numbers only: no session ids, paths or free text.
- `costs-operator.mjs` reads `.crew/operator-chat/jobs.json` and the transcripts of the operator sessions it names. It reads the record again when a write is in progress, and carries ticket names and numbers only.
- `costs-summary.mjs` holds the sums, as pure functions that receive the current time. The server builds the report with them and the page inlines the file and runs them again for the chosen filters, so tiles, stages, models and list always agree.
- `costs-reader.mjs` and `costs-worker.mjs` compute in a worker thread, one computation per project at a time, and keep the result until the flows, the operator's sessions or their transcripts change. It stops after 60 seconds. The route has the read guards of `/board-report`, never writes, and answers a failure without details.

**Período** (**Hoy**, **Ayer**, **7 días**, **30 días**, **Todo**, **Elegir fechas**) and **Etapa** select attempts, not whole tickets. An attempt belongs to a period by when it ended, else when it started, else when it was queued; periods are calendar days in the browser's time zone, so **Hoy** starts at local midnight and a page left open moves to the new day; **7 días** and **30 días** include today. **Elegir fechas** takes **Desde** and **Hasta**, both days included, either of which may be empty. The dates in effect are written under the controls (for **Todo**, the first and last activity in the data), each ticket shows its first and last activity in the filter, and each attempt when it started. A ticket is listed when it has an attempt in the filter, and its figures are those attempts' only. An attempt keeps its number and its marks when the earlier ones are outside. With a filter the view says the figures are a part, and the average is over the listed tickets instead of the delivered ones.

An opened ticket is summed by stage (attempts, run time, models, tokens, the two figures below, cost), each row expanding to its attempts; **Ver: Por intento** lists all of them in order. **Por modelo** counts an attempt that used several models once, under all their names together. Filters and choices last as long as the page.

A cost that is not known is **sin dato**, never zero. Attempts that share a session show **compartido**, because its cost cannot be split between them. The session is counted once: in its stage when all of them are of one stage, otherwise as **Sesiones compartidas**, so the rows add up to the total. With **Etapa** chosen, a session shared across stages is left out and the view says how much. With a period, a shared session counts whole at its last activity, and the view says how much of that began earlier, or was left to a later day. See [what the cost covers](../docs/insights.md#cost-view).

Two figures say where money may be going without a result. **Intentos sin éxito** is the cost of attempts that ended blocked or failed. Rejections are not among them, since a review or QA that asks for changes did its job: their cost is written apart, as **rechazos**, under that figure and in the stage and ticket rows. **Etapas repetidas tras aprobarse** is the cost of an attempt queued after an attempt of the same ticket and stage had succeeded, decided over the whole history before any filter; repeating can be right, for instance when the code changed. An attempt can be in both, so they are never added. An attempt in a shared session or without a cost is counted apart and adds to neither; the percentage is over the cost of single attempts. An attempt that ended without ever running and left no transcript reads **no se ejecutó**: it costs nothing, is in neither figure and is not missing data.

**Sin entregar** is what the tickets not delivered cost within the filter; delivered is what the ticket is now. **Tickets** (**Todos**, **Entregados**, **Sin entregar**) filters the list only, so the totals stay. **Caro** marks a ticket whose full cost is over twice the median full cost of the delivered tickets, computed on all the data, so no filter moves it; with fewer than five delivered tickets with a cost there is no mark.

**Operador** appears in a project whose operator has run: its cost, sessions, sessions without cost, cost by model and the list of sessions, the 20 most expensive first, with date, ticket (when a job named one), models, turns, tokens and cost. No message text, titles or session ids are shown. **Costo de los flujos** keeps its meaning and **Flujos + operador** adds the two. Operator spend is in no ticket, stage, average, **Sin entregar** or **Caro**; a ticket with operator work in the period writes it apart, as **operador, aparte**.

The sessions are those the operator record lists. A session resumed by several jobs counts once, and one that a flow also used counts in the flow only. The CLI writes the running total of a session each time a run ends, so a period takes the runs that ended in it: the difference between consecutive totals, never a price per token. A session whose totals are not one growing series counts whole at its last activity, and the view says how many under a period. What was said after the last total, such as a reply in progress, leaves the session marked **parcial**. A session without a total or without a transcript is **sin dato**. The operator has no stages: with **Etapa** chosen its block, the combined figure and the ticket lines are hidden and the view says so.

`preview.mjs` serves that page read only over the invented ticket states of `ticket-samples.mjs` (`node crew-ui/preview.mjs`, port `CREW_PREVIEW_PORT` or 55190), to check its look in every state. It prints one link per state.

Tests live next to their modules. The `vendor/` directory contains dashboard assets: the operator chat component and the Mermaid build that `plan-diagrams.mjs` loads for [plan diagrams](../docs/operator-chat.md#plan-diagrams), each with its version, hash and licenses.

## Mi Crew

Factory's `counter` CLI template generated the group and role loops with classification hooks. Its `view` template generated the DOM node map and the binding and painting hooks. During development, optionally reuse `counter` with the relevant bucket keys and `view` with the section's node IDs. Complete the generated hooks and check the modules through their public interfaces. The server inlines the checked-in modules under the existing CSP, so serving the dashboard requires only the checked-in code.
