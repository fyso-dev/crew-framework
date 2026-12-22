# Crew UI and task execution

`server.mjs` serves the project dashboard in `index.html`. `dev.mjs` reloads local source changes. `mcp-crew.mjs` exposes project operations to authorized agents.

The [flow contract](../docs/flows.md) connects `flows.mjs`, `flow-policy.mjs`, board checks and human approvals. `ci-wait.mjs` validates stage wait requests and reads checks from GitHub. `dagu.mjs` builds and inspects the graph. `dagu-local.mjs` resolves the private project connection. `dagu-service.mjs` owns the [local Dagu service](../docs/dagu.md). `scheduler.mjs` claims and dispatches authorized work through the launch adapters.

Tests live next to their modules. The `vendor/` directory contains dashboard assets.
