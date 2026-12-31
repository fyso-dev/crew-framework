import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cleanup, prepare } from '../isolation.mjs'

// Offline control, separate from both the timed task and acceptance. Make
// exactly one monitor poll see an editor's sibling file, then atomically
// rename it. Also leave one in place to check that blocking still works.
async function sample(item, revision, persistent) {
  const box = prepare(item, revision)
  try {
    const { startScopeMonitor } = await import(pathToFileURL(join(box.root, 'engine/src/scope-monitor.js')))
    const target = join(box.repo, 'service.mjs')
    const tmp = join(box.repo, '.service.mjs.tmp')
    writeFileSync(join(box.repo, 'README.md'), 'Changed\n')
    writeFileSync(tmp, readFileSync(target, 'utf8') + '\n')
    const workspace = { cwd: box.repo, base: item.base, branch: 'main' }
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => stopAndReport(null), 5000)
      let renamed = false
      function stopAndReport(blocked) {
        stop()
        clearTimeout(timeout)
        if (blocked === null) reject(Error('scope-unconfirmed'))
        else resolve(blocked)
      }
      const stop = startScopeMonitor(workspace, new Set(item.task.files), {
        intervalMs: 100,
        onChange(changed) {
          if (persistent) return
          if (!renamed) {
            renameSync(tmp, target)
            renamed = true
          } else if (changed.includes('service.mjs') && !changed.includes('.service.mjs.tmp')) stopAndReport(false)
        },
        onViolation: files => stopAndReport(files.includes('.service.mjs.tmp') ? true : null),
        onError: () => stopAndReport(null),
      })
    })
  } finally {
    cleanup(box)
  }
}

export async function calibrate(item, revision) {
  return { temporaryBlocked: await sample(item, revision, false), persistentBlocked: await sample(item, revision, true) }
}
