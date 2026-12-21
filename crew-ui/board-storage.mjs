import {randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, mkdir, open, rename, rm} from 'node:fs/promises'
import {basename, dirname, join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {statusError} from './board-policy.mjs'

const maxFile = 32 * 1024 * 1024
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const owned = metadata => metadata.uid === process.getuid()
const missing = error => error.code === 'ENOENT'

function safeFile(metadata, path, privateMode) {
  if (!metadata.isFile() || metadata.nlink !== 1 || !owned(metadata) || (privateMode && (metadata.mode & 0o077)))
    throw statusError(`Unsafe board monitor file: ${basename(path)}`, 400)
}

async function safeDirectory(path, {create = false, privateMode = false} = {}) {
  if (create) await mkdir(path, {mode:0o700}).catch(error => { if (error.code !== 'EEXIST') throw error })
  const stat = await lstat(path).catch(error => { if (missing(error)) return null; throw error })
  if (!stat) return false
  if (!stat.isDirectory() || !owned(stat) || (privateMode && (stat.mode & 0o077)))
    throw statusError(`Unsafe board monitor directory: ${basename(path)}`, 400)
  return true
}

export async function boardPaths(workspace, state) {
  const project = resolve(workspace, '.crew')
  if (state && resolve(state) !== project) throw statusError('Board monitor requires the selected project state', 400)
  await safeDirectory(project)
  const scheduler = join(project, 'scheduler')
  const area = join(scheduler, 'board-monitor')
  return {project, scheduler, area, snapshot:join(area, 'snapshot.json'), review:join(area, 'review.json'), lock:join(area, 'lock.sqlite'),
    decisions:join(project, 'board-state.md'), config:join(project, 'board-monitor.json'), evidence:join(project, 'board-evidence.json')}
}

export async function readBoardFile(path, {privateMode = false} = {}) {
  const file = await open(path, readFlags).catch(error => {
    if (missing(error)) return null
    if (error.code === 'ELOOP') throw statusError(`Unsafe board monitor file: ${basename(path)}`, 400)
    throw error
  })
  if (!file) return null
  try {
    const stat = await file.stat()
    safeFile(stat, path, privateMode)
    if (stat.size > maxFile) throw statusError(`Board monitor file exceeds the size limit: ${basename(path)}`, 400)
    const text = await file.readFile({encoding:'utf8'})
    return {text, stat}
  } finally { await file.close() }
}

export async function readBoardJson(path, options) {
  const file = await readBoardFile(path, options)
  if (!file) return undefined
  try { return JSON.parse(file.text) } catch {
    throw statusError(`Invalid JSON in ${basename(path)}`, 400)
  }
}

export async function readSnapshot(paths) {
  if (!await safeDirectory(paths.scheduler) || !await safeDirectory(paths.area, {privateMode:true})) return null
  const snapshot = await readBoardJson(paths.snapshot, {privateMode:true})
  if (snapshot === undefined) return null
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.items) || !snapshot.revision || !snapshot.changes)
    throw statusError('Invalid board monitor snapshot', 500)
  return snapshot
}

export async function replaceBoardFile(path, text, expected) {
  if (Buffer.byteLength(text) > maxFile) throw statusError(`Board monitor file exceeds the size limit: ${basename(path)}`, 400)
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(text, 'utf8')
      await file.sync()
    } finally { await file.close() }
    if (expected !== undefined) {
      const current = await lstat(path).catch(error => { if (missing(error)) return null; throw error })
      if ((!expected && current) || (expected && (!current || ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs']
        .some(key => expected[key] !== current[key])))) throw statusError('Local board state changed during confirmation. Review it and retry.', 409)
    }
    await rename(temporary, path)
  } finally { await rm(temporary, {force:true}) }
}

async function ensureLockFile(path) {
  const file = await open(path, 'wx', 0o600).catch(error => { if (error.code === 'EEXIST') return null; throw error })
  await file?.close()
  safeFile(await lstat(path), path, true)
}

export async function withBoardLock(paths, work) {
  if (!await safeDirectory(paths.project)) throw statusError('The selected Crew project is not initialized', 400)
  await safeDirectory(paths.scheduler, {create:true})
  await safeDirectory(paths.area, {create:true, privateMode:true})
  await ensureLockFile(paths.lock)
  const {DatabaseSync} = await import('node:sqlite')
  const db = new DatabaseSync(paths.lock)
  // SQLite holds a process-safe lock across the fetch and the local decision write.
  // Operating system locks are released even if the monitor process exits during a fetch.
  const deadline = Date.now() + 30_000
  try {
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); break } catch (error) {
        if (error.errcode !== 5 && error.errcode !== 6) throw error
        if (Date.now() >= deadline)
          throw Object.assign(statusError('Board monitor is busy refreshing', 503), {code:'busy'})
        await delay(30)
      }
    }
    try { return await work() }
    finally { db.exec('ROLLBACK') }
  } finally { db.close() }
}
