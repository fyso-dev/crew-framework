import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs'
import { resolve, join } from 'node:path'
import { loadProjectConfig } from './project.mjs'

export function stateDirectory(path, { create = false, optional = false } = {}) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  let stat
  try { stat = lstatSync(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (optional) return null
    throw new Error(`Project state directory does not exist: ${path}`)
  }
  if (!stat.isDirectory()) throw new Error(`Unsafe project state directory: ${path}`)
  return path
}

export function readStateFile(path, { optional = false } = {}) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null
    if (error.code === 'ELOOP') throw new Error(`Unsafe project state file: ${path}`)
    throw error
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Unsafe project state file: ${path}`)
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export function resolveStateRoot(value, invocationCwd = process.cwd(), { initialize = false, allowLegacy = false } = {}) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('State root must be a non-empty path')
  const root = stateDirectory(resolve(invocationCwd, value))
  const crew = stateDirectory(join(root, '.crew'), { optional: initialize })
  if (!initialize) loadProjectConfig(root, { allowLegacy })
  if (crew) {
    for (const name of ['agents', 'skills', 'knowledge', 'history', 'sessions', 'debug', 'proposals']) {
      stateDirectory(join(crew, name), { optional: true })
    }
  }
  return root
}

export function openStateLog(path) {
  let stat
  try { stat = lstatSync(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Unsafe project state log: ${path}`)
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1) throw new Error(`Unsafe project state log: ${path}`)
    fchmodSync(fd, 0o600)
    return fd
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function appendSessionLog(root, session, line) {
  const crew = stateDirectory(join(root, '.crew'))
  const sessions = stateDirectory(join(crew, 'sessions'), { create: true })
  const sessionLog = openStateLog(join(sessions, session + '.log'))
  try {
    const liveLog = openStateLog(join(crew, 'live.log'))
    try {
      // One append write per record per file keeps concurrent writers from interleaving records.
      writeSync(sessionLog, line)
      writeSync(liveLog, line)
    } finally {
      closeSync(liveLog)
    }
  } finally {
    closeSync(sessionLog)
  }
}

export const codexThreadId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

export function recordCodexThread(root, binding) {
  const crew = stateDirectory(join(root, '.crew'))
  const sessions = stateDirectory(join(crew, 'sessions'), { create: true })
  const fd = openStateLog(join(sessions, 'codex-links.jsonl'))
  try {
    writeSync(fd, JSON.stringify(binding) + '\n')
  } finally {
    closeSync(fd)
  }
}
