- `task.pullRequest.ci` makes a Crew Factory stage wait for the checks of the commit it published. Green completes the
  run. Red starts a correction with the failure, within the `maxReturns` of the checks stage. Inherited failures, no
  checks, unreadable answers and timeouts reach a person. See [flows](docs/flows.md#waiting-for-ci-after-publishing).
