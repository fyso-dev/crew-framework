- A project chooses the model and effort of each flow stage in `.crew/workflow.json`, with `routing` and object
  `roles`, or with `effort` in a step. The choice is pinned when the flow starts and shown per stage. A `model` or
  `effort` in an agent's frontmatter now applies too. Older Crew versions reject object roles, so upgrade first. See
  [model and effort](docs/flows.md#model-and-effort).
