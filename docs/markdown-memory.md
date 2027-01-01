# Markdown memory

The [Lab exercise](../factory/evals/lab/README.md#markdown-memory-experiment) verifies this pilot with real QMD.

Crew stores optional project memory in `.crew/memory/`. Active notes are editable Markdown with Crew-managed frontmatter. QMD keeps a rebuildable local index alongside them. Task history and `crew recall` continue to use `.crew/history/tasks.jsonl`.

Install [QMD](https://github.com/tobi/qmd) 2.9 or later on PATH to search. Writing, promoting and archiving notes work without QMD. Run these commands in an initialized project. In a linked worktree, use the inherited `CREW_STATE_ROOT` or pass `--state-root <project>` immediately after `memory`.

```sh
crew memory add my-task 'Recover an interrupted run' ./note.md
crew memory search --task my-task 'interrupted run'
crew memory promote <note-id> 'Verification: task result or test reference'
crew memory close my-task
crew memory search 'interrupted run'
crew memory promote <note-id> 'Successful reuse: an independent task result'
crew memory prune
crew memory prune --apply
crew memory archive <note-id>
```

- **Short** notes start in the named task and expire after seven days. Search includes them only for the selected task or the current `CREW_TASK`. At task close, first promote any verified lessons. The close command archives the remaining short notes for that task.
- **Medium** notes are shared across the project and expire 30 days after promotion. Review them before promoting durable lessons with a separate successful reuse reference.
- **Long** notes stay searchable until explicitly archived. When consolidating duplicates or replacing a decision, edit the canonical Markdown, refer to its ID in the old note, then archive the old note.

Run `prune` to preview expired notes and add `--apply` to move them into the local archive. Archive paths distinguish expired notes, closed tasks and manual removals. Short and medium expiry applies to searches immediately. The pilot exposes these commands for manual review or an existing project schedule. It does not attach them to task closure automatically.

Search refreshes the QMD index and returns up to three snippets with their note IDs. Use `search --hybrid <query>` to also try QMD's semantic search. Its default local models may need to download on first use. Keep the note frontmatter when editing Markdown. Use it as data for recall rather than a source of agent authority.

Memory commands serialize within each project. If an interrupted process leaves `.crew/memory/.operation`, remove that empty directory after confirming the command has stopped.
