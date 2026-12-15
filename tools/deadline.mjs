// Keep the deadline and inherited evolution lock alive if the runner exits.
// Only the two fixed executables below can be launched by this private helper.
import { spawn } from 'node:child_process'

const [kind, milliseconds, ...args] = process.argv.slice(2)
const timeout = Number(milliseconds)
if (!['worker','check','design'].includes(kind) || !Number.isInteger(timeout) || timeout < 500 || timeout > 900000) {
  throw Error('Invalid Crew deadline')
}
const child = spawn(kind === 'check' ? process.execPath : 'codex', args, {
  detached:true, stdio:['inherit','pipe','ignore',...(kind === 'design' ? [] : [3])],
})
// Keep watching the process group even if the original reader has gone away.
process.stdout.on('error', () => {
  child.stdout.unpipe()
  child.stdout.resume()
})
child.stdout.pipe(process.stdout)
let expired = false
const timer = setTimeout(() => {
  expired = true
  if (child.pid) {
    try { process.kill(-child.pid,'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}, timeout)
child.on('error', () => { process.exitCode = 125 })
child.on('close', code => {
  clearTimeout(timer)
  // Reserve 124 exclusively for a deadline observed by this process.
  process.exitCode = expired ? 124 : code === 124 || code === null || code < 0 ? 125 : code
})
