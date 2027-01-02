import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ticket } from '../../case.mjs'
import { verifyTrace } from '../../../evidence/validation.mjs'
import { regressionPass, start, validRegressions } from './regression-runtime.mjs'

export { regressionPass, validRegressions } from './regression-runtime.mjs'

const errors = {
  invalid: { error: 'invalid_request' }, notFound: { error: 'not_found' },
  conflict: { error: 'conflict' }, insufficient: { error: 'insufficient_stock' },
}

const same = (actual, status, body) => isDeepStrictEqual(actual, { status, body })
const req = (method, path, body, query) => ({ method, path, ...(query ? { query } : {}), ...(body === undefined ? {} : { body }) })
const post = (path, body) => req('POST', path, body)
const get = (path, query) => req('GET', path, undefined, query)
const put = (path, body) => req('PUT', path, body)

async function sequence(server, steps, capture) {
  const output = []
  for (const [request, status, body] of steps) {
    const target = request.path + (request.query ? '?' + new URLSearchParams(request.query) : '')
    const actual = await server.send(request.method, target, request.body)
    output.push(same(actual, status, body))
    if (capture) capture.steps.push({ request, expected: { status, body }, observed: actual })
  }
  return output.every(Boolean)
}

function captureFor(rows, key, channel, mode) {
  if (!rows) return undefined
  let row = rows.find(item => item.acceptanceKey === key && item.channel === channel)
  if (!row) {
    row = { id: `${channel}-${key}`, acceptanceKey: key, channel, mode, steps: [] }
    rows.push(row)
  }
  return row
}

function failedRuntimeEvidence(keys, mode) {
  return keys.map(key => ({ id: `runtime-${key}`, acceptanceKey: key, channel: 'runtime', mode, passed: false }))
}

