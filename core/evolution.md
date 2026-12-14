# Core evolution

Keep project-specific lessons local by default. A practice becomes a candidate only when evidence suggests it may transfer beyond its project and it has been tried in a second context. Remove names, paths, private data, and client-specific details from any candidate summary. Include the evidence, comparable test results, known cost, and limitations.

Use `crew contribute <lesson-id> <sanitized-summary-file>` to generate a local pull request proposal for human review. The command does not publish, push, or merge. A human reviews the proposal and decides whether to open or publish a pull request. Shared protocol changes require independent review.

Before a core change is accepted, review the exact diff, run the relevant tests, and validate the pull request head, target branch, and required checks. Do not claim publication from a local commit or a proposal. A project adopts a reviewed version intentionally with `crew update` after compatibility is checked.
