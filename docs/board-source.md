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
| `ticketField` | Optional text or single-select field containing the issue key |
| `ticketPrefix` | Optional key prefix such as `ETP` or `ETP-` |
| `prField` | Pull-request field name, default `Linked pull requests` |

The source pages through open issues and pull requests in the assignee's scope.
It validates each page and excludes archived, closed, draft issue and
out-of-scope rows. PR evidence comes from the configured project field, the
issue's closing references, and GitHub pull request URLs inside a
`<!-- board-sync:pr -->` block. A pull request on the board supplies its own PR
evidence. Repeated references share one lookup, and lookups run in bounded
batches against GitHub.com. Jira-style keys use a unique match in the first
applicable source: the ticket field, title or substantive issue body.

Each normalized row contains the project-item ID, resource type, state, number,
repository, canonical URL, title, status, assignees, GitHub modification date,
latest substantive discussion date, ticket key and linked PRs. Each PR includes
its GitHub state, head SHA, target branch and SHA, review decision, mergeability,
current head's status check rollup, draft flag and merge evidence. A null check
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
