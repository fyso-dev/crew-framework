// Incremental JSONL reader: each poll parses only the lines appended since the last one.
const cache = new Map()
const chunkSize = 1024 * 1024
const firstReadLimit = 64 * 1024 * 1024
const lineLimit = 8 * 1024 * 1024

export async function follow(path, file, stat, createState, consume) {
  let entry = cache.get(path)
  if (!entry || entry.ino !== stat.ino || stat.size < entry.offset) {
    const start = Math.max(0, stat.size - firstReadLimit)
    entry = {ino:stat.ino, offset:start, skipFirst:start > 0, partial:start > 0, state:createState(), queue:Promise.resolve()}
    cache.set(path, entry)
  }
  // Serialize concurrent polls of the same file so offsets stay consistent.
  const run = entry.queue.then(() => readAppended(entry, file, stat.size, consume))
  entry.queue = run.catch(() => { /* The caller gets the failure; this only keeps the chain alive. */ })
  await run
  return {state:entry.state, partial:entry.partial}
}

async function readAppended(entry, file, size, consume) {
  let position = entry.offset, pending = [], length = 0
  while (position < size) {
    const chunk = Buffer.alloc(Math.min(chunkSize, size - position))
    const {bytesRead} = await file.read(chunk, 0, chunk.length, position)
    if (!bytesRead) break
    let start = 0
    for (let end = chunk.indexOf(10); end !== -1 && end < bytesRead; end = chunk.indexOf(10, start)) {
      pending.push(chunk.subarray(start, end))
      length += end - start
      if (entry.skipFirst) entry.skipFirst = false
      else if (length <= lineLimit) {
        let row
        try { row = JSON.parse(Buffer.concat(pending).toString('utf8')) } catch { row = null }
        if (row && typeof row === 'object') consume(entry.state, row)
      } else entry.partial = true
      pending = []
      length = 0
      start = end + 1
      entry.offset = position + start
    }
    length += bytesRead - start
    if (length <= lineLimit) pending.push(chunk.subarray(start, bytesRead))
    else pending = []
    position += bytesRead
  }
}

/** Appends to a bounded list, dropping the oldest entries. */
export function keep(list, item, max = 400) {
  list.push(item)
  if (list.length > max) list.splice(0, list.length - max)
  return item
}
