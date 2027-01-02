// This owner-configured command runs inside a real local Dagu step. Only the
// matching running attempt can request its operation from the local forge.
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { unixRequest } from './gitea-instance.mjs'

async function run() {
  const { CREW_STATE_ROOT: root, CREW_SESSION: task, CREW_MODEL: model } = process.env
  const stage = process.argv[2]
  if (!root || realpathSync(root) !== realpathSync('.') || model !== 'local' ||
      !/^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(task ?? '') || !['pr', 'acceptance', 'integrate'].includes(stage)) throw Error()
  const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'))
  const { socket } = read('.git/crew-flow-forge.json')
  if (!/^\/tmp\/crew-flow-[a-z0-9]{6}\/forge\.sock$/i.test(socket)) throw Error()
  // The dispatcher records the PID after spawning this command.
  const current = () => read('.crew/flows/' + task + '.json')
  let flow = current()
  const deadline = Date.now() + 15000
  while (flow.status === 'queued' && Date.now() < deadline) {
    await delay(100)
    flow = current()
  }
  if (flow.task !== task || flow.status !== 'running' || flow.steps[flow.step - 1].status !== stage) throw Error()
  const body = JSON.stringify({ stage, task, runId: flow.dagu.runId, attempt: flow.jobId, session: flow.sessionId })
  const result = await unixRequest(socket, '/' + stage, { method: 'POST', body, timeout: 120000,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } })
  if (result.status !== 200) throw Error()
  const { summary, accepted } = JSON.parse(result.payload)
  if (typeof summary !== 'string' || /[\n\r]/.test(summary) || summary.length > 512) throw Error()
  console.log(summary)
  if (accepted !== true) process.exitCode = 1
}

run().catch(() => {
  console.error('La etapa local no pudo confirmar la operación con la forja de esta corrida.')
  process.exitCode = 1
})
