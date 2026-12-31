// The plan file is written by an agent: neither its path nor its content is trusted. An approval binds to the
// exact bytes the person saw, and Crew keeps its own record and copy of them outside the task root.
import {createHash, randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, mkdir, open, readdir, realpath, rename, rm, writeFile} from 'node:fs/promises'
import {basename, dirname, isAbsolute, join, posix} from 'node:path'
import {identityPattern, writeJson} from './operator.mjs'

const maxPlan = 262144
const maxHistory = 4194304
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
// Fatal, keeping a byte order mark: the text shown encodes back to exactly the bytes that were hashed.
const utf8 = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true})
// Also bidirectional and invisible characters: the person would read something else than what gets published.
const control = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/
const apostrophes = /(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}])/gu
const recordFields = ['task', 'attemptId', 'sha256', 'at', 'by']

const refuse = message => { throw Object.assign(Error(message), {status:409}) }
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// One component at a time, so a symlink anywhere below the root is refused before anything is opened.
async function locate(root, path, {create = false, mode} = {}) {
  if (typeof path !== 'string' || isAbsolute(path) || path.includes('\0')) refuse('Unsafe plan path')
  const parts = path.split('/').filter(part => part && part !== '.')
  if (!parts.length || parts.includes('..') || await realpath(root) !== root) refuse('Unsafe plan path')
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    if (create) await mkdir(current, {mode}).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(current)).isDirectory()) refuse('Unsafe plan path')
  }
  return join(current, parts.at(-1))
}

async function readRegular(file, max = maxPlan) {
  const handle = await open(file, readFlags).catch(error => {
    if (error.code === 'ELOOP') refuse('Unsafe plan path')
    throw error
  })
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > max) refuse('Invalid plan file')
    // Bounded by the buffer, not by stat: the file may grow while it is read.
    const data = Buffer.alloc(max + 1)
    let length = 0, bytesRead
    do {
      ({bytesRead} = await handle.read(data, length, data.length - length, length))
      length += bytesRead
    } while (bytesRead && length < data.length)
    if (length > max) refuse('Invalid plan file')
    return {bytes:data.subarray(0, length), info}
  } finally { await handle.close() }
}

async function planBytes(root, path, max) {
  const file = await locate(root, path)
  const {bytes, info} = await readRegular(file, max)
  // A second name could expose a file from outside the root; a parent swapped after the walk would too.
  if (info.nlink !== 1 || await realpath(file) !== file) refuse('Unsafe plan path')
  return bytes
}

// Not a regular expression: a trailing-space pattern is quadratic on a padded line, and the agent writes the line.
function unpad(value) {
  let start = 0, end = value.length
  while (value[start] === ' ' || value[start] === '\t') start++
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--
  return value.slice(start, end)
}

const balanced = value => {
  let open = 0
  for (const char of value) {
    if (char === '[') open++
    else if (char === ']' && !open--) return false
  }
  return !open
}

