import assert from 'node:assert/strict'
import test from 'node:test'
import { checkOutputCollector } from '../src/check-output.js'

const token = 'ghp_' + 'a1B2'.repeat(8)
const marker = (edge) => '-----' + edge + ' PRIVATE KEY-----'

test('keeps an early failure name and a bounded tail of each stream', () => {
  const collector = checkOutputCollector()
  collector.add('out', 'not ok 1 - keeps')
  collector.add('out', ' the total\nnot ok 2 - later # TODO\n✖ failing tests:\n')
  collector.add('out', 'noise\n'.repeat(5000))
  collector.add('err', 'x'.repeat(100_000) + '\n\x1b[31mFAIL\x1b[0m src/a.test.js\nboom\n')
  const { failures, outputTail } = collector.result(['out', 'err'])
  assert.deepEqual(failures, ['not ok 1 - keeps the total', 'FAIL src/a.test.js'])
  assert.ok(outputTail.length <= 1500)
  assert.match(outputTail, /noise\nFAIL src\/a\.test\.js\nboom$/)
})

test('limits how many lines it keeps and how long they are', () => {
  const collector = checkOutputCollector()
  for (let n = 0; n < 30; n++) collector.add('out', 'not ok ' + n + ' - ' + 'y'.repeat(500) + '\n')
  const { failures } = collector.result(['out'])
  assert.equal(failures.length, 4)
  assert.ok(failures.every(line => line.length === 200))
})

test('hides secrets, including a private key or a line that was cut', () => {
  const body = 'K3yBody'.repeat(6)
  const collector = checkOutputCollector()
  collector.add('out', '✖ sends ' + token + '\n' + marker('BEGIN') + '\nFAIL ' + body + '\n' + marker('END') + '\n')
  // The BEGIN line of this key is far enough back to fall outside the window.
  collector.add('err', marker('BEGIN') + '\n' + (body + '\n').repeat(600) + marker('END') + '\nlast ' + token + '\n')
  const result = collector.result(['out', 'err'])
  assert.deepEqual(result.failures, ['✖ sends [oculto]'])
  assert.doesNotMatch(JSON.stringify(result), /K3yBody|ghp_a1B2/)

  // A key that never ends, longer than the window.
  const unterminated = checkOutputCollector()
  unterminated.add('out', marker('BEGIN') + '\n' + (body + '\n').repeat(600))
  assert.deepEqual(unterminated.result(['out']), { outputTail: '[oculto]' })

  const clipped = checkOutputCollector()
  clipped.add('out', 'z'.repeat(20_000) + token)
  assert.deepEqual(clipped.result(['out']), {})
})
