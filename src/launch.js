import { fork } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

// The command outlives the server that starts it. It is accepted when it says so
// or when `started` observes its first effect.
export function launch(args, { cwd, input, started }) {
  return new Promise((resolve, reject) => {
    const child = fork(cli, args, { cwd, detached: true, stdio: ['pipe', 'ignore', 'ignore', 'ipc'] })
    let settled = false
    const settle = (action, value) => {
      if (settled) return
      settled = true
      if (child.connected) child.disconnect()
      child.unref()
      action(value)
    }
    child.stdin.on('error', () => {})
    child.once('message', ({ accepted, error }) => accepted ? settle(resolve) : settle(reject, new Error(error)))
    child.once('error', () => settle(reject, new Error('No se pudo iniciar Crew')))
    child.once('close', () => started?.() ? settle(resolve) : settle(reject, new Error('Crew terminó sin iniciar la tarea. Revisá su estado.')))
    child.stdin.end(input)
    const poll = async () => {
      while (!settled) {
        if (started()) return settle(resolve)
        await delay(100)
      }
    }
    if (started) poll().catch(error => settle(reject, error))
  })
}
