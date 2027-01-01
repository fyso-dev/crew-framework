- A stage that finished while Crew was checking it is no longer blocked with "No verified successful stage exit":
  Crew reads its receipt again once the process is gone. A process check that fails for a pid that still exists is
  repeated on the next pass instead of blocking the flow.
