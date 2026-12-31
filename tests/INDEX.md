# Tests

[Shared fixtures](fixtures/INDEX.md) support source and installed package checks. Workflow coverage lives alongside the [Crew runtime](../crew-ui/INDEX.md).

`project.test.mjs` verifies portable initialization, legacy migration, exact compatibility, and safe version updates. `sessions.test.mjs`, `context.test.mjs`, and `debug.test.mjs` cover command logging, retrieval, and private prompt tracing. `contribute.test.mjs` and `distribution.test.mjs` check sanitized proposals and isolated package installation, updates, and history privacy.

`changelog.test.mjs` covers the [release note fragments](../changes/README.md) and validates those in the repository.

`dagu-fixture.test.mjs` checks that a test with several Dagu simulators gives back the original `fetch`.

`task-links.test.mjs` covers the session task link: formats, conflicts, `crew run`, reporting and history fields.

`roles-import.test.mjs` covers role import ownership, conflicts, refusals, locking and recovery from an interrupted import.

`evolution-queue.test.mjs` covers restart, worker deadlines, dependency handoff, proof validation, correction limits and lesson revocation. The shared `fixtures/evolution-queue.mjs` exercises source and installed entry points. `tool-maker.test.mjs` checks demand-driven generation, offline reuse, data isolation and deactivation.

`../crew-ui/insights.test.mjs` checks the usage insights against the synthetic project in `fixtures/insights-fixture.mjs` and its golden `fixtures/insights-expected.json`.

`map.test.mjs` checks the [repository map](../INDEX.md): its paths exist, every tracked top-level folder is listed and it stays within 100 lines.
