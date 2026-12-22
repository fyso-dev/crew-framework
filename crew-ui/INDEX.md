# Crew UI and task execution

`server.mjs` serves the project dashboard in `index.html`. `dev.mjs` reloads local source changes. `mcp-crew.mjs` exposes project operations to authorized agents.

The [flow contract](../docs/flows.md) connects `flows.mjs`, `flow-policy.mjs`, board checks and human approvals. `ci-wait.mjs` validates stage wait requests and reads checks from GitHub. `dagu.mjs` builds and inspects the graph. `dagu-local.mjs` resolves the private project connection. `dagu-service.mjs` owns the [local Dagu service](../docs/dagu.md). `scheduler.mjs` claims and dispatches authorized work through the launch adapters.

`ticket-status.mjs` decides the one status shown for a ticket and how a flow closed each stage run; the page inlines it.

The first match wins:

1. Flow blocked or awaiting approval.
2. A task lock whose process cannot be verified (**Estado incierto**).
3. A review queue entry in `waiting` (**Requiere intervención**).
4. Any other flow status.
5. Without a flow: local task status `blocked` or `approval`; then the process state (**En curso**, **Interrumpido**, **La ejecución falló**, **Terminó**); then the local task status label.

Cases 1 to 3, and `blocked` or `approval` in case 5, need attention. Status is never read from message text.

Visible labels: a finished run says **Terminó** (was **Finalizó** or **Ejecución finalizada**), with **Etapa bloqueada** or **Etapa rechazada** only if the flow recorded it for that run. A failed run says **La ejecución falló** (was **Falló** or **Ejecución fallida**). A long opening request is collapsed behind **Ver encargo completo** / **Ver menos**.

## Ticket view

**Status.** The status sits beside the ticket title. **Seguimiento** does not show it there.

**Notice.** Below the title, a notice says why a ticket is stopped or waiting: a blocked flow or one awaiting approval, **Estado incierto**, **Requiere intervención**, a local task that is blocked or awaiting approval, or a flow with a recorded reason or waiting for CI. The first cause heads it (**Bloqueado en …**, **Esperando tu autorización en …**) and the others follow as short lines. A flow that only advances or waits gets one muted line without buttons. **Seguimiento** shows the notice too.

- **Relanzar paso N** or **Revalidar salida** asks for confirmation. Neither is offered when the flow does not allow a retry, or while it is awaiting approval or CI. A blocked notice then adds the recorded explanation, if there is one. At the return limit it asks for a supervisor's authorization.
- A pending approval shows its action, target, commit, summary and risk, an optional comment, **Autorizar** and **Rechazar**.
- **Ver conversación** opens the latest run with a readable conversation. **Ver flujo** opens the run in **Flujos**. Each appears only when there is one.

**Stages.** A ticket with a flow shows its stages in one line, in template order, with the current one highlighted. `✓` is completed, `●` current, `!` blocked, rejected or failed, `○` the rest. `×N` counts attempts. A stage with a readable conversation links to it. **Ver cronología** opens the full timeline, with roles, times and runs outside the flow. A board sync error or recorded board reason shows without opening it. **Seguimiento** shows the timeline directly.

**⋯ menu** (**Más opciones del ticket**). It holds, when they apply: why the stage cannot be changed by hand, **Nota personal**, **Entrega** (the latest handoff and earlier ones), Crew instructions and token usage of the open conversation, Dagu run details, and **Archivar** / **Restaurar**. In **Seguimiento** it only holds **Entrega**. Escape or a press outside closes it.

Outside the menu: the stage selector when it can change something, **Iniciar** or **Iniciar supervisor**, the review queue's **Continuar** / **Detener**, **Verificar merge y cerrar**, pull requests and the review result. If the personal note cannot be saved or read, **Nota sin guardar** or **Nota no disponible** appears outside and opens it.

**Conversations.** **← Conversaciones** returns to the ticket's list, keeping its scroll and focus. Escape does the same with the focus in the conversation, unless the supervisor question has unsent text. With **Seguir mensajes nuevos** on, the conversation follows new messages while you are near its end. Scrolled up, a button reads **↓ Último mensaje**, or counts what arrived (**2 mensajes nuevos ↓**), and takes you to the end.

`preview.mjs` serves that page read only over the invented ticket states of `ticket-samples.mjs` (`node crew-ui/preview.mjs`, port `CREW_PREVIEW_PORT` or 55190), to check its look in every state. It prints one link per state.

Tests live next to their modules. The `vendor/` directory contains dashboard assets.
