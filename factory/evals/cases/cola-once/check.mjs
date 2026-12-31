import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { ok, sandbox } from '../../lib/check.mjs'

const task = { title: 'Actualizar app', files: ['app.txt'], checks: [[process.execPath, '-e', '']] }
const entry = (id, extra, contract = task) => ({ id, revision: 'v1', task: contract, ...extra })
const manifest = {
  tasks: [
    entry('A', { priority: 10 }, { ...task, workflow: { criteria: ['app.txt cambia'] } }),
    entry('B', { dependsOn: ['A'] }),
    entry('C'),
  ],
}

async function using(run) {
  const box = sandbox()
  try {
    await run(box, box.write('queue.json', manifest))
  } finally {
    box.cleanup()
  }
}

await using((box, path) => {
  ok(box.crew(['queue', 'run', path, '--once']))
  const status = ok(box.crew(['queue', 'status']))
  assert.match(status, /^A@v1\b.*awaiting-approval/m)
  assert.match(status, /^B@v1\b.*blocked/m)
  assert.match(status, /^C@v1\b.*review/m)
  assert.match(ok(box.crew(['--help'])), /--once/)
})

await using((box, path) => {
  assert.notEqual(box.crew(['queue', 'run', path, '--twice']).status, 0)
  assert.match(ok(box.crew(['status'])), /Sin ejecuciones/)
})

await using(async (box, path) => {
  const child = box.start(['queue', 'run', path])
  const deadline = Date.now() + 20_000
  while (!/^C@v1\b.*review/m.test(box.crew(['queue', 'status']).stdout)) {
    assert.ok(Date.now() < deadline, 'la cola sin --once no completó C')
    await delay(200)
  }
  await delay(1500)
  assert.equal(child.exitCode, null, 'sin --once la cola debe seguir esperando')
  assert.equal(child.signalCode, null)
})
