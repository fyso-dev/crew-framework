- A flow stage with `"engine":"local"` runs a command of the project, set in `localStages` of `.crew/workflow.json`,
  instead of a model: exit 0 is OK, exit 3 rejects and any other exit blocks. It costs no tokens. See
  [flows](docs/flows.md#running-a-stage-without-a-model).
