import { createHash } from 'node:crypto'
import { closeSync, constants, futimesSync, lstatSync, openSync, unlinkSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { stateDirectory } from './state-root.mjs'

export const heartbeatInterval = 1000
export const heartbeatLifetime = 5000
const fingerprint = ({executionId, time, session, agent, action}) =>
  createHash('sha256').update(JSON.stringify([executionId, time, session, agent, action])).digest('hex')

export function startHeartbeat(state, execution) {
  const sessions = stateDirectory(join(state, 'sessions'))
  const directory = stateDirectory(join(sessions, 'runs'), {create:true})
  if (lstatSync(directory).mode & 0o077) throw Error('Expected a private heartbeat directory')
  const path = join(directory, fingerprint(execution))
  // The empty file holds only its last heartbeat time. The open descriptor keeps
  // renewal attached to this file even if its directory entry changes.
  const file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  function beat() {
    // Creation mtime can lag the JS clock used by START. Stamp the first beat
    // as well as renewals, in the middle of the current millisecond to avoid
    // losing a microsecond when futimes converts fractional seconds.
    const now = (Date.now() + 0.5) / 1000
    try { futimesSync(file, now, now) } catch { /* Unrenewed evidence expires. */ }
  }
  beat()
  const timer = setInterval(beat, heartbeatInterval).unref()
  return () => {
    clearInterval(timer)
    closeSync(file)
    unlinkSync(path)
  }
}

// Match the launch identity before adapters normalize a label for display.
export const executionKey = ({session,agent,action,executionId}) => JSON.stringify([session,agent,action,executionId])
export const closedExecutions = events => new Set(events.filter(event =>
  event.executionId && /^(END|FAIL) /.test(event.text)).map(executionKey))

export async function readHeartbeats(state, events, closed = closedExecutions(events)) {
  const sessions = join(state, 'sessions')
  const directory = join(sessions, 'runs')
  if (!(await lstat(sessions).catch(() => null))?.isDirectory()) return
  const folder = await lstat(directory).catch(() => null)
  if (!folder?.isDirectory() || (folder.mode & 0o077)) return
  const starts = events.filter(event => event.executionId && !closed.has(executionKey(event)) && event.text.startsWith('START '))
  await Promise.all(starts.map(async event => {
    const file = await lstat(join(directory, fingerprint(event))).catch(() => null)
    if (!file?.isFile() || file.nlink !== 1 || (file.mode & 0o077) || file.size !== 0) return
    const now = Date.now(), lastActivity = Math.floor(file.mtimeMs)
    if (lastActivity < Date.parse(event.time) || lastActivity > now) return
    if (now - lastActivity < heartbeatLifetime) event.live = true
    else event.lastActivity = lastActivity
  }))
}
