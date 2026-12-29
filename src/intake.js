import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { readInbox } from './inbox.js'
import { refreshQueueStatus, runQueue } from './queue.js'

export async function runInbox(options, path, once) {
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error('Inbox: ' + (error instanceof SyntaxError ? 'JSON de configuración inválido' : error.message))
  }

  const stop = new AbortController()
  const onSignal = () => stop.abort()
  const signals = ['SIGINT', 'SIGTERM']
  for (const signal of signals) process.on(signal, onSignal)
  try {
    while (!stop.signal.aborted) {
      const entries = readInbox(options.root, config)
      if (entries.length) {
        await runQueue(options, { tasks: entries }, { once: true, signal: stop.signal, retainEntries: true })
        if (!stop.signal.aborted) {
          console.log('Inbox: cola procesada. Las revisiones ya registradas no se repiten.')
        }
      } else {
        await refreshQueueStatus(options, { allowMissing: true })
        console.log('Inbox: sin issues elegibles.')
      }
      if (once || stop.signal.aborted) break
      await delay(60_000, undefined, { signal: stop.signal }).catch(error => {
        if (error.name !== 'AbortError') throw error
      })
    }
  } finally {
    for (const signal of signals) process.off(signal, onSignal)
  }
}
