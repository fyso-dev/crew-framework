# Tools

`project-profile.mjs` exports a portable declaration, validates and previews destination bindings, and creates inert proposals for owner review. See [project profiles](../docs/project-profile.md).

project.mjs initializes and updates the project layout. contribute.mjs prepares a reviewed summary for a pull request. wait-ci.mjs lets the supervisor schedule a local background wait for a PR check. The CLI resolves these modules relative to the installation.

`changelog.mjs` validates the [release notes](../changes/README.md) in `changes/` and moves them into the changelog at release. It runs from a source checkout.

`build-identity.mjs` names the running build as version plus commit, for the CLI and the dashboard. `package.mjs` packs a clean commit so the installed copy keeps that name.

The runnable Factory source and its tooling live in [factory/](../factory/).

`history-retention.mjs` moves old records out of the task ledger under the [retention rules](../docs/scheduled-tasks.md#retention).

`backups.mjs` keeps the copies of project configuration in `.crew/backups/` and applies their [retention](../docs/scheduled-tasks.md).

`task-links.mjs` owns the link between a project session and its [task and stage](../docs/launch-adapters.md#task-and-stage).

`roles-import.mjs` imports [role definitions](../docs/roles.md) and tracks which files it generated.

`evolution-queue.mjs` owns the local journal and transition rules. `queue-check.mjs` validates task inputs and runs trusted checks. `codex-turn.mjs` reads model events and `deadline.mjs` bounds the lifetime of each timed subprocess.

`tool-maker.mjs` requests a design in an empty directory. `tool-recipe.mjs` validates and applies a fixed set of line operations. `local-tool.mjs` stores tested tools and records measurements in the selected project.
