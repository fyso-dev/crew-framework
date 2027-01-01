- A project can set a context cap per session and a token budget per ticket with `limits` in `.crew/workflow.json`. A flow
  over one pauses before its next agent starts, and only a person continues it. See [token limits](docs/flows.md#token-limits).
  Upgrade Crew before adding the key: older versions reject it.
- `crew insights` prints the peak input p50, p90, max and attempts over the cap per stage. Its rules version is now 1.0.1,
  so open improvement trials close as `expired`.
- With `sessionInputTokens`, new and resumed Claude Code sessions compact before they reach the cap.
- `limits.commandOutputChars` sets how much of a command's output stays in the context before Claude Code saves it to a file.
