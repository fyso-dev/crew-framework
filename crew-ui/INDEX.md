# Crew UI and task execution

`server.mjs` serves the project dashboard in `index.html`. `dev.mjs` reloads local source changes. `mcp-crew.mjs` exposes project operations to authorized agents.

The [flow contract](../docs/flows.md) connects `flows.mjs`, `flow-policy.mjs`, board checks and human approvals. `ci-wait.mjs` validates stage wait requests and reads checks from GitHub. `dagu.mjs` builds and inspects the graph. `dagu-local.mjs` resolves the private project connection. `dagu-service.mjs` owns the [local Dagu service](../docs/dagu.md). `scheduler.mjs` claims and dispatches authorized work through the launch adapters.

`ticket-status.mjs` decides the one status shown for a ticket and how a flow closed each stage run; the page inlines it.

`preview.mjs` serves that page read only over the invented ticket states of `ticket-samples.mjs` (`node crew-ui/preview.mjs`, port `CREW_PREVIEW_PORT` or 55190), to check its look in every state.

Tests live next to their modules. The `vendor/` directory contains dashboard assets.
