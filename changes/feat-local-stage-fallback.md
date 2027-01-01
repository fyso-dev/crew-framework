- A local flow stage with `"fallback": true` uses its agent only for the cases its command cannot decide: on exit 4
  the stage runs again as a Claude session with the command's report. Exits 0 and 3 still cost no tokens. See
  [flows](docs/flows.md#using-a-model-only-when-the-command-cannot-decide).