// The text a value stands for. A quote or bracket left open means it was meant to be read some other way.
function scalar(value, key) {
  const invalid = () => refuse('Invalid plan header: ' + key)
  // An apostrophe between letters is ordinary text and pairs with nothing.
  const plain = value.replace(apostrophes, '')
  const opening = /^["']/.exec(value)?.[0]
  if (opening) {
    if (value.length < 2 || !value.endsWith(opening) || plain.slice(1, -1).includes(opening)) invalid()
    return value.slice(1, -1)
  }
  const closing = /["']$/.exec(value)?.[0]
  if (closing && plain.split(closing).length % 2 === 0 || !balanced(value)) invalid()
  return value
}

// Only `key: value` and `[a, b]`. Anything ambiguous is refused rather than shown as something it may not mean.
function parsePlan(text) {
  const issue = {title:'', type:'', labels:[], parent:''}
  const header = /^\ufeff?---\r?\n((?:(?!---\r?(?:\n|$))[^\n]*\n)*)---\r?(?:\n|$)/.exec(text)
  if (!header) return {issue, body:text}
  const seen = new Set()
  let last
  for (const line of header[1].split(/\r?\n/)) {
    // `- item` lines under a known key are a block list, which would silently read as no value.
    if (last && /^[ \t]*-/.test(line)) refuse('Invalid plan header: ' + last)
    const entry = /^(title|type|labels|parent):(.*)$/s.exec(line)
    if (!entry) {
      if (/^[^ \t#][^:]*:/.test(line)) last = undefined
      continue
    }
    const [, key, raw] = entry
    last = key
    const value = unpad(raw)
    if (control.test(value) || seen.has(key)) refuse('Invalid plan header: ' + key)
    seen.add(key)
    const list = /^\[(.*)\]$/.exec(value)
    if (key === 'labels') {
      if (value && !list) refuse('Invalid plan header: labels must be a [a, b] list')
      issue.labels = (list?.[1] ?? '').split(',').map(item => {
        const label = item.trim()
        // Unquoted, a bracket here is a nested or unfinished list, not part of a label.
        if (!/^["']/.test(label) && /[[\]]/.test(label)) refuse('Invalid plan header: ' + key)
        return scalar(label, key)
      }).filter(Boolean)
    } else {
      if (list) refuse('Invalid plan header: ' + key)
      issue[key] = scalar(value, key)
    }
  }
  return {issue, body:text.slice(header[0].length)}
}

export async function readPlan({root, path}) {
  const bytes = await planBytes(root, path)
  let text
  try { text = utf8.decode(bytes) } catch { refuse('Invalid plan file') }
  return {text, sha256:digest(bytes), ...parsePlan(text)}
}

/** Required entries are header fields, or `labels:<pattern>` for exactly one matching label. */
export function missingFields(issue, required) {
  return required.filter(rule => {
    const at = rule.indexOf(':')
    if (at < 0) return !(Object.hasOwn(issue, rule) && issue[rule].length)
    const field = rule.slice(0, at)
    const pattern = RegExp('^' + rule.slice(at + 1).split('*')
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
    const values = Object.hasOwn(issue, field) ? [issue[field]].flat() : []
    return new Set(values.filter(value => pattern.test(value))).size !== 1
  })
}

const folder = (state, task) => join(state, 'approvals', 'plans', task)
const copyPath = (state, task, sha256) => join(folder(state, task), sha256 + '.md')
const historyPath = (state, task) => join(folder(state, task), 'approvals.json')
const validTask = task => typeof task === 'string' && identityPattern.test(task)

async function history(state, task) {
  try {
    const entries = JSON.parse((await readRegular(historyPath(state, task), maxHistory)).bytes)
    if (!Array.isArray(entries)) refuse('Invalid approval history')
    return entries
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function writeAtomic(file, bytes, mode) {
  const temporary = file + '.' + process.pid + '.' + randomUUID().slice(0, 8)
  try {
    await writeFile(temporary, bytes, {flag:'wx', mode})
    await rename(temporary, file)
  } finally { await rm(temporary, {force:true}) }
}

// A file of Crew's own under a trusted root. Every folder on the way is checked, and renaming replaces whatever holds the
// name, so it never writes through a link.
export async function writePrivateFile({root, path, text}) {
  const file = await locate(root, path, {create:true, mode:0o700})
  if (await realpath(dirname(file)) !== dirname(file)) refuse('Unsafe plan path')
  await writeAtomic(file, Buffer.from(text, 'utf8'), 0o600)
}

/** Its bytes, refused through a link, under a second name or above `max`. */
export const readPrivateFile = ({root, path, max}) => planBytes(root, path, max)

// Crew's own files beside the plan (answers, the recorded conversation), under the same path rules.
export async function writeBesidePlan({root, path, name, text}) {
  if (typeof path !== 'string' || basename(path).toLowerCase() === name.toLowerCase()) refuse('Unsafe plan path')
  const file = await locate(root, posix.join(posix.dirname(path), name), {create:true})
  const current = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (current && !current.isFile() || await realpath(dirname(file)) !== dirname(file)) refuse('Unsafe plan path')
  // Renaming replaces whatever holds the name, so it never writes through a link.
  await writeAtomic(file, Buffer.from(text, 'utf8'), 0o600)
}

/** What writeBesidePlan would refuse for this name, found without writing. Missing directories are not a refusal. */
export async function checkBesidePlan({root, path, name}) {
  const missing = error => { if (error.code !== 'ENOENT') throw error }
  const file = await locate(root, posix.join(posix.dirname(path), name)).catch(missing)
  const current = file && await lstat(file).catch(missing)
  if (current && !current.isFile()) refuse('Unsafe plan path')
}

// Besides the plan itself, what a run leaves there for its own agents to read.
const leftBeside = /^(?:answer-\d+|conversation|issue)\.md$/i

/** Moves the plan of a discarded run into `destination`, so the next run of the task does not read it. Its neighbours go
 *  with it when the task is `alone` in that folder; a shared folder holds other tasks' files under those names.
 *  Nothing is deleted and no link is followed; a plan folder that cannot be used safely is left as it is. */
export async function moveBesidePlan({root, path, alone, destination}) {
  let folder
  try {
    folder = dirname(await locate(root, path))
    if (await realpath(folder) !== folder) return
  } catch (error) {
    if (error.status === 409 || error.code === 'ENOENT' || error.code === 'ENOTDIR') return
    throw error
  }
  const plan = basename(path).toLowerCase()
  for (const name of await readdir(folder)) {
    if (name.toLowerCase() !== plan && !(alone && leftBeside.test(name))) continue
    await mkdir(destination, {recursive:true, mode:0o700})
    // A repeated discard never writes over what an earlier one moved.
    let target = join(destination, name)
    for (let n = 1; await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error }); n++)
      target = join(destination, n + '-' + name)
    await rename(join(folder, name), target)
  }
}

// Caller holds the task claim. `plan` is read again when the person confirms; `shownSha256` is what they saw.
export async function approvePlan({state, task, attemptId, plan, shownSha256, person}) {
  if (!validTask(task) || typeof attemptId !== 'string' || !attemptId) refuse('Invalid plan approval')
  const bytes = Buffer.from(plan.text, 'utf8')
  const sha256 = digest(bytes)
  if (sha256 !== shownSha256 || sha256 !== plan.sha256) refuse('Plan changed')
  const dir = folder(state, task)
  await mkdir(dir, {recursive:true, mode:0o700})
  if (!(await lstat(dir)).isDirectory()) refuse('Invalid approval directory')
  // The copy goes first, so a recorded approval always has one.
  await writeAtomic(copyPath(state, task, sha256), bytes, 0o600)
  const entries = await history(state, task)
  const previous = entries.find(entry => entry.attemptId === attemptId && entry.sha256 === sha256 && entry.person === person)
  if (previous) return previous
  // `person` is the signed-in user of hosted mode, as in the history of flow approvals.
  const record = {task, attemptId, sha256, at:new Date().toISOString(), by:'local-ui', ...(person ? {person} : {})}
  await writeJson(historyPath(state, task), [...entries, record])
  return record
}

// An approval counts only if Crew recorded it and its private copy still holds the approved bytes.
async function approvedBytes(state, approval) {
  if (!validTask(approval?.task) || !/^[a-f0-9]{64}$/.test(approval.sha256) || approval.by !== 'local-ui' ||
      !(await history(state, approval.task)).some(entry => recordFields.every(key => entry[key] === approval[key])))
    refuse('Unverified plan approval')
  const {bytes} = await readRegular(copyPath(state, approval.task, approval.sha256))
  if (digest(bytes) !== approval.sha256) refuse('Approved plan copy changed')
  return bytes
}

const issueCopyPath = (state, task, sha256) => join(folder(state, task), 'issue-' + sha256 + '.md')

// What was published to the issue is kept beside the approval copy, so the file later stages read can be written back.
export async function keepIssueText({state, task, text}) {
  if (!validTask(task)) refuse('Invalid plan approval')
  const bytes = Buffer.from(text, 'utf8')
  const sha256 = digest(bytes)
  await mkdir(folder(state, task), {recursive:true, mode:0o700})
  if (!(await lstat(folder(state, task))).isDirectory()) refuse('Invalid approval directory')
  await writeAtomic(issueCopyPath(state, task, sha256), bytes, 0o600)
  return sha256
}

/** The kept text, or null when its copy is missing or is not the one that was recorded. */
export async function keptIssueText({state, task, sha256}) {
  if (!validTask(task) || !/^[a-f0-9]{64}$/.test(sha256)) return null
  try {
    const {bytes} = await readRegular(issueCopyPath(state, task, sha256), maxHistory)
    return digest(bytes) === sha256 ? utf8.decode(bytes) : null
  } catch (error) {
    if (error.status === 409 || error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

/** The file beside the plan stands in for a lost copy while it still holds the recorded text, which is then kept again.
 *  Null when it does not. */
export async function recoverIssueText({state, task, sha256, root, path}) {
  let bytes
  try { bytes = await planBytes(root, path, maxHistory) } catch (error) {
    if (error.status === 409 || error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
  if (digest(bytes) !== sha256) return null
  const text = utf8.decode(bytes)
  await keepIssueText({state, task, text})
  return text
}

/** False for anything that is not the approved plan; unexpected I/O failures still throw. */
export async function verifyApprovedPlan({state, root, path, approval}) {
  try {
    await approvedBytes(state, approval)
    return digest(await planBytes(root, path)) === approval.sha256
  } catch (error) {
    if (error.status === 409 || error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

export async function restorePlan({state, root, path, approval}) {
  // Read the copy first: nothing in the task root is touched unless it is intact.
  const bytes = await approvedBytes(state, approval)
  const file = await locate(root, path, {create:true})
  const current = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (current && !current.isFile() || await realpath(dirname(file)) !== dirname(file)) refuse('Unsafe plan path')
  // A case-insensitive disk keeps the old spelling when renamed over, and the plan would never verify.
  if (current && await realpath(file) !== file) await rm(file)
  // Renaming replaces whatever holds the name, so it never writes through a link.
  await writeAtomic(file, bytes, 0o644)
  // Success means the next stage will accept the plan, not only that the write did not fail.
  if (!await verifyApprovedPlan({state, root, path, approval})) refuse('Restored plan could not be verified')
}
