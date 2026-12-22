// Archived sessions of one project: a view preference in the project's private state. It only hides a session name from the
// page; logs, transcripts, registry and launch records are never touched, so restoring shows everything again.
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

import { area, identityPattern, withMutex, writeJson } from './operator.mjs'
import { classifyLock } from './task-locks.mjs'

const archivePath = state => join(area(state), 'archive.json')
// Bulk archiving of UUID-named sessions must fit a project with thousands of them; the file stays bounded.
export const maxArchived = 5000
const fail = (message, status) => Object.assign(Error(message), {status})

/** name -> archived-at. Throws on an unreadable or damaged file, so a write can never replace it. */
async function load(state) {
  let handle
  try { handle = await open(archivePath(state), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { if (error.code === 'ENOENT') return new Map(); throw error }
  try {
    const value = JSON.parse(await handle.readFile('utf8'))
    if (value?.version !== 1 || !value.sessions || typeof value.sessions !== 'object') throw Error('Invalid session archive')
    return new Map(Object.entries(value.sessions).filter(([name, at]) => identityPattern.test(name) && typeof at === 'string'))
  } finally { await handle.close() }
}
const save = (state, sessions) => writeJson(archivePath(state), {version:1, sessions:Object.fromEntries(sessions)})

/** A Crew task holds (or may hold) the name's lock. Only a proven stale lock is idle. */
async function locked(state, name) {
  const lock = await classifyLock(state, 'session-' + name)
  return Boolean(lock) && lock.state !== 'stale'
}

/** The archive as the page sees it. An archived session with a task in progress stays visible until it ends. */
export async function archiveView(state, liveNames) {
  const sessions = await load(state).catch(() => new Map())
  const archived = await Promise.all([...sessions].sort(([a], [b]) => a.localeCompare(b))
    .map(async ([session, at]) => ({session, at, active:liveNames.has(session) || await locked(state, session)})))
  return {archived, hidden:new Set(archived.filter(item => !item.active).map(item => item.session))}
}

export async function archiveSession(state, name, {running = false} = {}) {
  await withMutex(state, 'archive', async () => {
    if (running || await locked(state, name)) throw fail('La sesión tiene una tarea en curso. Archívala cuando termine.', 409)
    const sessions = await load(state)
    if (sessions.has(name)) return
    if (sessions.size >= maxArchived) throw fail('El archivo de sesiones está lleno; restaura alguna.', 409)
    await save(state, sessions.set(name, new Date().toISOString()))
  })
}

/** True when the name was archived. Nothing is written otherwise. */
export async function restoreSession(state, name) {
  if (!(await load(state)).has(name)) return false
  return withMutex(state, 'archive', async () => {
    const sessions = await load(state)
    if (!sessions.delete(name)) return false
    await save(state, sessions)
    return true
  })
}

/**
 * Archives many sessions with one mutex and one write. A live session or one whose task lock is not provably stale is skipped, as
 * is anything beyond the cap; those are reported so the caller can show them. Names that are already archived are left as they
 * are and not reported, so repeating the call is a no-op.
 */
export async function archiveSessions(state, names, {live = new Set()} = {}) {
  return withMutex(state, 'archive', async () => {
    const sessions = await load(state)
    const archived = [], skipped = []
    const pending = [...new Set(names)].filter(name => !sessions.has(name))
    // Task locks are read in small batches: a project can have thousands of candidates.
    const busy = new Map()
    for (let at = 0; at < pending.length; at += 50) {
      await Promise.all(pending.slice(at, at + 50).map(async name => busy.set(name, live.has(name) || await locked(state, name))))
    }
    const now = new Date().toISOString()
    for (const name of pending) {
      if (busy.get(name)) skipped.push({session:name, reason:'La sesión tiene una tarea en curso.'})
      else if (sessions.size >= maxArchived) skipped.push({session:name, reason:'El archivo de sesiones está lleno.'})
      else { sessions.set(name, now); archived.push(name) }
    }
    if (archived.length) await save(state, sessions)
    return {archived, skipped}
  })
}

/** Restores every archived name selected by a list of names or a predicate; returns the restored names. Nothing is written when none match. */
export async function restoreSessions(state, selector) {
  const wanted = typeof selector === 'function' ? selector : (set => name => set.has(name))(new Set(selector))
  return withMutex(state, 'archive', async () => {
    const sessions = await load(state)
    const restored = [...sessions.keys()].filter(wanted)
    if (!restored.length) return restored
    for (const name of restored) sessions.delete(name)
    await save(state, sessions)
    return restored
  })
}
