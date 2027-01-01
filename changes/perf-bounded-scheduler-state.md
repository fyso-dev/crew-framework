- The 5-second scheduler pass reads only unfinished flows. Finished job outcomes, `live.log` and the task lock audit now
  have [configurable limits](docs/scheduled-tasks.md#retention), with defaults that need no setup. `live.log` keeps one
  previous segment in `.crew/history/`, so follow it with `tail -F`.
