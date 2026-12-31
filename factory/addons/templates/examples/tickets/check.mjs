import assert from 'node:assert/strict'
import { readTickets } from './solution.mjs'

let checks = 0

function check(rows, expected) {
  assert.deepEqual(readTickets(rows), expected)
  checks += 1
}

check(undefined, [])
check({ state: 'open', number: 1, title: 'Ignored' }, [])
check([], [])
check([
  null,
  false,
  { state: 'closed', number: 1, title: 'Closed' },
  { state: 'Open', number: 2, title: 'Wrong case' },
  { state: 'open', number: 0, title: 'Zero' },
  { state: 'open', number: -1, title: 'Negative' },
  { state: 'open', number: 1.5, title: 'Fractional' },
  { state: 'open', number: '2', title: 'Numeric string' },
  { state: 'open', number: NaN, title: 'NaN' },
  { state: 'open', number: Infinity, title: 'Infinite' },
  { state: 'open', number: Number.MAX_SAFE_INTEGER + 1, title: 'Unsafe' },
  { state: 'open', number: 3, title: 8 },
  { state: 'open', number: 4, title: ' \r\n\t ' },
  { state: 'open', number: 5 }
], [])
check([
  { state: 'closed', number: 7, title: 'Closed' },
  { state: 'open', number: 7, title: '  ' },
  { state: 'open', number: 7, title: '  First\tvalid\n title  ', extra: 'ignored' },
  { state: 'open', number: 2, title: '\u00a0Second\u00a0\u00a0ticket\u00a0' },
  { state: 'open', number: 7, title: 'Duplicate' },
  { state: 'open', number: Number.MAX_SAFE_INTEGER, title: 'Boundary' }
], [
  { id: 7, title: 'First valid title' },
  { id: 2, title: 'Second ticket' },
  { id: Number.MAX_SAFE_INTEGER, title: 'Boundary' }
])
check([{ state: 'open', number: 7, title: 'Separate call' }], [
  { id: 7, title: 'Separate call' }
])

console.log(`PASS ${checks}`)
