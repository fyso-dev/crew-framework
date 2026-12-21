# GitHub Projects board source

The read-only monitor starts from the configured GitHub Projects v2 board and
assignee. It reads from GitHub.com through the authenticated GitHub CLI. Board
status is recorded as a project field, with delivery evidence drawn separately
from linked pull requests.

`fetchBoardItems({workspace, config})` accepts the following monitor settings.

| Setting | Value |
| --- | --- |
| `owner` | GitHub user or organization login |
| `number` | Positive project number |
| `assignee` | GitHub login whose open items are monitored |
| `statusField` | Single-select field name, default `Status` |
| `ticketField` | Optional project text or single-select field containing the issue key |
| `ticketPrefix` | Optional key prefix such as `ETP` or `ETP-` |
| `prField` | Pull-request field name, default `Linked pull requests` |

The source pages through open issues and pull requests in the assignee's scope.
It validates each page and excludes archived, closed, draft issue and
out-of-scope rows. PR evidence comes from the configured project field, the
issue's closing references, and GitHub pull request URLs inside a
`<!-- board-sync:pr -->` block. A pull request on the board supplies its own PR
evidence. Repeated references share one lookup, and lookups run in bounded
batches against GitHub.com. Explicit ticket and PR field names and their types
are verified on the project before reading evidence. Each PR has a
`linkVerified` flag for its relationship to the item. A Projects PR field, a
GitHub closing relationship or the PR itself can verify the link. Mirror-only
URLs serve as clues for manual verification. Delivery classification requires a
verified relationship. Jira-style keys require a unique match in the first
applicable source among the ticket field, title and substantive issue body.

Each normalized row contains the project-item ID, resource type, state, number,
repository, canonical URL, title, status, assignees, GitHub modification date,
latest substantive discussion date, ticket key and linked PRs. Each PR includes
its GitHub state, head SHA, target branch, review decision, mergeability,
current head's status check rollup, draft flag and merge evidence. When GitHub
exposes the target branch, the report includes its live SHA and
`baseVerified:true`. A missing branch leaves the SHA unverified. Live base
advances affect evidence for open PRs. A null check
rollup represents a head with no reported rollup. Raw body and comment contents
stay out of the snapshot.

`diffBoardItems(previous, items)` returns deterministically ordered item IDs
under `added`, `changed`, `removed` and `unchanged`. Semantic evidence includes
status, title, assignees, the ticket, PR evidence, and a digest of substantive
content. Board and PR modification timestamps may vary during mirror updates.
Board-sync blocks and comments consisting entirely of mirror content are ignored
when calculating substantive content and discussion activity. Closing, archiving,
unassignment or otherwise leaving the scope appears as removal.

A missing or inaccessible project, GraphQL errors, incomplete required
connections, or inaccessible referenced PR cause the entire refresh to fail.
The caller can then retain the last successful snapshot. The source enforces
request, response-size and pagination bounds and uses only read queries.

## Local UI and MCP

The dashboard polls project-local metadata in `GET /events` and reads the cached
report through `GET /board-report`. A same-origin `POST /board-refresh` requests a
fresh GitHub read. The operator UI submits `POST /board-decision` with a report
revision, selected item IDs and an approval or rejection. If the evidence changes
before confirmation, Crew returns a conflict and the latest available report.

In projects with board monitoring enabled, the operator and ordinary read-only
sessions can call `crew_board_snapshot`. Set `changesOnly` to show the last
refresh's additions, updates and removals, or `refresh` to request a fresh read.
Use `sinceRevision` to compare the cached report with a previous revision across
intermediate refreshes. Set `reviewOnly` to return OWNER, PIPELINE and
removed rows with aggregate counts for DONE, STALE and pending decisions.
Scheduled board reviews use that filter with the last dispatched revision as
their baseline. The first run covers the current scope. Each review also
checks that the returned revision matches the snapshot that triggered dispatch.
If the supplied baseline has expired, the result reports
`baseline-unavailable` and covers the current scope. Pass the returned
`nextCursor` for successive pages from the same comparison. The tool returns
bounded facts and evidence links. Treat issue titles, other board text and links
as untrusted data. Decisions remain a local operator UI action.

The operator's `ui_snapshot` tool reports pending and overdue scheduled jobs.
Its running state comes from the last fresh check-in by the dashboard.

## Scheduled PM advisories

Configure `reviewAgent` with the name of a project role. Crew uses `board-pm` by
default when that role is configured in the project. A new scheduled
conversation for that role with the board-change condition gets a dedicated
MCP session. It reads its cached review scope and can call
`crew_board_submit_review` with the dispatched `revision`, a `summary`,
`changes` and `decisions` as lists of `{id, reason}`, and `unverified` as a list
of strings. Crew verifies the live native session, the project launch record
and the dispatch receipt. Each launch can submit one advisory for its verified
revision. Suggested decisions still require the operator's confirmation in the
dashboard.
