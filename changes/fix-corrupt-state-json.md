- A state file that cannot be parsed is no longer read as empty and then overwritten or deleted. Crew logs an error,
  keeps the file as `<name>.bad-<timestamp>` and continues. This covers the session registry, the project conversation,
  scheduled jobs and their receipts, and task lock records. A damaged job is not run. See
  [scheduled tasks](docs/scheduled-tasks.md).
