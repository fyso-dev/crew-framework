# Observing Crew on its own repository

The first project is Crew Framework. Its initial session is SELF-001. From the repository root, follow all sessions or just the public text of this team.

```sh
tail -n 30 -f .crew/live.log
tail -n 30 -f .crew/sessions/SELF-001.log
```

Run `./watch` for a live view of public messages from the last 100 log lines and subsequent events. It follows `.crew/live.log`, shows UTC time, agent, model, and message text, and filters for actual `say` and `listen` messages. It works by absolute path from any directory. Session files are private to the checkout that ran the work.

## Command activity

The wrapper records start, exit status and elapsed time. For run events, requested_by identifies the agent that launched the command. The executor field distinguishes Node.js from other processes. A Node.js test run can be initiated by an agent. The test suite itself runs offline.

## Verified iterations and pushes

Commit every verified iteration. Before committing, stage only the files in that worker's scope. Run the commit through `node crew.mjs run commit git commit -m '<message>' -- <scoped paths>` so its outcome is recorded. Workers do not push. The coordinator reviews the combined changes and pushes only when authorized. After an authorized push, the coordinator runs `node crew.mjs verify-push` to confirm whether HEAD is published on the actual `origin` branch of the current branch.

## Public text

Each participant sets CREW_SESSION, CREW_AGENT and CREW_MODEL. The supplied model name is attribution only. Use `node crew.mjs say` with a public message on stdin or as an argument. Publish updates, blockers and outcomes. Keep labels and messages free of secrets.

For a Codex CLI task already authorized to run, pipe its JSON output into `node crew.mjs listen`. Enable `set -o pipefail` first to preserve failures from the upstream command. The listener forwards completed agent messages as they arrive. It skips reasoning, tool events and malformed lines. It cannot detect confidential text quoted in a public response. A successful listener exit only confirms that the stream was read.

## Cost

Reading local files, recording events and filtering an existing stream require no model calls. Writing an update with a model or running a model-backed command can consume tokens. The logger does not meter those costs. Record known spend in the private history and leave unknown amounts null.
