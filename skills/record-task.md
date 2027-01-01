# Record a completed or blocked task

Check the project history for an existing record of this outcome. Verify the result against the acceptance criteria and primary evidence. Distinguish temporary waits from terminal blockers.

Follow the project history schema. Include the stable task identifier, outcome, evidence references, contributing roles, known costs and any reusable lesson. Use null for unknown costs. Exclude secrets and raw transcripts. When `CREW_TASK` is set, copy it to `taskRef` and `CREW_STAGE` to `stage`, so `crew report --task` finds the record.

When authorized, append one JSON line to `.crew/history/tasks.jsonl` using the project recorder where available. Preserve earlier entries. Verify the new record with `crew report` at the correct state root.
