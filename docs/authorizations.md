# Owner authorization before a stage

A project can require an owner authorization row before a flow stage starts, so a missing decision stops the flow early instead of at the push. It is off unless configured.

```json
{"flowPolicy":{"strict":true,
  "requiredEvidence":{"dev":["repos"]},
  "authorization":{"before":"review","actions":["push"],"repositoriesFrom":"repos"}}}
```

- `before`: the status of the first gated stage. The gate also applies to every later stage, so closing a row stops them too.
- `actions`: the action names one row must cover.
- `repositoriesFrom` (optional): an evidence field, comma-separated repositories, that a stage before `before` must report. It needs `strict` and the field in `requiredEvidence` of an earlier stage, or the launch is refused. Without it, or when the gated stage is the first one, Crew uses the repository of the linked board item or of the Factory run; if neither is known, only the task is checked.

The setting is pinned when a flow starts.

## What happens without a row

The stage does not start and no agent runs. The flow is blocked with `Owner authorization missing: …` and one [human action](human-actions.md) is filed that adds the row. Accept it: the stage continues by itself once a row covers it, without repeating earlier stages. While the autopilot drives the project, and in the flows it started, it first waits until no other agent is working. The same applies to a row added at a terminal, and to a stage with `retryable: false`. A stopped flow stays stopped.

If an earlier stage reported malformed repositories, no row can fix it and no action is filed: relaunch from the stage that reports them.

## Rows

Rows live in the table of `.crew/board-state.md`. A row covers a request when its State is exactly `approved`, the task is a whole word in Item, every repository is in Item or Approved action, and every action is a whole word in Approved action. A hand-written row is read the same way, whatever else its text says, so the project's own checks before publishing still apply. A row number used twice authorizes nothing.

The tables that the [board monitor](board-operations.md) writes under its `## Board monitor … batch` headings are not authorization rows. They number from 1 on their own, so these commands and the gate ignore them: they are not listed or closed, do not count as duplicates and cover nothing.

```sh
crew authorizations list [--all] [--json]
crew authorizations check --task T [--repo owner/name]... --action push [--json]
crew authorizations add --task T [--repo owner/name]... --action push [--category C] [--note TEXT]
crew authorizations close <row>... --reason TEXT
```

`check` only reads: it exits 0 when covered, 3 when not, 2 on invalid input or an unreadable file. `add` numbers the row after the highest number in the table and the archive. `close` moves rows to `.crew/board-state-archive.md` with the time, the person and the reason.

Only the owner writes. `add` and `close` work at an interactive terminal with a typed confirmation, or as an accepted `command` human action with exactly those arguments (absolute paths to Node and `crew.mjs`). An agent that calls them is refused; it proposes the action instead. While the setting is active, launched sessions also cannot edit either file with their file tools. Neither check stops a process with unrestricted shell access under the owner's account.

## A moved base

Add `--action base-refresh` to the same row to cover merging the current base, running review and QA again on the new head, and pushing it. Stages of a flow with such a row are told that no new decision is needed for that case. Any other change needs a new authorization. If that row stops covering `base-refresh` while a stage is queued, the stage does not launch; while a row still covers the stage, it is queued again by itself with a new prompt. It never allows merging the pull request or force-pushing. Grants of [`approvalActions`](flows.md#human-approval-for-one-action) stay bound to one commit.
