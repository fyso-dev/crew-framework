- A project can let sessions read their own task without asking for approval: `taskCommands` in
  `.crew/workflow.json` lists read-only commands with `{task}`, and Crew allows only the command for the
  session's task. Without it nothing changes. See
  [commands about a session's own task](docs/flows.md#commands-about-a-sessions-own-task).
