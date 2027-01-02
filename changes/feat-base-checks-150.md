- Before a task starts, Crew runs the project's Factory checks once on the unchanged base. If they fail, no model is
  called and a person is told the command and its output. On by default; `"baseChecks":"off"` in `.crew/factory.json`
  turns it off, and `crew pr-feed --recheck` repeats a failed check. See
  [flows](docs/flows.md#checks-on-the-unchanged-base).
