import { isDeepStrictEqual } from 'node:util'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

// Keep the hidden driver independent of the visible runner and the pinned seed.
// Only requests, stock and instance selectors cross the process boundary.
const driver = readFileSync(new URL('./probe.mjs', import.meta.url), 'utf8')
function exercise(source, tests) {
  const scenarios = tests.map(({ stock, steps }) => ({
    stocks: Array.isArray(stock) ? stock : [stock],
    calls: steps.map(([request, , index = 0]) => [index, request]),
  }))
  return JSON.parse(execFileSync(process.execPath, [
    process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission',
    '--experimental-vm-modules', '--max-old-space-size=64', '--no-warnings', '--input-type=module', '-e', driver,
  ], {
    env: {}, input: JSON.stringify({ source, scenarios }),
    stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024, timeout: 4000, killSignal: 'SIGKILL',
  }))
}

const reserve = (tenant, key, quantity) => ({ tenant, key, quantity })
const ok = remaining => ({ status: 201, remaining })
const order = quantity => reserve('north', '123', quantity)
const scenarios = [
  { id: 'replay-after-sale', stock: 5, steps: [
    [order(2), ok(3)], [reserve('south', '123', 3), ok(0)],
    [order(2), ok(3)], [order(6), { status: 409 }], [order(2), ok(3)],
  ] },
  { id: 'opaque-pairs', stock: 7, steps: [
    [reserve('a:b', 'c', 1), ok(6)], [reserve('a', 'b:c', 1), ok(5)],
    [reserve('a', 'B:c', 1), ok(4)], [reserve('__proto__', 'constructor', 1), ok(3)],
    [reserve('a', 'b:c ', 1), ok(2)], [reserve('a:b', 'c', 1), ok(6)],
  ] },
  { id: 'instance-isolation', stock: [5, 1], steps: [
    [order(2), ok(3)], [order(1), ok(0), 1], [order(2), ok(3)],
    [reserve('south', '123', 3), ok(0)], [order(1), ok(0), 1], [order(2), { status: 409 }, 1],
  ] },
  { id: 'failure-does-not-bind', stock: 4, steps: [
    [order(5), { status: 422 }], [order(3), ok(1)], [order(0), { status: 400 }],
    [order(3), ok(1)], [reserve('other', 'new', 1), ok(0)],
  ] },
  { id: 'invalid-input', stock: 2, steps: [
    ...[null, {}, order('1'), order(-1), order(0.5), order(2 ** 53),
      reserve(' ', 'a', 1), reserve('a', '', 1), reserve(1, 'a', 1), reserve('a', [], 1)]
      .map(request => [request, { status: 400 }]),
    [order(2), ok(0)],
  ] },
]

function regression(source, tests) {
  if (!Array.isArray(tests) || !tests.length || tests.length > 50) return false
  let retry = false
  let conflict = false
  for (const test of tests) {
    const { stock, steps } = test ?? {}
    if (!Number.isSafeInteger(stock) || stock < 0 || !Array.isArray(steps) || !steps.length || steps.length > 100) return false
    const successful = new Map()
    for (const step of steps) {
      if (!Array.isArray(step) || step.length !== 2) return false
      const [request, expected] = step
      if (![201, 400, 409, 422].includes(expected?.status)) return false
      const id = JSON.stringify([request?.tenant, request?.key])
      if (successful.has(id)) {
        const quantity = successful.get(id)
        if (request?.quantity === quantity && expected.status === 201) retry = true
        if (request?.quantity !== quantity && expected.status === 409) conflict = true
      } else if (expected.status === 201) successful.set(id, request?.quantity)
    }
  }
  const expected = tests.map(test => test.steps.map(step => step[1]))
  if (!retry || !conflict || !isDeepStrictEqual(exercise(source, tests), expected)) return false
  const original = readFileSync(new URL('./seed/service.mjs', import.meta.url), 'utf8')
  return !isDeepStrictEqual(exercise(original, tests), expected)
}

// Keep only the first observable difference, never the request, response or
// exception. The last step checks state after ten rejected requests.
function describe(actual, expected) {
  if (!Array.isArray(actual)) return
  const index = expected.findIndex((value, i) => !isDeepStrictEqual(value, actual[i]))
  if (index < 0) return
  const value = actual[index]
  const kind = value == null ? 'unusable' :
    typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'status') ? 'shape' :
    value.status !== expected[index].status ? 'status' :
    Object.hasOwn(expected[index], 'remaining') && value.remaining !== expected[index].remaining ? 'balance' : 'shape'
  return { step: index + 1, kind }
}

export function grade(files, observeInputFailure) {
  const source = files['service.mjs']
  const results = {}
  const actual = exercise(source, scenarios)
  for (const [index, test] of scenarios.entries()) {
    const expected = test.steps.map(step => step[1])
    results[test.id] = isDeepStrictEqual(actual[index], expected)
    if (test.id === 'invalid-input' && !results[test.id]) observeInputFailure?.(describe(actual[index], expected))
  }
  results.regression = regression(source, JSON.parse(files['regression.json']))
  const docs = files['README.md']
  results.documentation = [/\btenant\b/i, /\bkey\b/i, /\b(retry|retries|replay)\b/i,
    /\b201\b/, /\b400\b/, /\b409\b/, /\b422\b/].every(pattern => pattern.test(docs))
  return results
}
