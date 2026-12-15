# Core evolution

In an evolution turn, choose one complete, verifiable outcome within the agreed goal. Finish its dependent steps and record the check and observed result. Continue from the project's recorded checkpoint, preserve unrelated work, and leave the change for independent review. Use prior evidence to change approach after a repeated blocker. Escalate when progress requires new authority, a risk decision, or an external action.

With `crew evolve --supervise <turns>`, the operator authorizes bounded follow-through for one goal and session. A verified outcome needs new check evidence. Report a blocker when further progress needs the operator or independent review. Set `retryable: true` on a blocked outcome only when the evidence supports a materially different next action within the existing authority.

Use delays, retries, human interventions, and verified results to identify friction. When a reusable change is warranted, apply the smallest one at the appropriate scope, measure its effect on the next comparable task, and keep, revise, or retire it. Preserve review, testing, and approval gates.

Keep project-specific lessons local by default. A practice becomes a candidate only when evidence suggests it may transfer beyond its project and it has been tried in a second context. Remove names, paths, private data, and client-specific details from any candidate summary. Include the evidence, comparable test results, known cost, and limitations.

The structured outcome may include `lesson` with `scope` and a short `text` rule, and `reuses` with the IDs of earlier lessons actually applied. Choose `local` for project knowledge and `candidate` for a transferable practice supported by verified work. Omit these fields when the evidence supports no learning or reuse. Crew records both fields in private task history.

When a second independent context is available for a resolved local lesson, a separate supervisor can review it as part of the agreed goal. Use `crew recall --review <lesson-id>` to retrieve the exact rule and its original evidence from the selected project's history. Use only authorized evidence from the second context. If it belongs to another project, work with the supplied sanitized evidence for that context and leave its private state in place.

Record the decision and the comparable check in a new outcome. Keep the lesson local when the evidence supports it only in its original context. Record a new candidate lesson only when a verified check in the second context supports transfer. If the results are missing or incomparable, record the review as inconclusive and identify the missing check. Preserve the original history row. List the earlier lesson in `reuses` only when it was actually applied. Leave any candidate for independent review before sharing.

Use `crew contribute <lesson-id> <sanitized-summary-file>` to generate a local pull request proposal for human review. The command does not publish, push, or merge. A human reviews the proposal and decides whether to open or publish a pull request. Shared protocol changes require independent review.

Before a core change is accepted, review the exact diff, run the relevant tests, and validate the pull request head, target branch, and required checks. Do not claim publication from a local commit or a proposal. A project adopts a reviewed version intentionally with `crew update` after compatibility is checked.
