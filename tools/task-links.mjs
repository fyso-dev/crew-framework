// The explicit link between a project session and its task and stage (.crew/sessions/task-links.jsonl, append only).
// A session keeps the task of its first row; only the stage may change. Nothing here asks a tracker.
import { closeSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { openStateLog, readStateFile, stateDirectory } from './state-root.mjs'

const identity = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/
const reference = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/([a-zA-Z0-9_.-]{1,100})#[1-9][0-9]{0,9}$/
const stagePattern = /^[a-z][a-z0-9_-]{0,39}$/

/** The task a session name carries in its suffix. */
export const canonicalTask = session => session.replace(/^(.+-\d+)-(dev|review|qa|doc)$/i, '$1')

/** `owner/repo#n` or a plain name, with the key that statuses, routes and URLs use for it. */
export function parseTask(value) {
  if (typeof value === 'string') {
    const found = reference.exec(value)
    if (found) {
      const key = found[1] + '-' + value.slice(value.indexOf('#') + 1)
      if (identity.test(key)) return {task:value, key}
    } else if (identity.test(value)) {
      const key = canonicalTask(value)
      return {task:key, key}
    }
  }
  throw Error('Invalid task: use owner/repo#number or a task name of letters, digits, "_", "." and "-"')
}

/** The key of a task, or null when the value is not one. */
export function taskKeyOf(value) {
  try { return parseTask(value).key } catch { return null }
}

const linkFile = state => join(state, 'sessions', 'task-links.jsonl')

// A task key and a session of the same name are looked up alike, so they cannot stand for different tasks:
// neither a session named like another task's key, nor a key named like a session of another task.
const aliased = ({sessions, keys}, session, {task, key}) =>
  (keys.get(session) ?? task) !== task || (sessions.get(key)?.task ?? task) !== task

/** Sessions with their link, the reference that owns each key, and when each session changed stage
 *  (`history`: [time in ms, stage], in recorded order). A damaged row is ignored. */
export function readTaskLinks(state) {
  const sessions = new Map(), keys = new Map(), history = new Map()
  const text = readStateFile(linkFile(state), {optional:true}) ?? ''
  for (const line of text.split('\n')) {
    let row, parsed
    try {
      row = JSON.parse(line)
      parsed = parseTask(row.task)
    } catch { continue }
    if (typeof row.session !== 'string' || !identity.test(row.session) ||
        parsed.task !== row.task || (row.stage !== null && !stagePattern.test(row.stage ?? ''))) continue
    const current = sessions.get(row.session)
    // The first row wins, both for a session and for a key.
    if (current ? current.task !== row.task :
        (keys.get(parsed.key) ?? row.task) !== row.task || aliased({sessions, keys}, row.session, parsed)) continue
    keys.set(parsed.key, row.task)
    sessions.set(row.session, {task:row.task, key:parsed.key, stage:row.stage ?? current?.stage ?? null})
    const time = Date.parse(row.time)
    if (row.stage && row.stage !== current?.stage && Number.isFinite(time))
      history.set(row.session, [...(history.get(row.session) ?? []), [time, row.stage]])
  }
  return {sessions, keys, history}
}

/** What the link of a session would be. Writes nothing and throws on a conflict; null when there is none. */
export function checkTaskLink(state, session, {task, stage} = {}) {
  const {sessions, keys} = readTaskLinks(state)
  const current = sessions.get(session)
  if (task === undefined && stage === undefined) return current ?? null
  if (stage !== undefined && (typeof stage !== 'string' || !stagePattern.test(stage)))
    throw Error('Invalid stage: use a lowercase code such as dev or review')
  if (task === undefined && !current) throw Error('A stage requires a task')
  const wanted = task === undefined ? current : parseTask(task)
  if (current && current.task !== wanted.task)
    throw Error('Session ' + session + ' already belongs to task ' + current.task + '; use another session name')
  const owner = keys.get(wanted.key)
  if (owner !== undefined && owner !== wanted.task)
    throw Error('Task ' + wanted.task + ' has the same key (' + wanted.key + ') as ' + owner + ' in this project')
  if (!current && aliased({sessions, keys}, session, wanted))
    throw Error('Task ' + wanted.task + ' for session ' + session + ' would share a name with another task: ' +
      'a task key and a session of the same name must belong to one task')
  return {task:wanted.task, key:wanted.key, stage:stage ?? current?.stage ?? null}
}

/** Records the link when something changes, and rereads it so the loser of a race is refused. */
export function linkTask(state, session, declared = {}) {
  const link = checkTaskLink(state, session, declared)
  if (!link) return null
  const current = readTaskLinks(state).sessions.get(session)
  if (current?.task === link.task && current.stage === link.stage) return link
  if (!identity.test(session)) throw Error('Invalid session')
  const directory = stateDirectory(join(state, 'sessions'), {create:true})
  const fd = openStateLog(join(directory, 'task-links.jsonl'))
  try {
    // The leading newline separates this row from a truncated one.
    writeSync(fd, '\n' + JSON.stringify({time:new Date().toISOString(), session, task:link.task, stage:link.stage}) + '\n')
  } finally { closeSync(fd) }
  const written = readTaskLinks(state).sessions.get(session)
  if (written?.task !== link.task) checkTaskLink(state, session, declared)
  if (written?.task !== link.task) throw Error('The task link of ' + session + ' was not recorded')
  return link
}

/** The optional fields of a history record written by or for a session. */
export function historyFields(state, session) {
  const link = typeof session === 'string' ? readTaskLinks(state).sessions.get(session) : undefined
  return link ? {taskRef:link.task, ...(link.stage ? {stage:link.stage} : {})} : {}
}
