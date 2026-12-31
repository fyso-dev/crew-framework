# Crew Framework

[README](README.md) covers the CLI in crew.mjs. [AGENTS](AGENTS.md) directs work on this repository. VERSION identifies the release.

- [Core](core/INDEX.md) contains reusable behavior.
- [Crew UI and task execution](crew-ui/INDEX.md) cover the dashboard, project scheduler and Dagu workflows.
- The dashboard starts at [crew-ui/index.html](crew-ui/index.html). [dashboard-source.mjs](crew-ui/dashboard-source.mjs) assembles its scripts and styles.
- [Crew Factory](factory/README.md) is the development core maintained here. [Task flows](docs/flows.md#running-a-stage-with-crew-factory) explain its stage.
- [Project](.crew/INDEX.md) identifies this team.
- [Tests](tests/INDEX.md) verify behavior.
- [Documentation](docs/INDEX.md) records measurements and design.
- [watch](watch) shows public agent messages or a private session trace.
- [debug.mjs](debug.mjs) runs a read-only Codex turn with private tracing.

Factory's `counter` and `view` CLI templates generated Mi Crew's counter loops and DOM skeleton. During development, you can reuse them with bucket keys and section node IDs. See the [development notes](crew-ui/INDEX.md#mi-crew).
