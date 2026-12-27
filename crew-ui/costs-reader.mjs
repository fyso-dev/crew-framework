// The cost report of one project, off the event loop: one computation at a time, shared by concurrent reads and
// kept until the flows, the operator's sessions or their transcripts change.
import { homedir } from 'node:os'
import { Worker } from 'node:worker_threads'

const workerUrl = new URL('./costs-worker.mjs', import.meta.url)

/** Returns read(), which resolves with the report as JSON text. */
export function createCostsReader({state, home = homedir(), timeoutMs = 60000, worker = workerUrl}) {
  let cache, pending
  const compute = () => new Promise((resolve, reject) => {
    const thread = new Worker(worker, {workerData:{crew:state, home, known:cache?.fingerprint ?? null}})
    let settled = false
    const settle = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void thread.terminate()
      if (result) resolve(result)
      else reject(Error('The cost report could not be computed'))
    }
    const timer = setTimeout(settle, timeoutMs)
    thread.once('message', message => settle(message.failed ? null : message))
    thread.once('error', () => settle())
    thread.once('exit', () => settle())
  })
  return function read() {
    return pending ??= compute().then(({fingerprint, body}) => {
      if (body !== undefined) cache = {fingerprint, body}
      return cache.body
    }).finally(() => { pending = undefined })
  }
}
