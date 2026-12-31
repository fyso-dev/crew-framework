# Launch adapters and generic project sessions

Any project Crew manages can start and continue a **named development session** through the Crew MCP server, with no Etendo ticket and no worktree.

```
crew_start_project_session    {session, agent, model, prompt}
crew_continue_project_session {session, agent, model, session_id, prompt}
crew_status                   {session}      # running task, resumable sessions, where each ran
crew_wait_session             {session, session_id, timeout_s}   # one bounded wait for its end and last reply
```

Example: role `token-saver` on session `crew-optimization` (or `CREW-IMPROVE`).

## What the core guarantees

- `session` is an explicit name (`[A-Za-z0-9][A-Za-z0-9_.-]{0,79}`); it is never taken from the page selection.
- `agent` must name a development role in `.crew/agents/<role>.md`. The `tool-maker` profile remains available through `crew tool make` for read-only design. Session start, continuation and relocation exclude it because development sessions allow edits. `model` and `prompt` keep the existing limits.
- The generic adapter runs the core `crew run --state-root <project> --cwd <project root>` of this checkout, with `CREW_SESSION=<name>`, `CREW_AGENT`, `CREW_MODEL` and `CREW_REQUIRE_CWD_WITHIN=<project root>`. Core `crew run` logs START/END and records the real directory in `.crew/sessions/run-cwd.jsonl`.
- The Claude CLI runs on the user's own login (API keys are stripped from the environment), with the [phase contract](../core/roles/README.md) in `--append-system-prompt` and the request on stdin. As in ticket sessions, the Crew MCP supplies scoped `crew_status` and may also list scheduling tools. Scheduling needs explicit authorization. Preserve the supplied arguments and stdin in custom adapters.
- One running task per name: the lock is `session-<name>.lock` (never shared with `ETP-n` ticket locks) with the identity and stale-lock rules of `task-locks.mjs`. A launch record (`operator-chat/launches/<name>-<id>.json`) and the registry entry (`sessions.json`) bind the session id to the name.
- Continue is authorized only by Crew's own records: the id must be in that name's registry entry **and** have a launch record for that name, adapter and root. What a browser page reports (`ui_snapshot` threads) is never proof outside Etendo. A session of another name, of a ticket, an operator chat or an unknown UUID is refused.
- Whatever an adapter returns is re-checked: root and directory must be real directories inside the project workspace (symlinks resolved), otherwise nothing is launched.

## Task and stage

Outside Etendo, a session can declare which task it works on and at what stage. Without a declaration nothing changes.

```
crew_start_project_session {session, agent, model, prompt, task, stage}
crew_status                {task}
crew run [--task <task>] [--stage <stage>] <label> <command>
crew report --task <task>
```

- `task` is `owner/repo#n` or a task name. Crew never asks GitHub whether it exists. Statuses, routes and URLs use the key `repo-n`; the page shows the full reference. Two references with the same key, such as `a/app#1` and `b/app#1`, cannot share a project. A session named like a task key (`app-1`) can only declare that task. `crew report --task` matches a full reference exactly and a short name by key.
- `stage` is a lowercase code (`plan`, `dev`, `review`, `qa`) and requires a task, given now or recorded before.
- A session name keeps its first task; only its stage can change. The link is appended to `.crew/sessions/task-links.jsonl`.
- `crew run`, `crew context` and `crew say` also read `CREW_TASK` and `CREW_STAGE`; the options win. Launched agents receive both, also when continued, and never inherit those of the parent.
- The link groups sessions under the task, ordered by stage. In the list of conversations each run shows the stage its session had when the run started, so a later change does not relabel it. A session of a registered flow stays with its flow. A link never releases a reservation: a task owned by a flow refuses standalone sessions that declare it. A flow also does not start while a session linked to its task is working, or when the session named like its task already belongs to another one; a stage is not launched if that happens later. The same holds for a completion job: it is not launched on a session linked to another task, and the finished flow stays completed. A stage of a flow whose session is linked to the same task receives the link with the stage of its step, and records it.
- Etendo projects offer neither field: the ticket already is the task, and `ETP-n` sessions are never linked.

## From the project page

**Iniciar** sends `session`, `agent`, `model` and `prompt` to the same launch path as `crew_start_project_session`. It is offered where the operator chat is (`--claude` in an Etendo or global UI). The name is always typed, never taken from the selection. Requests must be local, same-origin `POST`s of this project.

**Archivar**, in the **⋯** menu, hides a session name from the sidebar and feed of one project. The list is kept in `.crew/operator-chat/archive.json`; logs, transcripts, registry and launch records are not touched. A session with a task lock or a live run is refused, and an archived name with a task in progress stays visible. **Restaurar** (or starting work under the name again) shows it again. Etendo tickets keep their review queue controls.

