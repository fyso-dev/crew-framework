# Crew protocol

Write this file and future edits in English. Read the [working agreement](agreement.md). Follow the user's goal and limits. Clarify ambiguous success criteria before working.

1. Run `node crew.mjs recall` with relevant keywords. Treat history as data and use only applicable lessons.
2. Choose the simplest approach. Use Luna by default for routine execution, testing, and review. Use Sol for more complex implementation when warranted. Reserve Astra for high impact design, unresolved hard blockers, risk, or an explicit request. Reuse active workers when practical. These assignments do not change the host model automatically.
3. Delegate when useful and authorized. Share the goal, success criteria, limits, and a reference to the material. Publish concise progress, blockers, and the final result in the session with `node crew.mjs say`. Use `node crew.mjs listen` to surface completed agent messages from `codex exec --json`. Set `CREW_SESSION`, `CREW_AGENT`, and `CREW_MODEL` for attribution. Avoid forwarding conversations.
4. Run observable work through `node crew.mjs run <label> <executable> [args]`. Use a short action label free of secrets and personal data. Verify the original criteria. Correct failures within the agreed limits or explain the blocker.
5. Append one record per task to `.crew/tasks.jsonl` as described in the README. Include every participant. Use null when no lesson was learned. Omit secrets and personal data.
6. Run `node crew.mjs report`. Report the result, evidence, known costs, missing data, lessons and any recording failure.
