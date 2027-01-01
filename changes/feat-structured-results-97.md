- A flow stage can submit its result with `crew_submit_result`, which refuses an invalid one while the session can still
  correct it, and a valid one stands when the final line is missing or malformed. Every blocked event now records a
  `blockCode` and who it is blocked on. See [flows](docs/flows.md#the-result-tool-and-block-codes).
