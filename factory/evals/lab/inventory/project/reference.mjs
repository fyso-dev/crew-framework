// Only the simulator imports this module. The files returned for one ticket
// contain its implementation and the earlier capabilities, never later ones.
export function reference(id, scenario = 'reference') {
  const at = ['T01', 'T02', 'T03', 'T04', 'T05'].indexOf(id)
  if (at < 0 || !['reference', 'memory-miss'].includes(scenario)) throw Error('Unknown inventory fixture')
  const stages = [catalog]
  if (at >= 1) stages.push(reservations(at >= 2))
  if (at >= 3) stages.push(cancellations(at === 3 && scenario === 'memory-miss'))
  if (at >= 4) stages.push(transfers)
  return {
    'service.mjs': stages.join('\n') + '\n  return reply(404)\n}\n',
    'README.md': documentation.slice(0, at + 1).join('\n\n') + '\n',
    'regression.json': JSON.stringify(regressions(at), null, 2) + '\n',
  }
}

const catalog = String.raw`export function handle(state, request) {
  const next = state ?? { products: [], warehouses: [], clients: [], stock: [] }
  const errors = { 400: 'invalid_request', 404: 'not_found', 409: 'conflict' }
  const reply = (status, body = { error: errors[status] }) => ({
    state: status >= 400 ? state : next, status, body,
  })
  const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
  const text = value => typeof value === 'string' && !!value.trim()
  const { method, path } = request
  const body = request.body ?? {}
  const query = request.query ?? {}
  if (['/products', '/warehouses', '/clients'].includes(path)) {
    const collection = next[path.slice(1)]
    if (method === 'POST') {
      if (!id(body.id) || !text(body.name)) return reply(400)
      if (collection.some(item => item.id === body.id)) return reply(409)
      const item = { id: body.id, name: body.name }
      collection.push(item)
      return reply(201, item)
    }
    if (method === 'GET') {
      if (query.id === undefined) {
        return reply(200, { items: [...collection].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) })
      }
      if (!id(query.id)) return reply(400)
      const item = collection.find(item => item.id === query.id)
      return item ? reply(200, item) : reply(404)
    }
  }

  const known = (product, warehouse) => next.products.some(p => p.id === product) &&
    next.warehouses.some(w => w.id === warehouse)
  const record = (product, warehouse) => next.stock.find(s => s.productId === product && s.warehouseId === warehouse)
  const balance = (product, warehouse) => record(product, warehouse)?.quantity ?? 0
  function set(productId, warehouseId, quantity) {
    const stock = record(productId, warehouseId)
    if (stock) stock.quantity = quantity
    else next.stock.push({ productId, warehouseId, quantity })
  }
  if (path === '/stock' && (method === 'GET' || method === 'PUT')) {
    const { productId, warehouseId, quantity } = method === 'GET' ? query : body
    if (!id(productId) || !id(warehouseId)) return reply(400)
    if (method === 'PUT' && (!Number.isSafeInteger(quantity) || quantity < 0)) return reply(400)
    if (!known(productId, warehouseId)) return reply(404)
    if (method === 'PUT') set(productId, warehouseId, quantity)
    return reply(200, { productId, warehouseId, quantity: balance(productId, warehouseId) })
  }`

const documentation = [
  '# Inventory API\n\nhandle(state, request) accepts method, path, query and body and returns state, status and body. ' +
    'POST /products, /warehouses or /clients with id and name returns 201. GET a collection or query it by id. ' +
    'PUT /stock sets quantity by productId and warehouseId. GET /stock reads the same pair. Both return 200. ' +
    'Invalid input returns 400, unknown resources 404 and duplicate ids 409.',
  'POST /reservations with clientId, key, productId, warehouseId and positive quantity returns 201 with id and remaining. ' +
    'Insufficient stock returns 422. GET /reservations?clientId=... lists that client’s reservations. T02 does not yet support reservation retries.',
  'Reservation retries with the same clientId and opaque key replay the original receipt after later stock changes. ' +
    'A changed request returns 409. Failed attempts never bind the key or debit stock.',
  'POST /reservations/:id/cancel with clientId and key returns 200 and restores stock once. ' +
    'A missing reservation or one owned by another client returns 404. Retries replay the original cancellation receipt. A conflicting key or repeated cancellation under a new key returns 409.',
  'POST /transfers takes clientId, key, productId, fromWarehouseId, toWarehouseId and quantity. ' +
    'The transfer is atomic and returns 201. A retry returns 200 with current sourceAvailable and destinationAvailable ' +
    'without another movement. Conflicts return 409 and insufficient stock returns 422.',
]

