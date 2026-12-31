# Pull request feed: design

Requested by the owner on 2026-12-30. Builds on [validation of existing PRs](../../../factory/docs/changes/existing-prs/spec.md).

## Intent

Other agents deliver work to a GitHub project board. The owner merges it and wants each open PR validated, and corrected if needed, before that. The feed takes the owner's cards one at a time and starts the Crew flow that validates their PR. It never decides whether a PR is good.

## Decided by the owner

- The reference is the board column, not labels. Columns: `Requiere humano` and `Completado`. Only cards assigned to the owner's login.
- Factory is the only engine. Dagu only triggers the feed. One PR at a time.
- The owner merges and approves every correction plan.

## Behavior

`crew pr-feed --state-root <workspace> [--dry-run] [--json]` makes one pass and exits. A schedule calls it; it has no daemon.

`.crew/pr-feed.json`, private and trusted:

```json
{
  "project": {"owner": "etendo-ai", "number": 3},
  "statuses": ["Requiere humano", "Completado"],
  "assignee": "sebastianbarrozo",
  "flow": "validar-pr",
  "repositories": {"etendo-ai/etendo_schema_forge": "schema-forge"}
}
```

`repositories` maps each accepted GitHub repository to its name in `.crew/factory.json`. Unknown keys and malformed values are errors. All fields are required.

One pass:

1. Take a lock. If another pass holds it, exit 0 with `busy`.
2. If a run started by the feed is unfinished, start nothing: `in-progress`, or `needs-person` with its reason when it waits for approval or is blocked.
3. Read every page of the project. Keep open or closed issue cards in the listed statuses assigned to the login, in board order, the first configured status first.
4. Resolve each card to PRs from GitHub's closing references and from PR links inside the `<!-- board-sync:pr -->` section of the issue body. Links elsewhere in the body do not count.
   Crew's `board-source.mjs` already reads both. The feed reuses it and adds closed cards: on the real board a card in `Completado` is closed while its PR can still be open.
5. Keep PRs that are open, not drafts, from the same repository, in `repositories`, and whose branch or title names exactly one ticket key. Report every PR that is dropped, with its reason.
6. Skip a PR whose current head was already handled: validated, pushed by Crew, blocked or rejected by a person. New commits make it eligible again.
7. Read the card and PR again. If status, assignee or head changed, continue with the next one.
8. Record the intent, start the flow with the PR number, record the result and exit.

A ticket that already has an unfinished flow of another origin is skipped. A completed one does not prevent a new validation, and its history is kept: starting archives the completed run, as a discard does. This also covers one ticket with PRs in two repositories, which are validated one after the other.

A start that Crew refuses (for example, the project does not allow that status change) is reported with its reason, and the pass continues with the next PR.

Exit codes: 0 for any normal outcome, including nothing to do; 1 for a failure such as GitHub being unreachable or an invalid configuration. An unreadable board never counts as an empty one.

### State

`.crew/pr-feed/state.json` (mode 0600, atomic writes) keeps, per PR, the last handled head, the outcome, the run and the time. The outcome comes from the Factory record of that run, never from text written by an agent. A crash between the intent and the start is resolved by looking for the run of that ticket and PR before starting another.

### Output

One line per relevant change, in neutral Spanish: PR started, validated, corrected and published, waiting for approval, blocked. A pass that changes nothing since the previous one prints one short line. `--json` gives the same data for the schedule. `--dry-run` reads and prints what it would start, and writes nothing.

### Schedule

`crew pr-feed --print-dag` prints a Dagu definition: every 10 minutes, no overlap, this workspace and executable by absolute path, calling `crew pr-feed --notify`, which shows a macOS notification only when the pass reports a new change that needs the person or a new failure. The owner installs it in their own Dagu. The command does not write outside `.crew`.

## Never

Merge, approve, close or comment on PRs; edit issues or the board; push; approve plans; stop or retry runs.

## Approaches

| Approach | Result |
| --- | --- |
| **A single pass in `crew-ui`, scheduled by Dagu (chosen)** | Starts flows through the existing entry point and shows them on the page. |
| Factory's `inbox` with a `github-project` source | Reads one status, no assignee, and queues new development. Its queue requires tasks that Factory delivers. |
| A script inside `etendo-ai` | Quick, but untested and outside the versioned source. |
| The autopilot (PR #137, not merged) | Takes work from the queue to a ready PR. In an Etendo project it cannot start a Factory stage, and it moves cards and comments on them. |

## Relation to the autopilot

PR #137 adds an autopilot for development work. The feed validates PRs that already exist, so both can live in Crew. They must not run in the same project at once: when `.crew/autopilot/switch.json` says the autopilot is on, or cannot be read, the feed starts nothing and reports `autopilot-on`. A missing file means it is off. If #137 merges first, reuse its GitHub reader where it fits instead of adding a second one. It currently reads whether a card is assigned, not to whom.

## Acceptance

- A table of cards covers status, assignee, draft, fork, closed, unmapped repository, missing ticket key and two PRs in one card.
- Two consecutive or concurrent passes start one flow.
- The same head is not validated twice; a new head is, unless Crew pushed it.
- A crash after the intent neither loses nor duplicates the start.
- A GitHub failure starts nothing, keeps the state and exits 1.
- `--dry-run` writes nothing.
- With the autopilot on, a pass starts nothing.
- Tests simulate GitHub and Factory and never contact a network.

## Builder's choice

Module split, internal names, and the state layout beyond the fields above.
