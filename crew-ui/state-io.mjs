// JSON state files. A file that exists but cannot be parsed is never treated as empty and then overwritten or deleted:
// whoever owns it (holds its mutex or claim) moves it aside as `<name>.bad-<timestamp>`. Log lines never carry file content.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

export async function writeJson(path, value) {
  await mkdir(dirname(path), {recursive:true, mode:0o700})
  const temporary = path + '.' + process.pid + '.' + randomUUID().slice(0, 8)
  await writeFile(temporary, JSON.stringify(value), {mode:0o600})
  await rename(temporary, path)
}

const corrupt = message => Object.assign(Error(message), {code:'corrupt_state'})

/** The stored object, or null when there is no file. A damaged file throws `corrupt_state`; other I/O errors propagate. */
export async function readJson(path) {
  let text
  try { text = await readFile(path, 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  let value
  // The parser's message can quote the file, so it is not passed on.
  try { value = JSON.parse(text) } catch { throw corrupt(`${basename(path)} is not valid JSON`) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw corrupt(`${basename(path)} is not a JSON object`)
  return value
}

const reported = new Set()

/** For readers that do not own the file: never touches it, and returns null when it cannot be used. */
export async function peekJson(path) {
  try { return await readJson(path) }
  catch (error) {
    // Pollers read every few seconds: say it once.
    if (!reported.has(path)) {
      reported.add(path)
      console.error(`Crew: ${error.code === 'corrupt_state' ? error.message : `cannot read ${basename(path)} (${error.code})`}; the file is left in place`)
    }
    return null
  }
}

/**
 * Only for the owner of the file (mutex held or job claimed): without that, the file moved aside could be a good one that a
 * writer has just put there. A damaged file is renamed after `aside` and reads as missing; `onKept` receives the new path.
 */
export async function takeJson(path, {aside = path, onKept} = {}) {
  try { return await readJson(path) }
  catch (error) {
    if (error.code !== 'corrupt_state') throw error
    const kept = `${aside}.bad-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 4)}`
    await mkdir(dirname(kept), {recursive:true, mode:0o700})
    await rename(path, kept)
    console.error(`Crew: ${error.message}; kept as ${basename(kept)}`)
    onKept?.(kept)
    return null
  }
}
