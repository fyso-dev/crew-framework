# Audit Crew operations

On a normal Steward launch the host attempts a bounded [native audit](../docs/audit.md). Inspect `crew_status({}).audit` when available. Verify its SHA, age and coverage before using a finding. A missing report or a different HEAD leaves the current state open. A local observer can run `crew audit --json` on a clean revision. Keep the existing permission boundary.

1. Read the current purpose, goal, workflow and role boundaries. Compare active sessions and scheduled jobs against assigned tasks, owners and capacity. Flag duplicates, overdue work and interrupted runs.
2. Compare the authoritative tracker with handoffs, current PR revisions, checks and closure records. Distinguish a scheduled retry from a blocker requiring intervention.
3. Check whether instructions, permissions and command paths agree. Record each discrepancy with evidence, impact and a proposed owner.
4. Report what was checked, what remains unknown and the next action. Obtain appropriate authorization before changing policy, moving tasks, resuming agents or editing history. Recheck recurring findings after corrections.
5. Match a recurring proposal to both dated observations and the approved Goal. Review its owner, priority, proposed action and acceptance check. Keep owner exceptions, static facts and runtime receipts separate. A proposed local lesson stays outside recall until a verified outcome follows the normal learning process. Compare assistance, retries, time and cost only for equivalent accepted products with adequate evidence.
