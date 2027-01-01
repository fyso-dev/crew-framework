// live.log rotates into one previous segment, history/live.log.1. Every reader that needs more than the newest lines
// goes through here, so a rotation never hides the records of a stage that is still being judged.
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const archivedLiveLog = state => join(state, 'history', 'live.log.1')
export const fileIdentity = info => `${info.dev}:${info.ino}`

const missing = error => { if (error.code !== 'ENOENT') throw error; return null }

async function segment(path) {
  const found = await lstat(path).catch(missing)
  if (!found) return null
  if (found.isSymbolicLink()) throw Object.assign(Error('Unsafe log file: ' + path), {code:'ELOOP'})
  // Never read through a symbolic link in its directory either.
  if (await realpath(path).catch(missing) !== path) return null
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing)
  if (!handle) return null
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw Error('Expected a regular log file')
    return {handle, info, id:fileIdentity(info)}
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function bytes(part, start = 0) {
  const buffer = Buffer.alloc(part.info.size - start)
  const {bytesRead} = await part.handle.read(buffer, 0, buffer.length, start)
  return buffer.subarray(0, bytesRead)
}

/** Opens both segments as one consistent pair, retrying while a rotation is moving them. */
export async function withLiveSegments(state, work) {
  const path = join(await realpath(state), 'live.log')
  const previous = archivedLiveLog(await realpath(state))
  for (let attempt = 0; ; attempt++) {
    const current = await segment(path)
    let archive
    try {
      archive = await segment(previous)
      const now = await lstat(path).catch(missing)
      const settled = current ? Boolean(now) && fileIdentity(now) === current.id : !now && !archive
      if (settled || (attempt >= 20 && !current)) return await work({current, archive})
    } finally {
      await current?.handle.close()
      await archive?.handle.close()
    }
    if (attempt >= 50) throw Error('The live log kept rotating while it was read')
    await delay(5)
  }
}

/** The previous and the current segment as one text, or null when there is no log at all. */
export const readLiveText = state => withLiveSegments(state, async ({current, archive}) => {
  if (!current && !archive) return null
  return Buffer.concat([archive ? await bytes(archive) : Buffer.alloc(0),
    current ? await bytes(current) : Buffer.alloc(0)]).toString('utf8')
})

/** Where a launch starts in the log: the size and identity of the current segment. */
export async function liveLogPosition(state) {
  const handle = await open(join(state, 'live.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing)
  if (!handle) return {liveLogOffset:0}
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw Error('Expected a regular launch log')
    return {liveLogOffset:info.size, liveLogFile:fileIdentity(info)}
  } finally { await handle.close() }
}

const launched = launch => Date.parse(launch.spawnedAt ?? launch.at)

async function recordTime(part, offset = 0) {
  const buffer = Buffer.alloc(Math.min(part.info.size - offset, 128))
  await part.handle.read(buffer, 0, buffer.length, offset)
  return Date.parse(buffer.toString('utf8').split('  ')[0])
}

async function legacyMayUseArchive(archive, launch) {
  const start = launched(launch)
  const skew = start - archive.info.mtimeMs
  if (skew <= 0) return true
  const offset = launch.liveLogOffset
  // Only trust a small mtime discrepancy when the record at the saved offset corroborates the launch time.
  return skew <= 10 && Number.isSafeInteger(offset) && offset >= 0 && offset < archive.info.size &&
    Math.abs(await recordTime(archive, offset) - start) <= 10
}

/**
 * Everything logged since a resumed stage was launched, or null when its segment cannot be identified.
 * A record without a file identity was written before the log could say which segment it meant.
 */
export const readLiveSince = (state, launch) => withLiveSegments(state, async ({current, archive}) => {
  const {liveLogOffset:offset, liveLogFile:id} = launch
  const from = async (part, start) => part && start <= part.info.size ? bytes(part, start) : null
  const both = async () => {
    const head = await from(archive, offset)
    return head && Buffer.concat([head, current ? await bytes(current) : Buffer.alloc(0)])
  }
  let found
  if (id) found = current?.id === id ? await from(current, offset) : archive?.id === id ? await both() : null
  else if (!archive) found = await from(current, offset)
  // Nothing was written to the archived segment after this launch: it started after the rotation.
  else if (!await legacyMayUseArchive(archive, launch)) found = await from(current, offset === archive.info.size ? 0 : offset)
  // The archived segment began after this launch: the one it refers to is gone.
  else if (await recordTime(archive) > launched(launch)) found = null
  else found = await both()
  return found === null ? null : found.toString('utf8')
})

/** Whether a launch still depends on the archived segment, which the next rotation would delete. */
export const launchInArchive = (state, launch) => withLiveSegments(state, async ({archive}) => {
  if (!archive) return false
  return launch.liveLogFile ? launch.liveLogFile === archive.id : await legacyMayUseArchive(archive, launch)
})

/** The last `limit` bytes across both segments, and whether older text was left out. */
export const liveTail = (state, limit, {privateFile = false} = {}) => withLiveSegments(state, async ({current, archive}) => {
  const unsafe = part => part && privateFile && (part.info.nlink !== 1 || (part.info.mode & 0o077))
  if (unsafe(current) || unsafe(archive)) return {text:'', truncated:false}
  const start = current ? Math.max(0, current.info.size - limit) : 0
  const newest = current ? await bytes(current, start) : Buffer.alloc(0)
  const room = limit - newest.length
  if (!archive || start) return {text:newest.toString('utf8'), truncated:start > 0}
  const from = Math.max(0, archive.info.size - room)
  return {text:Buffer.concat([await bytes(archive, from), newest]).toString('utf8'), truncated:from > 0}
})

/** The complete lines within the last `limit` bytes of the log. */
export async function liveLines(state, limit) {
  const {text, truncated} = await liveTail(state, limit)
  const lines = text.split('\n')
  if (truncated) lines.shift()
  lines.pop()
  return lines
}