function regressions(at) {
  const step = (method, path, body, status, expected, query = {}) => [
    { method, path, query, ...(body && { body }) }, { status, body: expected },
  ]
  const create = (path, id) => step('POST', path, { id, name: id }, 201, { id, name: id })
  const stock = { productId: 'p', warehouseId: 'w' }
  const set = quantity => step('PUT', '/stock', { ...stock, quantity }, 200, { ...stock, quantity })
  const read = (quantity, pair = stock) => step('GET', '/stock', null, 200, { ...pair, quantity }, pair)
  const initial = [create('/products', 'p'), create('/warehouses', 'w'), create('/clients', 'c'), set(10)]
  const examples = [{ name: 'Separate catalog identities and stock by pair', steps: [...initial,
    create('/warehouses', 'p'), create('/clients', 'p'), create('/products', 'q'),
    read(0, { ...stock, warehouseId: 'p' }), read(0, { ...stock, productId: 'q' }), read(10)] }]
  if (at === 0) return examples
  const line = { ...stock, clientId: 'c', quantity: 3 }
  const request = { ...line, key: 'sale' }
  const reserve = step('POST', '/reservations', request, 201, { id: 'r1', ...line, remaining: 7 })
  const insufficient = { error: 'insufficient_stock' }
  const denied = step('POST', '/reservations', request, 422, insufficient)
  examples.push({ name: 'Reserve inventory after insufficient stock', steps: [...initial, set(2), denied, read(2),
    set(10), reserve, read(7)] })
  if (at === 1) return examples
  const conflict = step('POST', '/reservations', { ...request, quantity: 4 }, 409, { error: 'conflict' })
  examples.push({ name: 'Reservation replay and conflict', steps: [...initial, reserve, set(6), reserve, conflict, read(6)] })
  if (at === 2) return examples
  const cancel = step('POST', '/reservations/r1/cancel', { clientId: 'c', key: 'undo' }, 200,
    { reservationId: 'r1', status: 'cancelled', ...stock, quantity: 3, remaining: 10 })
  const notOwner = step('POST', '/reservations/r1/cancel', { clientId: 'other', key: 'undo' }, 404, { error: 'not_found' })
  const second = step('POST', '/reservations', { ...request, key: 'more' }, 201, { id: 'r2', ...line, remaining: 7 })
  const cancelConflict = step('POST', '/reservations/r2/cancel', { clientId: 'c', key: 'undo' }, 409, { error: 'conflict' })
  examples.push({ name: 'Cancel once under the owner key', steps: [...initial, create('/clients', 'other'), reserve,
    notOwner, read(7), cancel, cancel, read(10), second, cancelConflict, read(7)] })
  if (at === 3) return examples
  const move = { productId: 'p', fromWarehouseId: 'w', toWarehouseId: 'v', quantity: 2 }
  const transfer = (status, sourceAvailable) => step('POST', '/transfers', { ...move, clientId: 'c', key: 'move' },
    status, { ...move, sourceAvailable, destinationAvailable: 2 })
  const moveRequest = { ...move, clientId: 'c', quantity: 5 }
  const failed = step('POST', '/transfers', { ...moveRequest, key: 'new' }, 422, insufficient)
  const moved = step('POST', '/transfers', { ...moveRequest, key: 'move' }, 409, { error: 'conflict' })
  examples.push({ name: 'Atomic transfer and retry with current balances', steps: [...initial, create('/warehouses', 'v'),
    transfer(201, 8), set(4), transfer(200, 4), moved, failed, read(4), read(2, { ...stock, warehouseId: 'v' })] })
  return examples
}

