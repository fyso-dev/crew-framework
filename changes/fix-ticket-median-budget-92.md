- `limits.ticketMedianRatio` works without running `crew insights`: the dashboard server refreshes the stored report at
  start and hourly. See [token limits](docs/flows.md#token-limits).
- The median now adds all rounds of a ticket (`<key>`, `<key>-r2`), as the use it is compared with already did. Budgets
  of projects that use the ratio change, usually upwards.