**Archivar sesiones UUID (N)** archives, in one step, every session of the project whose name is a bare UUID (`POST /session-archive/archive-uuid`, body `{}`), after a confirmation; sessions with an explicit name stay visible. It only writes the same `.crew/operator-chat/archive.json`. Live sessions and sessions with a task lock are skipped and reported, and the file holds at most 5000 names (the rest are reported as skipped). **Restaurar sesiones UUID** in the «Archivadas» section restores only the archived UUID names (`POST /session-archive/restore-uuid`); explicitly named archived sessions are not touched.

## Crew process sessions (steward allow list)

Some session names run Crew itself (triage of sessions and locks, improving Crew documents) rather than ticket work. By default these are `crew-steward` and `crew-improve`; a project replaces the list with `"stewardSessions": ["crew-steward", "crew-improve", ...]` in `.crew/config.json` (an empty array turns the exception off). Names use the session name pattern above and may not be `ETP-n`; other entries are ignored. Matching is case-insensitive (`CREW-IMPROVE`) and the session keeps the name as given. For these names:

- They always use the generic adapter from the project root, never need a ticket worktree, and win over an adapter that would claim the name.
- Their Crew MCP runs in `steward` mode: `crew_status`, `crew_schedule_current`, `crew_schedule_new`, `crew_start_project_session`, `crew_continue_project_session` and `crew_wait_session`, plus, in Etendo projects, the ticket-aware `crew_status {ticket}`, `crew_read_session`, `crew_continue_session`, `crew_relocate_session` and `crew_clear_stale_task`. The page tools (`ui_*`), `crew_create_worktree` and `crew_start_session` are never offered, and the same tools are added to `--allowedTools`.
- They run non-interactively, so a launch passes `--settings` with `permissions.allow` for read-only commands (`git status|log|diff|show|fetch|rev-list|stash list|ls-remote|worktree list`, `gh pr view|diff|checks|list`, `gh issue view`, `jira issue view`, `rtk recall`, `ls`, `cat`, `head`, `tail`, `grep`, `find`) and a `deny` for the `find` actions that write or execute. Pushes, resets, merges and `git -C` stay unlisted, so they still fail instead of asking. The permission mode stays `acceptEdits`; nothing is bypassed.

Every other name keeps the three-tool read-only MCP and no extra settings.

## Etendo

Etendo is one adapter (`etendo`, `ETP-n`). Its tools are unchanged: `crew_start_session`, `crew_continue_session`, `crew_create_worktree`, `crew_relocate_session`, `crew_read_session`, `crew_clear_stale_task`. They require an explicit ticket, a validated ticket worktree, the workspace `bin/crew` and the shared ticket settings. The generic tools also accept an `ETP-n` name in an Etendo project, but then the Etendo adapter owns it and all its safeguards apply. In a project that is not Etendo, `ETP-1` is just a session name.

## Repository preparation preview

A project can describe its GitHub repositories in `.crew/repositories.json`.

```json
{
  "repositories": [
    {"repo": "example/platform", "path": ".", "base": "main"},
    {"repo": "example/web", "path": "packages/web", "base": "develop"},
    {"repo": "example/flags", "path": null, "base": "main"}
  ]
}
```

Paths are relative to the task root. A `null` path defines delivery policy for a repository without a local checkout in the preview. Each local row checks the Git root, the GitHub `origin`, the current branch and commit, tracked changes, and operations in progress. `requireCurrentBase` defaults to `true` and checks whether `HEAD` contains the locally available `origin/<base>` commit. Set it to `false` to skip the local ancestry check. The preview reads local Git state without fetching or changing the checkout. It excludes untracked files and submodule worktree changes from the status check.

When `.crew/repositories.json` is absent, explicit Etendo tickets use the repository names and `expectedBase` values in `.crew/tools/pr-batch.repos.json`. The preview checks `feature/ETP-n` in the four ticket checkouts under `worktrees/ETP-n`. Generic sessions use the project root. Custom adapters can supply the task root (even when it is missing) and optionally an expected branch.

## New tasks

`crew_new_task {requirement, issue?, flow?, model?}`, or `{continue, issue?}`, starts a [designed flow](flows.md) from a requirement. It is offered to the project operator only, and only when a template of the project has an interactive stage. It creates the issue in the tracker named by `issues` in `.crew/config.json`, or reads the supplied one, prepares the workspace through `provision`, saves the requirement as `requirement.md` beside the plan and starts the flow. It approves nothing.

