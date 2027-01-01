# Tests

[Shared fixtures](fixtures/INDEX.md) support source and installed package checks. Workflow coverage lives alongside the [Crew runtime](../crew-ui/INDEX.md).

## Select tests

Use the selector in a source checkout to plan and run focused checks during development.

```sh
npm run --silent test:changed -- --list
npm run test:changed
npm run test:changed -- --base origin/main --suite framework
npm run test:changed -- --base HEAD --suite factory
```

`--list` prints the changed paths, files and reasons as JSON without starting any tests. The default compares HEAD to its merge base with `origin/main`, then adds staged, unstaged and untracked files that Git does not ignore. Use `--base HEAD` for local edits alone. Omit `--suite` to check both packages.

- Every plan includes the repository map, documentation checks, release fragments, selector checks and Factory audit workflow contract in their respective suites.
- Edited tests run once. Documentation keeps the repository checks, and the executable flow example also runs the stage plan test.
- Dashboard scripts and styles run the assembled page, HTTP and installed package checks. Dashboard runtime changes include the UI suite and its CLI callers. Changes to the installation and action fixtures run the tests that use them.
- Shared Framework tools, role contracts, redaction and other shared fixtures expand to the full Framework suite. Template add-on changes run the scaffold test. Factory support files expand to the full Factory suite. Changes to Factory test helpers also select the Framework tests that import them.
- Bundled Factory code, shared configuration, selector changes and unknown paths run both suites. The same applies to deletions, renames, unsafe file types, an empty diff or an unavailable base.

Mixed changes combine their requirements. This plan uses known boundaries and file references. Add focused checks for new runtime connections that the selector cannot see.

CI runs both complete suites on every pull request and push to main. When the preview expands to a full suite, agents should [pick the affected cases and callers](../docs/good-practices.md#tests) and leave the full run to CI. The summary of each `Tests` run shows the framework suite's totals and duration. To reproduce CI locally, use `npm test` or either of `npm run test:framework` and `npm run test:factory`. See [native workflow checks](../docs/dagu.md#verify-from-source) to enable real Dagu locally.

## Coverage

`changed.test.mjs` exercises Git history, local edits and command failures in temporary repositories. `test-plan.test.mjs` checks the selection boundaries against the full npm test inventories.

`../crew-ui/human-action-cli.test.mjs` covers marker refusals in “agent markers block piped and owner-terminal decisions before identity and role checks”. The same matrix checks both verbs, state-root handoff and read-only role restrictions.

`project.test.mjs` verifies portable initialization, legacy migration, exact compatibility, and safe version updates. `sessions.test.mjs`, `context.test.mjs`, and `debug.test.mjs` cover command logging, retrieval, and private prompt tracing. `contribute.test.mjs` and `distribution.test.mjs` check sanitized proposals and isolated package installation, updates, and history privacy.

`docs.test.mjs` checks that every guide is linked from the [documentation index](../docs/INDEX.md) and every `CREW_*` variable is in [environment variables](../docs/environment.md).

`build-identity.test.mjs` covers the sources of the build's commit and packaging from a clean checkout.

`changelog.test.mjs` covers the [release note fragments](../changes/README.md) and validates those in the repository.

`silent-catch.test.mjs` rejects an empty catch in production modules unless it states why the failure is expected, and a silent default in `server.mjs`, `operator.mjs` and `recovery.mjs`.

`dagu-fixture.test.mjs` checks that a test with several Dagu simulators gives back the original `fetch`.

`task-links.test.mjs` covers the session task link: formats, conflicts, `crew run`, reporting and history fields.

`roles-import.test.mjs` covers role import ownership, conflicts, refusals, locking and recovery from an interrupted import.

`evolution-queue.test.mjs` covers restart, worker deadlines, dependency handoff, proof validation, correction limits and lesson revocation. The shared `fixtures/evolution-queue.mjs` exercises source and installed entry points. `tool-maker.test.mjs` checks demand-driven generation, offline reuse, data isolation and deactivation.

`../crew-ui/insights.test.mjs` checks the usage insights against the synthetic project in `fixtures/insights-fixture.mjs` and its golden `fixtures/insights-expected.json`.

`map.test.mjs` checks the [repository map](../INDEX.md): its paths exist, every tracked top-level folder is listed and it stays within 100 lines.
