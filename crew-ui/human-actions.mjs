// Human action queue: agents propose, only the project owner decides, in an interactive terminal (see human-action-cli.mjs).
// This module exposes proposing and reading. It has no operation that approves, rejects or runs an action.
import { createEntry, readEntries, readEntry } from './human-action-store.mjs'
import { validName } from './human-action-schema.mjs'

/**
 * Stores a new proposal. `createdBy` is derived by the caller's authenticated boundary; `args` accepts only the proposal fields.
 * `sessionTarget` ({adapter, cwd}) is trusted metadata from that same boundary, valid for a crew-session only; a direct proposal without it
 * gets {adapter:'generic', cwd:workspace}.
 */
export async function proposeHumanAction({workspace, state, createdBy, args, sessionTarget}) {
  return createEntry({workspace, state, createdBy, args, sessionTarget})
}

/** Complete records, newest first. Unreadable entries are left out (the owner's `crew actions list` reports them). */
export async function listHumanActions({workspace, state, task}) {
  if (task !== undefined) validName(task, 'task')
  const {entries} = readEntries({workspace, state})
  return entries.map(entry => entry.record).filter(record => task === undefined || record.task === task)
}

/** One complete record. Throws for an unknown or unreadable id. */
export async function getHumanAction({workspace, state, id}) {
  return readEntry({workspace, state, id}).record
}

/** Runs `crew actions ...` for the owner. Every decision needs an interactive terminal. */
export async function humanActionCli(workspace, argv) {
  const {humanActionCli: run} = await import('./human-action-cli.mjs')
  return run(workspace, argv)
}
