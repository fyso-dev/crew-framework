import assert from 'node:assert/strict'
import { fromCandidate } from '../../lib/check.mjs'

const { resolveWorkflow } = await fromCandidate('src/workflow.js')
for (const criteria of [['x'], ['app.txt contains implemented']]) {
  for (const mode of [undefined, 'auto', 'supervised']) {
    for (const worker of [undefined, {}, { provider: 'claude' }, { model: 'gpt-6.2-sol' }]) {
      assert.equal(resolveWorkflow({ criteria, mode, worker }).maxAttempts, 3)
    }
  }
}
for (const maxAttempts of [1, 2, 3, 4, 5]) {
  assert.equal(resolveWorkflow({ criteria: ['x'], maxAttempts }).maxAttempts, maxAttempts)
}
for (const maxAttempts of [0, 6, 1.5, '3', null]) {
  assert.throws(() => resolveWorkflow({ criteria: ['x'], maxAttempts }))
}
