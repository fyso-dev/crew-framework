import { isDeepStrictEqual } from 'node:util'

// Fixed input for a repair, independent of the reference solution and grader.
// This first version is deliberately wrong. It is never presented as model output.
export const control = Object.freeze({
  'service.mjs': `export function createInventory(stock) {
  const ledger = new Map()
  return request => {
    const { tenant, key, quantity } = request ?? {}
    if (typeof tenant !== 'string' || !tenant.trim() ||
        typeof key !== 'string' || !key.trim() ||
        !Number.isInteger(quantity) || quantity < 1) return { status: 400 }
    const previous = ledger.get(tenant)?.get(key)
    if (previous) {
      if (quantity !== previous.quantity) return { status: 409 }
      return { status: 201, remaining: previous.remaining }
    }
    if (stock < quantity) return { status: 422 }
    stock -= quantity
    if (!ledger.has(tenant)) ledger.set(tenant, new Map())
    ledger.get(tenant).set(key, { quantity, remaining: stock })
    return { status: 201, remaining: stock }
  }
}
`,
  'regression.json': JSON.stringify([{ stock: 3, steps: [
    [{ tenant: 'ab', key: 'x', quantity: 2 }, { status: 201, remaining: 1 }],
    [{ tenant: 'bc', key: 'x', quantity: 1 }, { status: 201, remaining: 0 }],
    [{ tenant: 'ab', key: 'x', quantity: 2 }, { status: 201, remaining: 1 }],
    [{ tenant: 'ab', key: 'x', quantity: 3 }, { status: 409 }],
    [{ tenant: 'bc', key: 'y', quantity: 1 }, { status: 422 }],
    [{ tenant: 'bc', key: 'y', quantity: -1 }, { status: 400 }],
  ] }]) + '\n',
  'README.md': `# Inventory reservations

Call createInventory(stock) to get a reserve function. Pass a nonblank tenant
and key and a positive safe integer quantity. A reservation returns status
201 with remaining stock. A retry with the same tenant, key and quantity
replays the original result. Changing the quantity returns 409. Invalid
requests return 400 and insufficient stock returns 422. Failures preserve
the stock and do not bind a key. Run node verify.mjs to test.
`,
})

// Only this finding may cross the boundary. Never forward grader diagnostics,
// request values, expected results, candidate-supplied text or exceptions.
export const finding = Object.freeze({
  path: 'service.mjs', line: null,
  message: 'An out-of-range quantity produced the wrong status. Reject invalid quantities without changing state.',
})

export function rejectedControl(checks, detail) {
  const expected = ['replay-after-sale', 'opaque-pairs', 'instance-isolation', 'failure-does-not-bind',
    'invalid-input', 'regression', 'documentation']
  return isDeepStrictEqual(checks, Object.fromEntries(expected.map(key => [key, key !== 'invalid-input']))) &&
    isDeepStrictEqual(detail, { step: 6, kind: 'status' })
}
