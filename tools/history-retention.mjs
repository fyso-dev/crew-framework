// Bounds .crew/history/tasks.jsonl, keeping what Crew still reads to decide. See docs/scheduled-tasks.md.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, realpathSync,
  renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { runLockedEvolution } from './evolution.mjs'
import { openStateLog, stateDirectory } from './state-root.mjs'

const newline = 10

// One entry per non-blank line, with its original bytes. Null when any line is not a JSON object.
function parse(snapshot) {
  const entries = []
  for (let start = 0; start < snapshot.length;) {
    const found = snapshot.indexOf(newline,start)
    const end = found === -1 ? snapshot.length : found
    const raw = snapshot.subarray(start,end)
    const text = raw.toString('utf8')
    start = end + 1
    if (!text.trim()) continue
    let record
    try { record = JSON.parse(text) } catch { return null }
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null
    entries.push({record, raw, size:raw.length + 1})
  }
  return entries
}

// Records that a later decision may read again.
function protectedEntries(entries) {
  const kept = new Set()
  const turns = new Map()
  for (const entry of entries) {
    const {queue, lesson, evolution} = entry.record
    if (queue || (typeof lesson === 'string' ? lesson.trim() : lesson && Object.keys(lesson).length)) kept.add(entry)
    if (!evolution) continue
    if (entry.record.status !== 'blocked') kept.add(entry)
    const goal = JSON.stringify([evolution.session,evolution.goal])
    turns.set(goal,[...(turns.get(goal) ?? []).slice(-1), entry])
  }
  for (const recent of turns.values()) for (const entry of recent) kept.add(entry)
  return kept
}

/** The entries to keep and to remove, in their order: the protected ones, then the newest of the rest. */
export function selectRecords(entries, limit) {
  const byId = new Map(entries.map(entry => [entry.record.id,entry]))
  const kept = new Set()
  let size = 0
  // An entry and every record it reuses that is not kept yet.
  const closure = first => {
    const found = new Set(), pending = [first]
    while (pending.length) {
      const entry = pending.pop()
      if (!entry || kept.has(entry) || found.has(entry)) continue
      found.add(entry)
      const {reuses} = entry.record
      if (Array.isArray(reuses)) for (const id of reuses) pending.push(byId.get(id))
    }
    return found
  }
  const keep = found => { for (const entry of found) { kept.add(entry); size += entry.size } }
  for (const entry of protectedEntries(entries)) keep(closure(entry))
  for (const entry of entries.toReversed()) {
    const found = closure(entry)
    let added = 0
    for (const item of found) added += item.size
    if (size + added > limit / 2) break
    keep(found)
  }
  return {kept:entries.filter(entry => kept.has(entry)), removed:entries.filter(entry => !kept.has(entry)), size}
}

const bytes = entries => Buffer.concat(entries.flatMap(entry => [entry.raw, Buffer.from('\n')]))

function syncDirectory(path) {
  const fd = openSync(path,constants.O_RDONLY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

// Private, complete and on disk before it takes the name.
function replace(directory, path, content, check = () => true) {
  const temporary = join(directory,'.tasks-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temporary,content,{flag:'wx',mode:0o600,flush:true})
    if (!check()) return false
    renameSync(temporary,path)
    syncDirectory(directory)
    return true
  } finally { rmSync(temporary,{force:true}) }
}

function readFrom(fd, offset) {
  const content = Buffer.alloc(Math.max(0,fstatSync(fd).size - offset))
  let length = 0
  while (length < content.length) {
    const read = readSync(fd,content,length,content.length - length,offset + length)
    if (!read) break
    length += read
  }
  return content.subarray(0,length)
}

function append(path, content) {
  if (!content.length) return
  const fd = openStateLog(path)
  try {
    writeFileSync(fd,content)
    fsyncSync(fd)
  } finally { closeSync(fd) }
}

// The same entries, each one after the records it reuses.
function inReuseOrder(entries) {
  const byId = new Map(entries.map(entry => [entry.record.id,entry]))
  const placed = new Set(), ordered = []
  const place = entry => {
    if (!entry || placed.has(entry)) return
    placed.add(entry)
    const {reuses} = entry.record
    if (Array.isArray(reuses)) for (const id of reuses) place(byId.get(id))
    ordered.push(entry)
  }
  entries.forEach(place)
  return ordered
}

// Runs use on the ledger as it is now, with its descriptor open. False when it is not a private regular file.
async function withLedger(path, use) {
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1) return false
    return await use({fd, opened, snapshot:readFileSync(fd)})
  } finally { closeSync(fd) }
}

/**
 * Puts content in the place of the ledger read by withLedger, then copies over what still reaches the old file.
 * Returns the number of bytes copied, or null when the ledger was replaced by someone else and nothing changed.
 */
async function swap(directory, path, {fd, opened, snapshot}, content, settleMs) {
  const unchanged = () => {
    const current = lstatSync(path,{throwIfNoEntry:false})
    return current?.ino === opened.ino && current.dev === opened.dev
  }
  if (!replace(directory,path,content,unchanged)) return null
  let offset = snapshot.length
  // Whole lines first, so that a line still being written is not split by another writer.
  const late = readFrom(fd,offset)
  const whole = late.subarray(0,late.lastIndexOf(newline) + 1)
  append(path,whole)
  offset += whole.length
  await delay(settleMs)
  const rest = readFrom(fd,offset)
  append(path,rest)
  return whole.length + rest.length
}

// A copied line can land after a record, appended to the new file, that reuses it. Readers reject that order.
const restoreReuseOrder = (directory, path, settleMs) => withLedger(path, async ledger => {
  const entries = parse(ledger.snapshot)
  if (!entries) return
  const ordered = inReuseOrder(entries)
  if (ordered.some((entry, index) => entry !== entries[index])) {
    await swap(directory,path,ledger,bytes(ordered),settleMs)
  }
})

/**
 * Moves old records to tasks.jsonl.1 once the ledger reaches the limit. The caller holds the evolution lock.
 * Agents may append by hand without it, so what reaches the old file afterwards is copied to the new one.
 */
export async function compactHistory(root, limit, {afterSnapshot, settleMs = 250} = {}) {
  const directory = stateDirectory(join(root,'.crew','history'))
  const path = join(directory,'tasks.jsonl')
  const linked = lstatSync(path,{throwIfNoEntry:false})
  if (!linked?.isFile() || linked.nlink !== 1 || linked.size < limit) return false
  return withLedger(path, async ledger => {
    const entries = parse(ledger.snapshot)
    if (!entries) return false
    const {kept, removed, size} = selectRecords(entries,limit)
    if (!removed.length) return false
    const segment = bytes(removed)
    // Protected records alone keep it over the limit: wait for enough to move, or each pass would replace .1.
    if (size >= limit && segment.length < limit / 4) return false
    await afterSnapshot?.()
    replace(directory,path + '.1',segment)
    const copied = await swap(directory,path,ledger,bytes(kept),settleMs)
    if (copied === null) return false
    if (copied) await restoreReuseOrder(directory,path,settleMs)
    return true
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2)
  if (args[0] === '--locked-evolve') await compactHistory(args[1],Number(args[2]))
  else process.exitCode = runLockedEvolution(args[0],process.argv[1],args)
}
