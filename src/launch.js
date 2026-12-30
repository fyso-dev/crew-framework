import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

// The command outlives the server that starts it, which waits only for its admission.
export function launch(args, { cwd, input }) {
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
    child.once('close', () => settle(reject, new Error('Crew terminó sin iniciar la tarea. Revisá su estado.')))
    child.stdin.end(input)
  })
}
