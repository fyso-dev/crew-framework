- A flow is no longer blocked by a passing error, such as too many open files or a `ps` command that fails: Crew tries
  again with growing waits first. A flow that does block records the real error in its timeline, and the server log gets
  the message and stack. See [flows](docs/flows.md#errors-while-crew-checks-a-flow).
