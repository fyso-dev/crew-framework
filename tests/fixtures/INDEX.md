# Test fixtures

These helpers supply isolated projects, provider responses, launch adapters, package installs, plans and comparison data to the test suites.

`installed-crew.mjs` prepares one pristine offline install per test file for the distribution, agent context and portable context tests. Each case gets an isolated copy of its npm prefix. The release upgrade test still packs, checks and installs the modified candidate separately.

`human-action.mjs` writes inert action states only in marked scratch projects for the action store and CLI tests.

`factory-project.mjs` builds a disposable project whose flow stage runs Factory; `factory-scheduler.mjs` and `factory-start.mjs` run a scheduler, or a competing start, as processes of their own.

`dagu.mjs` simulates the Dagu v1 API with a private connection in each test project. The [native workflow checks](../../docs/dagu.md#verify-from-source) exercise Dagu itself.
