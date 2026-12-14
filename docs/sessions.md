# Observing Crew on its own repository

The first project is Crew Framework. Its initial session is SELF-001. From the repository root, follow all sessions or just the public text of this team.

```sh
tail -n 30 -f .crew/live.log
tail -n 30 -f .crew/sessions/SELF-001.log
```

For a messages-only view on macOS, use `tail -n 100 -f .crew/live.log | grep --line-buffered ' MESSAGE '`. Session files are private to the checkout that ran the work.

## Command activity

The wrapper records start, exit status and elapsed time. For run events, requested_by identifies the agent that launched the command. The executor field distinguishes Node.js from other processes. A Node.js test run can be initiated by an agent. The test suite itself runs offline.

## Public text

Each participant sets CREW_SESSION, CREW_AGENT and CREW_MODEL. The supplied model name is attribution only. Use `node crew.mjs say` with a public message on stdin or as an argument. Publish updates, blockers and outcomes. Keep labels and messages free of secrets.

For a Codex CLI task already authorized to run, pipe its JSON output into `node crew.mjs listen`. Enable `set -o pipefail` first to preserve failures from the upstream command. The listener forwards completed agent messages as they arrive. It skips reasoning, tool events and malformed lines. It cannot detect confidential text quoted in a public response. A successful listener exit only confirms that the stream was read.

## Cost

Reading local files, recording events and filtering an existing stream require no model calls. Writing an update with a model or running a model-backed command can consume tokens. The logger does not meter those costs. Record known spend in the private history and leave unknown amounts null.
