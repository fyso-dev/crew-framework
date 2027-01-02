# Task history and learning

Evolution also records a `checkpoint` for a verified turn with a pending goal. A checkpoint can support a local draft for review and never counts as an accepted goal. Its lesson is available only within the same goal and session. Blocked evolution notes stay private. General recall requires an accepted evolution outcome.

Use `crew recall` with relevant terms before work. Apply only lessons that fit the current goal. A prior lesson's reuse does not prove that it worked.

Record each closed task in `.crew/history/tasks.jsonl` with a unique `id`, `task`, `status` (`resolved` or `blocked`), verifiable `evidence`, an `agents` map, a `lesson`, and `reuses`. For each agent, record known cost in USD or `null` when unavailable. Do not double-count costs already included in a total. Cost entry is manual unless the project has verified provider data.

A record written by hand in a session with `CREW_TASK` copies it to the optional `taskRef` field, and `CREW_STAGE` to `stage`. `task` stays the description. `crew report --task <owner/repo#n or name>` counts only the records of that task.

A lesson is `null` or a short rule with `scope` (`local` or `candidate`) and `text`. Local lessons depend on the project or its tools. Candidate lessons may transfer to another context. List only earlier lesson IDs actually used in `reuses`.

Recall and reporting read legacy plain-text lessons as local lessons without updating the stored records. Contributions still require an explicitly scoped candidate lesson.

The scheduler moves old records of a large ledger to `.crew/history/tasks.jsonl.1`; see the retention rules in `docs/scheduled-tasks.md`. Never rewrite previous records to change outcomes or improve metrics. Run `crew report` to review recorded outcomes, evidence, costs, and missing data. State when a cost or result is unknown.
