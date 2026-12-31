import assert from 'node:assert/strict'
import { ok, sandbox } from '../../lib/check.mjs'

const box = sandbox()
try {
  const json = () => JSON.parse(ok(box.crew(['status', '--json'])))
  assert.deepEqual(json(), [])
  const run = (id, check) => box.crew(['run', box.write(id + '.json', {
    id, title: 'Actualizar app', files: ['app.txt'], checks: [[process.execPath, '-e', check]],
  })])
  ok(run('uno', ''))
  assert.equal(run('dos', 'process.exit(1)').status, 1)
  const states = Object.fromEntries(json().map(({ id, state }) => [id, state]))
  assert.deepEqual(states, { uno: 'review', dos: 'failed' })
  const text = ok(box.crew(['status']))
  assert.match(text, /uno +review/)
  assert.match(text, /dos +failed/)
  assert.notEqual(box.crew(['status', '--xml']).status, 0)
} finally {
  box.cleanup()
}
