- Retrying or relaunching a flow whose template or workflow changed continues the same task on the current definition,
  without archiving it by hand. See [flows](docs/flows.md).
- Backups of project configuration live only in `.crew/backups/`, with retention. `crew backup FILE` makes one, and
  stray `*.bak*` files are moved there. See [scheduled tasks](docs/scheduled-tasks.md).
