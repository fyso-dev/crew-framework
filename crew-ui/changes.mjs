import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export function trackCrewChanges(root) {
  let previous
  let changes = []
  async function scan(path, relative, snapshot, depth) {
    if (depth > 5 || snapshot.size >= 1000) return
    const stat = await lstat(path).catch(() => null)
    if (stat?.isFile()) {
      snapshot.set(relative, [stat.ino, stat.mtimeMs, stat.size].join(':'))
    } else if (stat?.isDirectory()) {
      for (const name of (await readdir(path).catch(() => [])).sort()) {
        await scan(join(path,name), relative + '/' + name, snapshot, depth + 1)
      }
    }
  }
  return async () => {
    const snapshot = new Map()
    for (const name of ['skills','agents','knowledge','tools']) {
      await scan(join(root,name), '.crew/' + name, snapshot, 0)
    }
    if (previous) {
      for (const [path, stamp] of snapshot) {
        if (previous.get(path) !== stamp) changes.push({path, kind:previous.has(path) ? 'modificado' : 'añadido', time:Date.now()})
      }
      for (const path of previous.keys()) {
        if (!snapshot.has(path)) changes.push({path, kind:'eliminado', time:Date.now()})
      }
      changes = changes.slice(-30)
    }
    previous = snapshot
    return changes
  }
}
