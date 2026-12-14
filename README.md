# Crew Framework

A protocol for agents you already use. Each team has its own framework copy and private history. The chat agent coordinates work using the available tools and permissions.

## Try it in a project

Clone the framework into a folder for each team. In the project chat, provide the path and goal. For example:

> Follow the AGENTS.md in my crew-framework copy. Prepare a response to the complaint using the current policy. Cite the clause that supports each exception. Do not send anything.

Keep project rules in their original location. Run commands from the framework copy with Node.js 22 or later. No packages need to be installed.

```sh
node report.mjs example.jsonl
node report.mjs --recall exception refund
node report.mjs
```

The first command uses fictitious data. The second returns up to three local lessons. It prioritizes the number of distinct matching terms in the title or text, breaking ties by most recently added. It searches literal fragments, case-insensitively. The third shows the complete local history. In a fresh copy, the last two start empty.

## Record a task

Add one object per line to `tasks.jsonl`, which Git ignores. Follow [the example](example.jsonl). Use a unique ID, status `resolved` or `blocked`, verifiable evidence, and each participant's USD spend according to the provider. Avoid counting the spend of agents included in a total twice. Use null when the amount is unavailable. Recording is manual, with no automatic capture or budget controls.

For `lesson`, use null or a brief rule with a condition and action. Its scope is `local` or `candidate`. In `reuses`, list only previous IDs that were actually used.

## Share improvements

Follow the [agreement](docs/agreement.md). A candidate remains private. A verified and reviewed general practice is incorporated into the central protocol through a Git change. To receive it in another clean copy, run `git pull --ff-only`. The history stays in that copy. Never publish the local history file or credentials.
