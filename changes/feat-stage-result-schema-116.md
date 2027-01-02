- A flow stage can declare `resultSchema`. Crew validates the data the agent submits with `crew_submit_result`, stores
  it apart from the handoff and gives it to later stages; without valid data the next stage does not start. See
  [flows](docs/flows.md#structured-results-between-stages).
