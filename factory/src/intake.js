import { readFileSync } from 'node:fs'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { readInbox } from './inbox.js'
import { commit, refreshQueueStatus, runQueue } from './queue.js'

export async function runInbox(options, path, once) {
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error('Inbox: ' + (error instanceof SyntaxError ? 'JSON de configuración inválido' : error.message))
  }

  return pollInbox(signal => runInboxPass(options, config, signal), once)
}

export async function runInboxPass(options, config, signal, pinnedBase, selection) {
  if (signal.aborted) return
  const inspectedBase = config?.task?.scope ? pinnedBase?.sha ?? commit(options.root, 'HEAD') : undefined
  const entries = readInbox(options.root, config, inspectedBase, selection)
  await nextTurn()
  if (signal.aborted) return
  if (entries.length) {
    const failed = await runQueue(options, { tasks: entries, base: pinnedBase?.ref }, {
      once: true, signal, retainEntries: true, pinnedBase, inspectedBase,
      // A selected issue is a one-shot trigger: its result must surface a failed native run.
      reportFailure: selection?.issueNumber !== undefined,
    })
    if (!signal.aborted) {
      console.log('Inbox: cola procesada. Las revisiones ya registradas no se repiten.')
    }
    return failed
  }
  await refreshQueueStatus(options, { allowMissing: true })
  console.log('Inbox: sin issues elegibles.')
}

export async function pollInbox(pass, once) {
  const stop = new AbortController()
  const onSignal = () => stop.abort()
  const signals = ['SIGINT', 'SIGTERM']
  for (const signal of signals) process.on(signal, onSignal)
  try {
    while (!stop.signal.aborted) {
      const result = await pass(stop.signal)
      if (once || stop.signal.aborted) return result
      await delay(60_000, undefined, { signal: stop.signal }).catch(error => {
        if (error.name !== 'AbortError') throw error
      })
    }
  } finally {
    for (const signal of signals) process.off(signal, onSignal)
  }
}
