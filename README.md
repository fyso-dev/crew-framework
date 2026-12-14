# Crew Framework

Crew is its own first project. The agent in your chat follows [the protocol](core/AGENTS.md). Node.js records command activity and reports outcomes. Node.js 22 or later is the only runtime dependency.

## Follow the team

Run these commands at the repository root. Initialization preserves the tracked purpose and existing history. On the first run it moves the previous Crew history from `tasks.jsonl` to `.crew/tasks.jsonl` if the destination is absent.

```sh
node crew.mjs init
./watch
```

The live log spans all sessions. `./watch` shows only public LLM messages in UTC time, agent, and model format. It starts with the latest 100 log lines and follows new messages. You can also run the script by absolute path from another directory. Use `ls -lt .crew/sessions` to find individual files. Watching logs and running the local report require no model calls.

For the private instructions, prompt and replies from a recorded turn, use `./watch --debug SELF-003` in the original checkout. See [private prompt tracing](docs/sessions.md#private-prompt-trace) before starting a new turn. Traces are local and do not travel with a clone.

## Coordinate agents

Use Luna by default for routine execution, testing, and review. Use Sol for more complex implementation when warranted. Reserve Astra for high impact design, unresolved hard blockers, risk, or an explicit request. Reuse active workers when practical. Explain escalations briefly in public progress. These are assignment guidelines. CREW_MODEL identifies the speaker in normal logs. The optional debug runner also passes it to the Codex CLI for its own turn.

Set `CREW_SESSION`, `CREW_AGENT`, and `CREW_MODEL` for each participant. Publish concise progress or a final result with `node crew.mjs say 'public text'`, or provide the message on standard input. Follow agent work by piping `codex exec --json` into `node crew.mjs listen`. It forwards only completed `agent_message` text. See [session observation](docs/sessions.md) for instructions, privacy limits, and pipeline handling.

## Work on Crew

Use a unique task ID for CREW_SESSION. Set CREW_AGENT and CREW_MODEL for each participant. Without CREW_SESSION each invocation gets a new session ID. Without CREW_AGENT the agent name is local.

```sh
node crew.mjs recall session privacy
node crew.mjs run tests node --test
node crew.mjs report
```

The run command executes the supplied program with your permissions. It is not a sandbox. Use only trusted commands. The logger records UTC time, session, agent, action, START and END or FAIL with exit code and elapsed milliseconds. It omits arguments, output and prompts. Keep labels and IDs public. Commands outside Crew and model activity between commands are invisible. A START without a closing event may indicate an interruption. Model calls made by an agent or child process can still incur costs.

## Record outcomes

Append a JSON object on one line to `.crew/tasks.jsonl`. Use a unique `id`, a `task` description, `status` of resolved or blocked, verifiable `evidence`, and an `agents` object mapping participants to USD cost or null when unknown. Avoid double counting. Set `lesson` to null or an object with `scope` (local or candidate) and `text`. List only earlier IDs actually used in `reuses`. Task closure and cost entry are manual. Recall selects up to three lessons by distinct keyword matches, newest first on ties.

## Version boundaries

[VERSION](VERSION) identifies the core. [Project settings](.crew/project.json) pin the version and purpose. Review compatibility before updating the pin. Sessions and history are private and ignored by Git. Follow the [agreement](core/agreement.md) for shared changes.
