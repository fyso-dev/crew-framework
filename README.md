# Crew Framework

Crew is a portable Node.js framework for agent teams. It installs a small CLI and reusable core while each project keeps its identity, instructions, history, and session evidence locally in `.crew/`.

Node.js 22 or later is required. From a source checkout, create and install a package with:

```sh
npm pack
npm install --global ./fyso-dev-crew-framework-0.3.0.tgz
```

The package includes the CLI, versioned core, skills, tools, templates, and changelog. It excludes `.crew/` project data and runtime logs.

## Start a project

Run `crew init` once at the project root. It creates `.crew/config.json`, `.crew/purpose.md`, project-local `agents/`, `skills/`, `knowledge/`, and `history/tasks.jsonl`. Existing project files are preserved. It migrates the previous `.crew/project.json` configuration and `.crew/tasks.jsonl` history; a root `tasks.jsonl` moves only when the checkout has the recognized Crew 0.1.0 project marker.

Use `crew status` to see the project name, pinned framework version, installed version, exact-pin compatibility, and installed core instructions path. `crew update` advances to a compatible installed version without changing the project's purpose, history, or other config fields. It rejects downgrades and major-version changes.

## Share project state across worktrees

Crew uses the invocation directory as its state root by default. To share one project's roles, knowledge, history, and logs, pass `--state-root <directory>` after the Crew command. Use an existing directory that contains, or will contain, the project's `.crew/` directory. Relative paths are resolved from the invocation directory.

```sh
crew init --state-root ../team-state "Verify project releases"
crew status --state-root ../team-state
crew run --state-root ../team-state --cwd ../app-worktree tests npm test
crew report --state-root ../team-state
```

Put Crew options before the run label. Everything after the label is passed to the executable as written. The run's code directory defaults to the invocation directory and can be set separately with `--cwd`. Child processes receive the resolved `CREW_STATE_ROOT` for their own use. To select state in another Crew command, pass `--state-root` explicitly.

`status` returns the resolved `stateRoot`. Use that directory for `.crew/agents/<agent>.md`, `.crew/knowledge/`, and the task history. `evolve` reads the selected project's goal and matching role and runs in the invocation directory with its existing permissions. A selected state directory outside the model's writable workspace may be read-only to the model. `contribute` writes a local proposal to the selected state directory and reads the prepared summary relative to the invocation directory. Keep summaries outside Crew state.

## Coordinate and observe

Set `CREW_SESSION`, `CREW_AGENT`, and `CREW_MODEL` for every participant. Publish concise progress through `crew say`, and read completed public agent messages with `codex exec --json | crew listen`.

`crew run <label> <command> [args]` records a start and exit result. It records no command arguments, output, or prompts. Commands run with the caller's permissions; this logger is not a sandbox. The local report and retrieval commands need no model call:

```sh
crew recall session privacy
crew report
```

The project history lives in `.crew/history/tasks.jsonl`. Each record contains a task outcome, verifiable evidence, participants and known costs, and an optional lesson. History, debug traces, proposals, live logs, and session logs stay local and are ignored by Git.

## Version boundaries

`VERSION` identifies the installed core. Project settings live in `.crew/config.json`, separate from the reusable framework files. Updates require the same major version and cannot move the project pin backward. Review the [changelog](CHANGELOG.md), [working agreement](core/constitution.md), and [release validation skill](skills/validate-release.md) before adopting a new release.

In the source checkout, run `node crew.mjs` in place of the installed `crew` command. The local `./watch` utility can follow public messages or inspect a private debug trace by session ID; traces are not included in packages.
