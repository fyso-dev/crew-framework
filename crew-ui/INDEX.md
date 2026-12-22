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

`preview.mjs` serves that page read only over the invented ticket states of `ticket-samples.mjs` (`node crew-ui/preview.mjs`, port `CREW_PREVIEW_PORT` or 55190), to check its look in every state. It prints one link per state.

Tests live next to their modules. The `vendor/` directory contains dashboard assets.
