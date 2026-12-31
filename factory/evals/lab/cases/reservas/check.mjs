import { isDeepStrictEqual } from 'node:util'
import { readFileSync } from 'node:fs'
import { exercise } from './seed/exercise.mjs'

// Independent HTTP-level responses. Only requests cross the process boundary.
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
  for (const { stock, steps } of tests) {
    if (!Number.isSafeInteger(stock) || stock < 0 || !steps.length || steps.length > 100) return false
    const successful = new Map()
    for (const [request, expected] of steps) {
      const id = JSON.stringify([request?.tenant, request?.key])
      if (successful.has(id)) {
        const quantity = successful.get(id)
        if (request.quantity === quantity && expected.status === 201) retry = true
        if (request.quantity !== quantity && expected.status === 409) conflict = true
      } else if (expected.status === 201) successful.set(id, request.quantity)
    }
  }
  const expected = tests.map(test => test.steps.map(step => step[1]))
  if (!retry || !conflict || !isDeepStrictEqual(exercise(source, tests), expected)) return false
  const original = readFileSync(new URL('./seed/service.mjs', import.meta.url), 'utf8')
  return !isDeepStrictEqual(exercise(original, tests), expected)
}

export function grade(files) {
  const source = files['service.mjs']
  const results = {}
  const actual = exercise(source, scenarios)
  for (const [index, test] of scenarios.entries()) {
    results[test.id] = isDeepStrictEqual(actual[index], test.steps.map(step => step[1]))
  }
  results.regression = regression(source, JSON.parse(files['regression.json']))
  const docs = files['README.md']
  results.documentation = [/\btenant\b/i, /\bkey\b/i, /\b(retry|retries|replay)\b/i,
    /\b201\b/, /\b400\b/, /\b409\b/, /\b422\b/].every(pattern => pattern.test(docs))
  return results
}
