import { isDeepStrictEqual } from 'node:util'

const MODES = new Set(['live', 'revalidation'])
const CHANNELS = new Set(['http', 'agent-regression', 'sqlite-restart', 'documentation', 'runtime'])
const ROUTES = new Set([
  'POST /products', 'GET /products', 'POST /warehouses', 'GET /warehouses',
  'POST /clients', 'GET /clients', 'PUT /stock', 'GET /stock',
  'POST /reservations', 'GET /reservations', 'POST /transfers',
])
const SAFE_TEXT = new Set([
  'p', 'q', 'w', 'v', 'c', 'c2', 'other', 'r1', 'r2', 'r3', 'missing', 'unknown', 'bad id',
  'Widget', 'Second', 'North', 'South', 'Client', 'Second client', 'Other namespace', 'Bad',
  'retry:Key!', 'not-bound', 'sale', 'undo', 'different', 'more', 'relocate', 'too-much', 'same', 'persist',
  'invalid_request', 'not_found', 'conflict', 'insufficient_stock', 'cancelled',
])
const BODY_KEYS = new Set([
  'id', 'name', 'clientId', 'productId', 'warehouseId', 'fromWarehouseId', 'toWarehouseId',
  'quantity', 'key', 'items', 'remaining', 'reservationId', 'status', 'sourceAvailable', 'destinationAvailable', 'error',
])
const QUERY_KEYS = new Set(['id', 'clientId', 'productId', 'warehouseId'])
const MAX_ROWS = 100
const MAX_STEPS = 32
const MAX_BYTES = 48_000

function safePrimitive(value) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isSafeInteger(value) && Math.abs(value) <= 1_000_000 ? value : undefined
  if (typeof value === 'string') return SAFE_TEXT.has(value) ? value : '[redacted]'
  return undefined
}

function safeBody(value, depth = 0) {
  if (depth > 4) return undefined
  const primitive = safePrimitive(value)
  if (primitive !== undefined || value === null) return primitive
  if (Array.isArray(value)) return value.slice(0, 12).map(item => safeBody(item, depth + 1)).filter(item => item !== undefined)
  if (!value || typeof value !== 'object') return undefined
  const result = {}
  for (const [key, item] of Object.entries(value).slice(0, 24)) {
    if (!BODY_KEYS.has(key)) continue
    const safe = safeBody(item, depth + 1)
    if (safe !== undefined) result[key] = safe
  }
  return result
}

function countUnexpected(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return 0
  if (Array.isArray(value)) return value.slice(0, 12).reduce((n, item) => n + countUnexpected(item, depth + 1), 0)
  let count = 0
  for (const [key, item] of Object.entries(value).slice(0, 24)) {
    if (!BODY_KEYS.has(key)) count++
    else count += countUnexpected(item, depth + 1)
  }
  return count
}

function safeRequest(request, ticketId) {
  if (!request || typeof request !== 'object' || typeof request.method !== 'string' || typeof request.path !== 'string') return null
  const method = request.method.toUpperCase()
  let url
  try { url = new URL(request.path, 'http://127.0.0.1') } catch { return null }
  if (url.origin !== 'http://127.0.0.1' || url.search || url.hash || request.path.includes('\\') || request.path.startsWith('//')) return null
  const path = url.pathname
  if (!(ROUTES.has(`${method} ${path}`) || (['T04', 'T05'].includes(ticketId) && method === 'POST' && /^\/reservations\/r[1-9]\d*\/cancel$/.test(path)))) return null
  const result = { method, path }
  if (request.query !== undefined) {
    if (!request.query || typeof request.query !== 'object' || Array.isArray(request.query)) return null
    const query = {}
    for (const [key, value] of Object.entries(request.query).slice(0, 8)) {
      if (!QUERY_KEYS.has(key)) return null
      const safe = safePrimitive(value)
      if (typeof safe !== 'string' && typeof safe !== 'number') return null
      query[key] = safe
    }
    result.query = query
  }
  if (request.body !== undefined) {
    const body = safeBody(request.body)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null
    result.body = body
  }
  return result
}