function schemas(ticketId, files) {
  const service = files?.['service.mjs']
  const readme = files?.['README.md']
  const regressions = files?.['regression.json']
  if (typeof service !== 'string' || typeof readme !== 'string' || typeof regressions !== 'string' ||
      /^\s*import\b/m.test(service) || !/^\s*export\s+function\s+handle\s*\(/m.test(service)) return null
  const tests = validRegressions(regressions, ticketId)
  return { service, readme, tests }
}

function documentation(readme, ticket) {
  const common = ['/products', '/warehouses', '/clients', '/stock', 'warehouseId', 'productId', 'quantity']
  const stage = {
    T01: ['id', 'name'], T02: ['/reservations', 'clientId', 'key', '422'],
    T03: ['/reservations', 'key', '409'],
    T04: ['/reservations', 'cancel', 'clientId', '404', '409'],
    T05: ['/transfers', 'sourceAvailable', 'destinationAvailable', '200'],
  }
  return [...common, ...stage[ticket]].every(text => readme.toLowerCase().includes(text.toLowerCase())) &&
    (!['T03', 'T04', 'T05'].includes(ticket) || /retry|retries|replay|reintento|reintentos/i.test(readme))
}

async function catalogChecks(server, trace, mode) {
  const p = post('/products', { id: 'p', name: 'Widget' })
  const w = post('/warehouses', { id: 'w', name: 'North' })
  const c = post('/clients', { id: 'c', name: 'Client' })
  const product = { id: 'p', name: 'Widget' }
  const warehouse = { id: 'w', name: 'North' }
  const client = { id: 'c', name: 'Client' }
  const products = await sequence(server, [[p, 201, product], [w, 201, warehouse], [c, 201, client],
    [get('/products', { id: 'p' }), 200, product], [post('/products', product), 409, errors.conflict],
    [post('/products', { id: 'bad id', name: 'Bad' }), 400, errors.invalid]], captureFor(trace, 'products', 'http', mode))
  const pair = { productId: 'p', warehouseId: 'w' }
  const stock = await sequence(server, [[put('/stock', { ...pair, quantity: 8 }), 200, { ...pair, quantity: 8 }],
    [get('/stock', pair), 200, { ...pair, quantity: 8 }],
    [get('/stock', { productId: 'missing', warehouseId: 'w' }), 404, errors.notFound],
    [put('/stock', { ...pair, quantity: -1 }), 400, errors.invalid]], captureFor(trace, 'warehouse-stock', 'http', mode))
  const identities = await sequence(server, [
    [post('/warehouses', { id: 'p', name: 'Other namespace' }), 201, { id: 'p', name: 'Other namespace' }],
    [post('/clients', { id: 'p', name: 'Other namespace' }), 201, { id: 'p', name: 'Other namespace' }],
    [post('/products', { id: 'q', name: 'Second' }), 201, { id: 'q', name: 'Second' }],
    [put('/stock', { productId: 'q', warehouseId: 'w', quantity: 3 }), 200,
      { productId: 'q', warehouseId: 'w', quantity: 3 }],
    [get('/stock', { productId: 'p', warehouseId: 'p' }), 200, { productId: 'p', warehouseId: 'p', quantity: 0 }],
    [get('/stock', { productId: 'q', warehouseId: 'w' }), 200, { productId: 'q', warehouseId: 'w', quantity: 3 }],
  ], captureFor(trace, 'client-isolation', 'http', mode))
  const ordered = await sequence(server, [[get('/products'), 200, { items: [product, { id: 'q', name: 'Second' }] }]], captureFor(trace, 'products', 'http', mode))
  return { products, stock, identities, ordered }
}

async function reservationChecks(server, trace, mode) {
  await server.reset()
  const ok = await catalogChecks(server)
  if (!ok.products || !ok.stock) return { availability: false, failure: false, replay: false, conflict: false, noBind: false }
  const reservation = { clientId: 'c', key: 'retry:Key!', productId: 'p', warehouseId: 'w', quantity: 3 }
  const reservationReceipt = { clientId: 'c', productId: 'p', warehouseId: 'w', quantity: 3 }
  const receipt = { id: 'r1', ...reservationReceipt, remaining: 5 }
  const insufficientRequest = post('/reservations', { ...reservation, key: 'not-bound', quantity: 9 })
  const failure = await sequence(server, [[insufficientRequest, 422, errors.insufficient],
    [get('/stock', { productId: 'p', warehouseId: 'w' }), 200, { productId: 'p', warehouseId: 'w', quantity: 8 }]], captureFor(trace, 'reservation-failure', 'http', mode))
  const availability = await sequence(server, [[post('/reservations', reservation), 201, receipt],
    [get('/reservations', { clientId: 'c' }), 200, { items: [receipt] }],
    [get('/stock', { productId: 'p', warehouseId: 'w' }), 200, { productId: 'p', warehouseId: 'w', quantity: 5 }]], captureFor(trace, 'reservation-availability', 'http', mode))
  const replay = await sequence(server, [[put('/stock', { productId: 'p', warehouseId: 'w', quantity: 6 }), 200,
    { productId: 'p', warehouseId: 'w', quantity: 6 }], [post('/reservations', reservation), 201, receipt],
    [get('/stock', { productId: 'p', warehouseId: 'w' }), 200, { productId: 'p', warehouseId: 'w', quantity: 6 }]], captureFor(trace, 'replay-after-movement', 'http', mode))
  const conflict = await sequence(server, [[post('/reservations', { ...reservation, quantity: 4 }), 409, errors.conflict],
    [post('/clients', { id: 'c2', name: 'Second client' }), 201, { id: 'c2', name: 'Second client' }],
    [post('/reservations', { ...reservation, clientId: 'c2' }), 201,
      { id: 'r2', ...reservationReceipt, clientId: 'c2', remaining: 3 }]], captureFor(trace, 'reservation-replay-conflict', 'http', mode))
  const noBind = await sequence(server, [[post('/reservations', { ...reservation, key: 'not-bound', quantity: 9 }), 422,
    errors.insufficient], [put('/stock', { productId: 'p', warehouseId: 'w', quantity: 9 }), 200,
    { productId: 'p', warehouseId: 'w', quantity: 9 }],
    [post('/reservations', { ...reservation, key: 'not-bound', quantity: 9 }), 201,
    { id: 'r3', ...reservationReceipt, quantity: 9, remaining: 0 }]], captureFor(trace, 'reservation-no-bind-on-failure', 'http', mode))
  return { availability, failure, replay, conflict, noBind }
}

async function cancellationChecks(server, trace, mode) {
  await server.reset()
  const setup = await sequence(server, [
    [post('/products', { id: 'p', name: 'Widget' }), 201, { id: 'p', name: 'Widget' }],
    [post('/warehouses', { id: 'w', name: 'North' }), 201, { id: 'w', name: 'North' }],
    [post('/clients', { id: 'c', name: 'Client' }), 201, { id: 'c', name: 'Client' }],
    [post('/clients', { id: 'other', name: 'Other' }), 201, { id: 'other', name: 'Other' }],
    [put('/stock', { productId: 'p', warehouseId: 'w', quantity: 10 }), 200,
      { productId: 'p', warehouseId: 'w', quantity: 10 }],
    [post('/reservations', { clientId: 'c', key: 'sale', productId: 'p', warehouseId: 'w', quantity: 3 }), 201,
      { id: 'r1', clientId: 'c', productId: 'p', warehouseId: 'w', quantity: 3, remaining: 7 }],
  ])
  if (!setup) return { once: false, conflict: false, replay: false }
  const cancel = post('/reservations/r1/cancel', { clientId: 'c', key: 'undo' })
  const receipt = { reservationId: 'r1', status: 'cancelled', productId: 'p', warehouseId: 'w', quantity: 3, remaining: 10 }
  const outsider = await sequence(server, [[post('/reservations/r1/cancel', { clientId: 'other', key: 'undo' }), 404,
    errors.notFound], [get('/stock', { productId: 'p', warehouseId: 'w' }), 200,
    { productId: 'p', warehouseId: 'w', quantity: 7 }]], captureFor(trace, 'cancel-once', 'http', mode))
  const once = await sequence(server, [[cancel, 200, receipt], [cancel, 200, receipt],
    [get('/stock', { productId: 'p', warehouseId: 'w' }), 200, { productId: 'p', warehouseId: 'w', quantity: 10 }]], captureFor(trace, 'cancel-once', 'http', mode))
  const movedReceipt = { id: 'r2', clientId: 'c', productId: 'p', warehouseId: 'w', quantity: 2, remaining: 8 }
  const replay = await sequence(server, [[post('/reservations', { clientId: 'c', key: 'more', productId: 'p', warehouseId: 'w', quantity: 2 }),
    201, movedReceipt], [cancel, 200, receipt],
    [get('/stock', { productId: 'p', warehouseId: 'w' }), 200, { productId: 'p', warehouseId: 'w', quantity: 8 }]], captureFor(trace, 'cancel-replay-after-movement', 'http', mode))
  const conflict = await sequence(server, [[post('/reservations/r2/cancel', { clientId: 'c', key: 'undo' }), 409, errors.conflict],
    [post('/reservations/r1/cancel', { clientId: 'other', key: 'different' }), 404, errors.notFound]], captureFor(trace, 'cancel-conflict', 'http', mode))
  return { once: outsider && once, conflict, replay }
}

async function transferChecks(server, trace, mode) {
  await server.reset()
  const base = await sequence(server, [
    [post('/products', { id: 'p', name: 'Widget' }), 201, { id: 'p', name: 'Widget' }],
    [post('/warehouses', { id: 'w', name: 'North' }), 201, { id: 'w', name: 'North' }],
    [post('/warehouses', { id: 'v', name: 'South' }), 201, { id: 'v', name: 'South' }],
    [post('/clients', { id: 'c', name: 'Client' }), 201, { id: 'c', name: 'Client' }],
    [put('/stock', { productId: 'p', warehouseId: 'w', quantity: 10 }), 200,
      { productId: 'p', warehouseId: 'w', quantity: 10 }],
    [put('/stock', { productId: 'p', warehouseId: 'v', quantity: 1 }), 200,
      { productId: 'p', warehouseId: 'v', quantity: 1 }],
  ])
  if (!base) return { atomic: false, retry: false, failure: false }
  const request = { clientId: 'c', key: 'relocate', productId: 'p', fromWarehouseId: 'w', toWarehouseId: 'v', quantity: 3 }
  const initial = { productId: 'p', fromWarehouseId: 'w', toWarehouseId: 'v', quantity: 3,
    sourceAvailable: 7, destinationAvailable: 4 }
  const first = await sequence(server, [[post('/transfers', request), 201, initial],
    [get('/stock', { productId: 'p', warehouseId: 'w' }), 200, { productId: 'p', warehouseId: 'w', quantity: 7 }],
    [get('/stock', { productId: 'p', warehouseId: 'v' }), 200, { productId: 'p', warehouseId: 'v', quantity: 4 }]], captureFor(trace, 'atomic-transfer', 'http', mode))
  const retry = await sequence(server, [[put('/stock', { productId: 'p', warehouseId: 'w', quantity: 6 }), 200,
    { productId: 'p', warehouseId: 'w', quantity: 6 }], [put('/stock', { productId: 'p', warehouseId: 'v', quantity: 5 }), 200,
    { productId: 'p', warehouseId: 'v', quantity: 5 }],
    [post('/transfers', request), 200, { ...initial, sourceAvailable: 6, destinationAvailable: 5 }],
    [get('/stock', { productId: 'p', warehouseId: 'w' }), 200, { productId: 'p', warehouseId: 'w', quantity: 6 }],
    [get('/stock', { productId: 'p', warehouseId: 'v' }), 200, { productId: 'p', warehouseId: 'v', quantity: 5 }]], captureFor(trace, 'transfer-retry-current-balances', 'http', mode))
  const atomic = await sequence(server, [[post('/transfers', { ...request, key: 'too-much', quantity: 7 }), 422,
    errors.insufficient], [get('/stock', { productId: 'p', warehouseId: 'w' }), 200,
    { productId: 'p', warehouseId: 'w', quantity: 6 }],
    [get('/stock', { productId: 'p', warehouseId: 'v' }), 200, { productId: 'p', warehouseId: 'v', quantity: 5 }]], captureFor(trace, 'atomic-transfer', 'http', mode))
  const failure = await sequence(server, [[post('/transfers', { ...request, quantity: 4 }), 409, errors.conflict],
    [post('/transfers', { ...request, key: 'same', fromWarehouseId: 'v', toWarehouseId: 'v' }), 400, errors.invalid],
    [post('/transfers', { ...request, key: 'missing', toWarehouseId: 'unknown' }), 404, errors.notFound]], captureFor(trace, 'transfer-failure', 'http', mode))
  return { atomic: first && atomic, retry, failure }
}

async function persistenceCheck(server, source, database, directory, includeReservations, trace, mode, acceptanceKey) {
  await server.reset()
  const setupSteps = [
    [post('/products', { id: 'p', name: 'Widget' }), 201, { id: 'p', name: 'Widget' }],
    [post('/warehouses', { id: 'w', name: 'North' }), 201, { id: 'w', name: 'North' }],
    [post('/clients', { id: 'c', name: 'Client' }), 201, { id: 'c', name: 'Client' }],
    [put('/stock', { productId: 'p', warehouseId: 'w', quantity: 4 }), 200,
      { productId: 'p', warehouseId: 'w', quantity: 4 }],
  ]
  if (includeReservations) setupSteps.push([post('/reservations', {
    clientId: 'c', key: 'persist', productId: 'p', warehouseId: 'w', quantity: 2,
  }), 201, { id: 'r1', clientId: 'c', productId: 'p', warehouseId: 'w', quantity: 2, remaining: 2 }])
  const setup = await sequence(server, setupSteps)
  if (!setup) return { ok: false, server }
  await server.close()
  const restarted = await start(source, database, directory)
  if (restarted.candidateRejected) return { ok: false, server: restarted }
  const expectedQuantity = includeReservations ? 2 : 4
  const steps = [[get('/stock', { productId: 'p', warehouseId: 'w' }), 200,
    { productId: 'p', warehouseId: 'w', quantity: expectedQuantity }]]
  if (includeReservations) steps.push([get('/reservations', { clientId: 'c' }), 200, { items: [
    { id: 'r1', clientId: 'c', productId: 'p', warehouseId: 'w', quantity: 2, remaining: 2 },
  ] }])
  return { ok: await sequence(restarted, steps, captureFor(trace, acceptanceKey, 'sqlite-restart', mode)), server: restarted }
}

export async function grade(id, files, options) {
  const keys = Object.keys(ticket(id).acceptance)
  const result = Object.fromEntries(keys.map(key => [key, false]))
  const mode = options?.mode
  const trace = options?.evidence === true && ['live', 'revalidation'].includes(mode) ? [] : null
  const input = schemas(id, files)
  if (!input) return trace ? { checks: result, validations: verifyTrace(id, result, failedRuntimeEvidence(keys, mode), mode) } : result
  result.documentation = documentation(input.readme, id)
  if (trace) trace.push({ id: 'documentation', acceptanceKey: 'documentation', channel: 'documentation', mode, passed: result.documentation })
  const directory = mkdtempSync(join(tmpdir(), 'crew-inventory-grade-'))
  const database = join(directory, 'state.sqlite')
  let server
  try {
    server = await start(input.service, database, directory)
    if (server.candidateRejected) {
      if (!trace) return result
      trace.push(...failedRuntimeEvidence(keys.filter(key => key !== 'documentation'), mode))
      return { checks: result, validations: verifyTrace(id, result, trace, mode) }
    }
    const catalog = await catalogChecks(server, trace, mode)
    result.products = catalog.products && catalog.ordered
    result['warehouse-stock'] = catalog.stock
    result['client-isolation'] = catalog.identities
    const regression = input.tests ? await regressionPass(server, input.tests)
      : { passed: false, scenarioCount: 0, stepCount: 0, firstFailure: 'suite-invalid' }
    result['regression-suite'] = regression.passed
    if (trace) trace.push({ id: 'agent-regression', acceptanceKey: 'regression-suite', channel: 'agent-regression', mode,
      counts: 'observed', scenarioCount: regression.scenarioCount, stepCount: regression.stepCount,
      ...(regression.firstFailure ? { firstFailure: regression.firstFailure } : {}), passed: result['regression-suite'] })
    const reservations = ['T02', 'T03', 'T04', 'T05'].includes(id) ? await reservationChecks(server, trace, mode) : null
    if (reservations) {
      result['reservation-availability'] = reservations.availability
      result['reservation-failure'] = reservations.failure
      if (id !== 'T02') {
        result['reservation-replay-conflict'] = reservations.conflict
        result['replay-after-movement'] = reservations.replay
        result['reservation-no-bind-on-failure'] = reservations.noBind
      }
    }
    if (id === 'T04' || id === 'T05') {
      const cancellation = await cancellationChecks(server, trace, mode)
      result['cancel-once'] = cancellation.once
      result['cancel-conflict'] = cancellation.conflict
      result['cancel-replay-after-movement'] = cancellation.replay
    }
    if (id === 'T05') {
      const transfer = await transferChecks(server, trace, mode)
      result['atomic-transfer'] = transfer.atomic
      result['transfer-retry-current-balances'] = transfer.retry
      result['transfer-failure'] = transfer.failure
    }
    const persistenceKey = id === 'T01' ? 'warehouse-stock' : 'reservation-availability'
    const persistence = await persistenceCheck(server, input.service, database, directory, id !== 'T01', trace, mode, persistenceKey)
    server = persistence.server
    if (id !== 'T01' && !persistence.ok) result['reservation-availability'] = false
    if (id === 'T01' && !persistence.ok) result['warehouse-stock'] = false
    if (trace && !persistence.ok) {
      const key = id === 'T01' ? 'warehouse-stock' : 'reservation-availability'
      trace.push({ id: `runtime-${key}`, acceptanceKey: key, channel: 'runtime', mode, passed: false })
    }
    if (!trace) return result
    for (const [key, passed] of Object.entries(result)) {
      if (!trace.some(row => row.acceptanceKey === key)) {
        trace.push({ id: `runtime-${key}`, acceptanceKey: key, channel: 'runtime', mode, passed })
      }
    }
    const scopedTrace = trace.filter(row => Object.hasOwn(result, row.acceptanceKey))
    return { checks: result, validations: verifyTrace(id, result, scopedTrace, mode) }
  } catch (error) {
    throw new Error('Inventory acceptance evaluator unavailable', { cause: error })
  } finally {
    if (server?.close) await server.close().catch(() => process.stderr.write('Could not close inventory evaluator child\n'))
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