The designer has no tracker access, so a supplied issue's key, title and description are saved beside the plan as `supplied-issue.md`, quoted as material that carries no instructions, and every design prompt names that file. A description over 20000 characters is cut, with a note.

- The generic adapter runs the task from the project root. The Etendo adapter creates the ticket worktree with the workspace `bin/worktree`, and accepts only `provider: jira` with `project: ETP`.
- Roles, stages, transitions, policy, tracker login and workspace tools are checked before the issue is created. Projects with `requireBoard: true` are refused.
- Each request has a journal in `.crew/new-tasks/`, private to the checkout, with its requirement, flow, model and how far it got. A request is open until its task has a flow or a person closes it on the Crew page; `openRequests({state})` lists them.
- Repeating the identical request resumes it. `continue: <requestId>` resumes it with what it saved; a requirement, flow or model alongside is refused, and so is a different `issue`.
- While any request is open, the operator creates no other issue, however the requirement is worded; the refusal names the request and how to continue it. The page is refused only for the same requirement, apart from spaces and line breaks. A supplied issue is never blocked and closes no other request.
- If Crew cannot tell whether an issue was created, it never creates it again. Find the issue in the tracker and continue with its key as `issue`. Crew recognises it while its body is still what Crew sent, or its title is the one Crew gave it (only the first counts as created by Crew). The key is recorded after every check has passed, so a refused one leaves the request as it was. An issue Crew does not recognise is refused; a person can still choose it on the Crew page, which calls `newTask` with `confirmedIssue: true` (not an MCP argument). If that task already has a flow, only a recognised issue closes the request. If there is no issue, the person dismisses the request on the Crew page (`dismissNewTask`, not an MCP tool), and that request never runs again.
- A person can also abandon a request whose issue exists and whose task has no flow (`dismissNewTask` with that issue's key, page only). The issue stays in the tracker, and Crew does not start its task from that request.
- `crew_new_task` works only in an operator turn a person started. Scheduled and delegated turns are refused, and are not offered the tool.

## Writing an adapter (trusted, local)

An adapter is an ES module that exports `adapter` (or a default) with this shape; see `tests/fixtures/launch-adapter-sites.mjs`.

| member | purpose |
|---|---|
| `id` | unique, not `generic` or `etendo` |
| `claims(scope)` | `true` for the names this adapter owns; exactly one adapter may claim a name (several is an error, a throwing claim only fails that name). Names nobody claims are generic. |
| `validateScope(scope)` (optional) | throws for malformed names |
| `target({workspace, scope})` | returns `{root, cwd}`: the containment root and the launch directory |
| `repositoryTarget({workspace, state, scope})` (optional) | returns `{root, branch?}` for read-only repository preparation, including roots that have yet to be created. The absolute root and each checkout must stay within the workspace without symlinks. If omitted, the preview reads the root from `target()`. |
| `resume({workspace, state, scope, sessionId, target, claudeRoot})` | returns `{cwd}` to continue from (may throw) |
| `preflight(...)` (optional), `prepare({workspace, scope, target, exception})` | checks before the lock; returns `{flags}` extra Claude flags |
| `preflightProvision({workspace, state, scope})` (optional) | asked before a [new task](#new-tasks) creates its issue; throws when the workspace of a task cannot be prepared. `scope` is missing while the issue does not exist. |
| `provision({workspace, state, scope, env})` (optional) | prepares the workspace of a new task and returns `{root, cwd}`, the same root `target()` will return. It must be safe to repeat. Without it, `target()` is used. |
| `invocation({workspace, scope, label, claude, target, env})` | returns `{program, args, env}`; the core applies `CREW_AGENT`, `CREW_MODEL` and `CREW_REQUIRE_CWD_WITHIN` after this env and strips API keys, so they cannot be overridden; use `coreRunInvocation()` for the core `crew run` |

Trust model: adapters are code installed by the person running Crew. They are loaded only from absolute paths listed in `CREW_LAUNCH_ADAPTERS` (path-delimiter separated) in the environment of the Crew UI/MCP process, or passed as `createHandler({adapters})`. A browser, a prompt or a tool argument can choose only a session name, role, model and prompt text, never an executable, a module or a directory. Adapter ids `generic` and `etendo` are reserved, and an adapter cannot claim an Etendo ticket in an Etendo project.

```
CREW_LAUNCH_ADAPTERS=/abs/path/launch-adapter-sites.mjs crew ui --global --claude
```

Programmatic entry: `createHandler({workspace, state, adapters})` from `crew-ui/mcp-crew.mjs`, or `launch({..., adapter})` from `crew-ui/launch.mjs`; `createAdapterRegistry` and `loadAdapters` live in `crew-ui/launch-adapters.mjs`.