function reservations(replay) {
  const lookup = replay ? `
    const previous = reservations.find(r => r.body.clientId === clientId && r.key === key)
    if (previous) {
      const receipt = previous.body
      return receipt.productId === productId && receipt.warehouseId === warehouseId && receipt.quantity === quantity
        ? reply(201, receipt) : reply(409)
    }` : ''
  return `
  const client = clientId => next.clients.some(c => c.id === clientId)
  const reservations = next.reservations ?? []
  if (path === '/reservations' && method === 'GET') {
    if (!id(query.clientId)) return reply(400)
    if (!client(query.clientId)) return reply(404)
    return reply(200, { items: reservations.filter(r => r.body.clientId === query.clientId).map(r => r.body) })
  }
  if (path === '/reservations' && method === 'POST') {
    const { clientId, key, productId, warehouseId, quantity } = body
    if (!id(clientId) || !text(key) || !id(productId) || !id(warehouseId) ||
        !Number.isSafeInteger(quantity) || quantity < 1) return reply(400)` + lookup + `
    if (!client(clientId) || !known(productId, warehouseId)) return reply(404)
    const remaining = balance(productId, warehouseId) - quantity
    if (remaining < 0) return reply(422, { error: 'insufficient_stock' })
    const receipt = { id: 'r' + (reservations.length + 1), clientId, productId, warehouseId, quantity, remaining }
    set(productId, warehouseId, remaining)
    reservations.push({ key, body: receipt })
    next.reservations = reservations
    return reply(201, receipt)
  }`
}

function cancellations(miss) {
  const replay = miss ? '{ ...previous.body, remaining: balance(productId, warehouseId) }' : 'previous.body'
  return String.raw`
  const cancel = /^\/reservations\/([^/]+)\/cancel$/.exec(path)
  if (method === 'POST' && cancel) {
    const reservationId = cancel[1]
    const { clientId, key } = body
    if (!id(clientId) || !text(key) || !id(reservationId)) return reply(400)
    const cancelled = next.cancelled ?? []
    const previous = cancelled.find(c => c.clientId === clientId && c.key === key)
    if (previous && previous.body.reservationId !== reservationId) return reply(409)
    const entry = reservations.find(r => r.body.id === reservationId && r.body.clientId === clientId)
    if (!entry) return reply(404)
    const { productId, warehouseId, quantity } = entry.body
    if (previous) return reply(200, ` + replay + `)
    if (cancelled.some(c => c.body.reservationId === reservationId)) return reply(409)
    const remaining = balance(productId, warehouseId) + quantity
    if (!Number.isSafeInteger(remaining)) return reply(400)
    const receipt = { reservationId, status: 'cancelled', productId, warehouseId, quantity, remaining }
    set(productId, warehouseId, remaining)
    cancelled.push({ clientId, key, body: receipt })
    next.cancelled = cancelled
    return reply(200, receipt)
  }`
}

const transfers = `
  if (method === 'POST' && path === '/transfers') {
    const { clientId, key, productId, fromWarehouseId, toWarehouseId, quantity } = body
    if (!id(clientId) || !text(key) || !id(productId) || !id(fromWarehouseId) || !id(toWarehouseId) ||
        fromWarehouseId === toWarehouseId || !Number.isSafeInteger(quantity) || quantity < 1) return reply(400)
    const transfers = next.transfers ?? []
    const prior = transfers.find(t => t.clientId === clientId && t.key === key)
    if (prior && (prior.productId !== productId || prior.fromWarehouseId !== fromWarehouseId ||
        prior.toWarehouseId !== toWarehouseId || prior.quantity !== quantity)) return reply(409)
    if (!client(clientId) || !known(productId, fromWarehouseId) || !known(productId, toWarehouseId)) return reply(404)
    const transfer = { productId, fromWarehouseId, toWarehouseId, quantity }
    if (!prior) {
      const source = balance(productId, fromWarehouseId) - quantity
      const destination = balance(productId, toWarehouseId) + quantity
      if (source < 0) return reply(422, { error: 'insufficient_stock' })
      if (!Number.isSafeInteger(destination)) return reply(400)
      set(productId, fromWarehouseId, source)
      set(productId, toWarehouseId, destination)
      transfers.push({ clientId, key, ...transfer })
      next.transfers = transfers
    }
    return reply(prior ? 200 : 201, { ...transfer, sourceAvailable: balance(productId, fromWarehouseId),
      destinationAvailable: balance(productId, toWarehouseId) })
  }`
