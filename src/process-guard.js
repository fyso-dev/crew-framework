import { spawn } from 'node:child_process'
import { createServer } from 'node:net'

const socket = process.argv[2]

function stopGroup() {
  process.kill(-process.pid, 'SIGKILL')
}

// Recovery uses the original guard's private socket instead of persisted PIDs.
const server = createServer(connection => {
  connection.end()
  stopGroup()
})
process.on('disconnect', () => stopGroup())
process.on('SIGTERM', () => stopGroup())
process.on('SIGINT', () => stopGroup())
server.on('error', error => process.send?.({ error: error.code }))
server.listen(socket, () => process.send?.({ ready: true }))

process.on('message', ({ action, command, args, withStdin, withStderr }) => {
  if (action === 'stop' || action === 'finish') {
    stopGroup()
    return
  }
  const child = spawn(command, args, {
    stdio: [withStdin ? 'inherit' : 'ignore', 'inherit', withStderr ? 'inherit' : 'ignore'],
  })
  child.on('error', error => process.send?.({ error: error.code }))
  child.on('exit', (code, signal) => process.send?.({ code, signal }))
})