function safeStep(step, ticketId) {
  if (!step || typeof step !== 'object') return null
  const request = safeRequest(step.request, ticketId)
  const expectedStatus = step.expected?.status
  const observedStatus = step.observed?.status
  if (!request || !Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599 ||
      !Number.isInteger(observedStatus) || observedStatus < 100 || observedStatus > 599) return null
  const expectedBody = safeBody(step.expected.body)
  const observedBody = safeBody(step.observed.body)
  if (expectedBody === undefined || observedBody === undefined) return null
  const rawExtraFields = countUnexpected(step.observed.body)
  const retainedExtraFields = Number.isSafeInteger(step.observed.extraFieldCount) && step.observed.extraFieldCount >= 0 && step.observed.extraFieldCount <= 100
    ? step.observed.extraFieldCount : 0
  const extraFieldCount = Math.min(100, rawExtraFields + retainedExtraFields)
  return {
    request,
    expected: { status: expectedStatus, body: expectedBody },
    observed: { status: observedStatus, body: observedBody, extraFieldCount },
    passed: expectedStatus === observedStatus && extraFieldCount === 0 && isDeepStrictEqual(expectedBody, observedBody),
  }
}

function safeSummary(row, ticketId, mode) {
  if (row.channel === 'agent-regression') {
    if (!Number.isInteger(row.scenarioCount) || row.scenarioCount < 0 || row.scenarioCount > 50 ||
        !Number.isInteger(row.stepCount) || row.stepCount < 0 || row.stepCount > 1250 || typeof row.passed !== 'boolean' ||
        (row.counts !== undefined && row.counts !== 'observed') ||
        (row.firstFailure !== undefined && (!['suite-invalid', 'reset-failed', 'request-failed', 'status-mismatch', 'body-mismatch'].includes(row.firstFailure) || row.passed))) return null
    return { id: row.id, acceptanceKey: row.acceptanceKey, channel: row.channel, mode,
      scenarioCount: row.scenarioCount, stepCount: row.stepCount,
      ...(row.counts === 'observed' ? { counts: 'observed' } : {}),
      ...(row.firstFailure ? { firstFailure: row.firstFailure } : {}), passed: row.passed }
  }
  if (row.channel === 'documentation' || row.channel === 'runtime') {
    if (typeof row.passed !== 'boolean') return null
    return { id: row.id, acceptanceKey: row.acceptanceKey, channel: row.channel, mode, passed: row.passed }
  }
  if (row.channel !== 'http' && row.channel !== 'sqlite-restart') return null
  if (!Array.isArray(row.steps) || row.steps.length < 1 || row.steps.length > MAX_STEPS) return null
  const steps = row.steps.map(step => safeStep(step, ticketId))
  if (steps.some(step => !step)) return null
  return { id: row.id, acceptanceKey: row.acceptanceKey, channel: row.channel, mode, steps,
    passed: steps.every(step => step.passed) }
}

export function verifyTrace(ticketId, checks, validations, mode) {
  if (!['T01', 'T02', 'T03', 'T04', 'T05'].includes(ticketId) || !MODES.has(mode) ||
      !checks || typeof checks !== 'object' || Array.isArray(checks) || !Array.isArray(validations) || validations.length > MAX_ROWS) {
    throw new TypeError('Invalid inventory validation evidence')
  }
  const rows = []
  for (const [index, row] of validations.entries()) {
    if (!row || typeof row !== 'object' || row.mode !== mode || !CHANNELS.has(row.channel) ||
        typeof row.id !== 'string' || row.id.length > 80 || !Object.hasOwn(checks, row.acceptanceKey) ||
        typeof checks[row.acceptanceKey] !== 'boolean') throw new TypeError('Invalid inventory validation evidence')
    const safe = safeSummary(row, ticketId, mode)
    if (!safe) throw new TypeError('Invalid inventory validation evidence')
    rows.push(safe)
  }
  for (const [key, passed] of Object.entries(checks)) {
    const related = rows.filter(row => row.acceptanceKey === key)
    if (!related.length || related.every(row => row.passed) !== passed) {
      throw new TypeError('Inventory validation evidence does not match acceptance checks')
    }
  }
  if (Buffer.byteLength(JSON.stringify(rows), 'utf8') > MAX_BYTES) throw new TypeError('Inventory validation evidence exceeds limit')
  return rows
}
