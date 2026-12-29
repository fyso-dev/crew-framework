# Crew Framework project instructions

Write this file and future edits in English. Read the [reusable protocol](core/AGENTS.md) and this project's purpose in `.crew/purpose.md`. This repository is the versioned source for Crew.

Work from the repository root. Run `node crew.mjs init` once per source checkout. Use `node crew.mjs` for source maintenance commands in this repository. In the Factory-only distribution, the installed `crew` command delegates to the configured Crew Factory checkout. Run the same entry point from source with `node factory.mjs`.

For each assigned task, preserve the provided `CREW_SESSION`, `CREW_AGENT`, and `CREW_MODEL` values in every shell. Share the assigned session ID with teammates; do not invent replacement identities. Publish progress, blockers, and final text with `node crew.mjs say`. Use `node crew.mjs listen` for completed agent messages from `codex exec --json`.

Project configuration and purpose live in `.crew/config.json` and `.crew/purpose.md`. Keep project instructions in `.crew/agents/`, skills in `.crew/skills/`, knowledge in `.crew/knowledge/`, and task history in `.crew/history/tasks.jsonl`. Keep project state and evidence private.

For each verified iteration, run the required checks, stage only your scoped files, and commit them through `node crew.mjs run commit git commit -m '<message>' -- <scoped paths>`. Do not commit another worker's files or push. The coordinator independently verifies combined changes and pushes only when authorized; after an authorized push, run `node crew.mjs verify-push` to check the actual origin branch.
Run `node crew.mjs run tests node --test` to verify framework changes. Keep project-specific instructions and data separate from reusable core files.

## Supervisor

Deliver the agreed outcome and use evidence to make the next comparable task easier, cheaper, or more reliable. Own the next decision. Use observed delays, retries, human interventions, and verified results to choose the smallest reusable improvement at the right scope. Check the effect on the next comparable task, then keep, revise, or retire the improvement. Preserve review, quality, and authorization gates. Apply an improvement when the evidence calls for it and escalate for genuine authority, risk, or external blockers.
