import assert from 'node:assert/strict'
import { summarizeRuns } from './solution.mjs'

let checks = 0

function check(rows, expected) {
  assert.deepEqual(summarizeRuns(rows), expected)
  checks += 1
}

check(undefined, { pending: 0, running: 0, done: 0 })
check({ state: 'queued' }, { pending: 0, running: 0, done: 0 })
check([], { pending: 0, running: 0, done: 0 })
check([
  null,
  8,
  'running',
  {},
  { state: null },
  { state: 'queued ' },
  { state: 'RUNNING' },
  { state: 'pending' },
  { state: 'done' },
  { state: 'constructor' },
  { state: '__proto__' }
], { pending: 0, running: 0, done: 0 })
check([{ state: 'cancelled' }], { pending: 0, running: 0, done: 1 })

const queued = { state: 'queued' }
check([
  queued,
  { state: 'running' },
  { state: 'succeeded' },
  { state: 'failed' },
  { state: 'unrecognized' },
  { state: 'cancelled' },
  queued
], { pending: 2, running: 1, done: 3 })
check([{ state: 'running' }, { state: 'running' }], { pending: 0, running: 2, done: 0 })

console.log(`PASS ${checks}`)
