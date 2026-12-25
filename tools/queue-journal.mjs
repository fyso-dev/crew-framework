import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openStateLog, readStateFile } from './state-root.mjs'
import { hash, validId } from './queue-check.mjs'

export function records(file) {
  const stat = lstatSync(file,{throwIfNoEntry:false})
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Invalid journal file')
  const rows = (readStateFile(file,{optional:true}) ?? '').split('\n').filter(s => s.trim()).map(JSON.parse)
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw Error('Invalid record')
  return rows
}

export function append(file, record) {
  const fd = openStateLog(file)
  try {
    writeFileSync(fd, '\n' + JSON.stringify(record) + '\n')
    fsyncSync(fd)
  } finally { closeSync(fd) }
}

// The lock holder publishes each event and then its cursor, before starting
// the next operation. One extra linked event is a recoverable interrupted
// publish. A shorter, still parseable prefix must never redispatch a worker.
export function journal(history, name) {
  if (!validId(name)) throw Error('Invalid journal name')
  return linkedLog(history,name + '.events',name)
}

// Keep safety decisions outside task history and every queue's namespace.
export function quarantineJournal(history) {
  return linkedLog(history,'lessons.quarantine','lessons.quarantine')
}

function linkedLog(history,stem,name) {
  const path = join(history,stem + '.jsonl')
  const cursorPath = join(history,stem + '.head')
  const raw = readStateFile(cursorPath,{optional:true})
  const cursor = raw === null ? null : JSON.parse(raw)
  const events = records(path)
  if (raw !== null && cursor === null) throw Error('Invalid journal cursor')
  let head = verifyJournal(name,events,cursor)

  function seal() {
    const temporary = join(history,'.' + randomUUID() + '.tmp')
    writeFileSync(temporary,JSON.stringify({count:events.length,head}) + '\n',{flag:'wx',mode:0o600,flush:true})
    try { renameSync(temporary,cursorPath) } catch (error) { unlinkSync(temporary); throw error }
  }
  let pending = cursor?.count !== events.length
  return {events,
    save(event) {
      if (pending) { seal(); pending = false }
      event.previous = head
      append(path,event)
      events.push(event)
      head = hash(head + JSON.stringify(event))
      seal()
    },
  }
}

// Replay a bounded, read-only copy without opening the journal for writes.
export function verifyJournal(name,events,cursor) {
  const mismatch = () => { throw Error('Invalid journal cursor') }
  if (cursor !== null && (!Number.isSafeInteger(cursor?.count) || cursor.count < 0 ||
      cursor.count > events.length || events.length - cursor.count > 1)) mismatch()
  let head = hash(name), linked = false
  if (cursor?.count === 0 && cursor.head !== head) mismatch()
  for (const [index,event] of events.entries()) {
    // Old journals acquired a cursor only on their first subsequent append.
    if (event.previous !== undefined) linked = true
    if ((linked || (cursor && index >= cursor.count)) && (!cursor || event.previous !== head)) mismatch()
    head = hash(head + JSON.stringify(event))
    if (index + 1 === cursor?.count && cursor.head !== head) mismatch()
  }
  return head
}
