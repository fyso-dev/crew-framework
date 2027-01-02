- `.crew/factory.json` accepts a default `planApproval` beside each Factory policy, so pull request validation can run
  unattended while development still asks. A `ticketOverrides` entry wins, and manual stays the default. Overrides now
  apply in single-repository projects too, and a `planApproval` already written in a `repositories` entry takes effect.
  See [flows](docs/flows.md#running-a-stage-with-crew-factory).
- Crew Factory publishes pull request fixes under automatic plan approval. It refused them in a project whose base has
  no `ARCHITECTURE.md`.
- The configuration page shows each policy's plan approval and whether it publishes, and `crew profile export` leaves
  `planApproval` out.
