# Observing Crew on its own repository

The first project is Crew Framework. Its initial session is SELF-001. From the repository root, follow all sessions or just the public text of this team.

```sh
tail -n 30 -F .crew/live.log
tail -n 30 -f .crew/sessions/SELF-001.log
```

`live.log` rotates when it grows past its [limit](scheduled-tasks.md#retention): `tail -F` follows the new file, and the previous segment stays in `.crew/history/live.log.1`.

Run `./watch` for a live view of public messages from the last 100 log lines and subsequent events. It follows `.crew/live.log`, shows UTC time, agent, model, and message text, and filters for actual `say` and `listen` messages. It works by absolute path from any directory. Session files are private to the checkout that ran the work.

## Command activity

The wrapper records start, exit status and elapsed time. For run events, requested_by identifies the agent that launched the command. The executor field distinguishes Node.js from other processes. A Node.js test run can be initiated by an agent. The test suite itself runs offline.

## Verified iterations and pushes

Commit every verified iteration. Before committing, stage only the files in that worker's scope. Run the commit through `node crew.mjs run commit git commit -m '<message>' -- <scoped paths>` so its outcome is recorded. Workers do not push. The coordinator reviews the combined changes and pushes only when authorized. After an authorized push, the coordinator runs `node crew.mjs verify-push` to confirm whether HEAD is published on the actual `origin` branch of the current branch.

## Public text

Each participant sets CREW_SESSION, CREW_AGENT and CREW_MODEL. The supplied model name is attribution only. Use `node crew.mjs say` with a public message on stdin or as an argument. Publish updates, blockers and outcomes. Keep labels and messages free of secrets.

For a Codex CLI task already authorized to run, pipe its JSON output into `node crew.mjs listen`. Enable `set -o pipefail` first to preserve failures from the upstream command. The listener forwards completed agent messages as they arrive and logs input and output token counts when Codex reports a completed turn. With an assigned session and actor, the listener stores the exact `thread.started` ID in a private binding under `.crew/sessions/` for the opt-in dashboard. It skips reasoning, tool events and malformed lines. It cannot detect confidential text quoted in a public response. A successful listener exit only confirms that the stream was read.

## Cost

Reading local files, recording events and filtering an existing stream require no model calls. Writing an update with a model or running a model-backed command can consume tokens. The logger does not meter those costs. Record known spend in the private history and leave unknown amounts null.

## Private prompt trace

Run `./watch --debug SELF-003` to follow this checkout's first private trace. This initial handoff was recorded manually. For new Codex turns started through the debug runner, set CREW_SESSION, CREW_AGENT and CREW_MODEL, then pass the task on standard input to `node debug.mjs`. Use a model ID available to your Codex account.

The runner sends the Crew files and task to Codex in a single request through the CLI. INSTRUCTIONS contains the files Crew includes, PROMPT contains the submitted task and RESPONSE contains completed public agent messages. These are the inputs Crew controls. Provider system instructions, internal reasoning, tool activity and other chat sessions are outside this trace.

The viewer only reads local files. The runner starts a real model turn and can incur costs. Only use it with trusted project files and non-sensitive tasks. Full text remains in `.crew/debug/<session>.log` until you remove it. Git ignores the directory. Keep these files private.
