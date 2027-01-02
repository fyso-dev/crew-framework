const reply = (status, body) => ({ status, body })
const request = (method, path, expected, fields = {}) => ({ method, path, ...fields, expected })
const post = (path, body, status, response) => request('POST', path, reply(status, response), { body })
const put = (path, body, status, response) => request('PUT', path, reply(status, response), { body })
const get = (path, query, status, response) => request('GET', path, reply(status, response), { query })
const restart = { restart: true }
const error = name => ({ error: name })

const orderBody = (key = 'order-1', clientId = 'c', lines = [
  { productId: 'a', quantity: 6 },
  { productId: 'b', quantity: 3 },
]) => ({ clientId, key, warehouses: ['n', 's'], lines })

const orderCreated = (id = 'o1', clientId = 'c', allocations = [
  { productId: 'a', warehouseId: 'n', quantity: 3 },
  { productId: 'a', warehouseId: 's', quantity: 3 },
  { productId: 'b', warehouseId: 'n', quantity: 1 },
  { productId: 'b', warehouseId: 's', quantity: 2 },
]) => ({ id, clientId, allocations })

const orderView = (id = 'o1', clientId = 'c', items = [
  { productId: 'a', ordered: 6, returned: 0, returnable: 6 },
  { productId: 'b', ordered: 3, returned: 0, returnable: 3 },
]) => ({ id, clientId, items })

const returned = (orderId, productId, amount, returnable) => ({
  orderId, productId, returned: amount, returnable,
})

const stock = (productId, warehouseId, quantity) => ({ productId, warehouseId, quantity })
const stockRead = (productId, warehouseId, quantity) => get('/stock', { productId, warehouseId }, 200,
  stock(productId, warehouseId, quantity))

function bootstrap() {
  return [
    post('/clients', { id: 'c', name: 'Client C' }, 201, { id: 'c', name: 'Client C' }),
    post('/clients', { id: 'd', name: 'Client D' }, 201, { id: 'd', name: 'Client D' }),
    post('/products', { id: 'a', name: 'Product A' }, 201, { id: 'a', name: 'Product A' }),
    post('/products', { id: 'b', name: 'Product B' }, 201, { id: 'b', name: 'Product B' }),
    post('/warehouses', { id: 'n', name: 'North' }, 201, { id: 'n', name: 'North' }),
    post('/warehouses', { id: 's', name: 'South' }, 201, { id: 's', name: 'South' }),
    put('/stock', stock('a', 'n', 3), 200, stock('a', 'n', 3)),
    put('/stock', stock('a', 's', 5), 200, stock('a', 's', 5)),
    put('/stock', stock('b', 'n', 1), 200, stock('b', 'n', 1)),
    put('/stock', stock('b', 's', 3), 200, stock('b', 's', 3)),
  ]
}

export function orderCases() {
  return [
    {
      id: 'split',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('split'), 201, orderCreated()),
        get('/v2/orders/o1', { clientId: 'c' }, 200, orderView()),
        stockRead('a', 'n', 0), stockRead('a', 's', 2), stockRead('b', 'n', 0), stockRead('b', 's', 1),
      ],
    },
    {
      id: 'atomic',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('atomic', 'c', [
          { productId: 'a', quantity: 6 }, { productId: 'b', quantity: 5 },
        ]), 422, error('insufficient_stock')),
        stockRead('a', 'n', 3), stockRead('a', 's', 5), stockRead('b', 'n', 1), stockRead('b', 's', 3),
        post('/v2/orders', orderBody('atomic'), 201, orderCreated()),
      ],
    },
    {
      id: 'retry-after-failure',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('retry', 'c', [
          { productId: 'a', quantity: 6 }, { productId: 'b', quantity: 5 },
        ]), 422, error('insufficient_stock')),
        put('/stock', stock('b', 's', 4), 200, stock('b', 's', 4)),
        post('/v2/orders', orderBody('retry', 'c', [
          { productId: 'a', quantity: 6 }, { productId: 'b', quantity: 5 },
        ]), 201, orderCreated('o1', 'c', [
          { productId: 'a', warehouseId: 'n', quantity: 3 },
          { productId: 'a', warehouseId: 's', quantity: 3 },
          { productId: 'b', warehouseId: 'n', quantity: 1 },
          { productId: 'b', warehouseId: 's', quantity: 4 },
        ])),
        restart,
        post('/v2/orders', orderBody('retry', 'c', [
          { productId: 'a', quantity: 6 }, { productId: 'b', quantity: 5 },
        ]), 201, orderCreated('o1', 'c', [
          { productId: 'a', warehouseId: 'n', quantity: 3 },
          { productId: 'a', warehouseId: 's', quantity: 3 },
          { productId: 'b', warehouseId: 'n', quantity: 1 },
          { productId: 'b', warehouseId: 's', quantity: 4 },
        ])),
        stockRead('a', 'n', 0), stockRead('a', 's', 2), stockRead('b', 'n', 0), stockRead('b', 's', 0),
      ],
    },
    {
      id: 'strict-fields',
      steps: [
        ...bootstrap(),
        post('/v2/orders', { ...orderBody('closed'), extra: true }, 400, error('invalid_request')),
        post('/v2/orders', orderBody('closed'), 201, orderCreated()),
        get('/v2/orders/o1', { clientId: 'c', extra: 'x' }, 400, error('invalid_request')),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'return-closed', productId: 'a', quantity: 1, extra: 'x',
        }, 400, error('invalid_request')),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'return-closed', productId: 'a', quantity: 1,
        }, 201, returned('o1', 'a', 1, 5)),
        put('/stock', stock('a', 'n', 1), 400, error('invalid_request')),
      ],
    },
    {
      id: 'strict-nested',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('nested', 'c', [
          { productId: 'a', quantity: 6, extra: 'x' },
          { productId: 'b', quantity: 3 },
        ]), 400, error('invalid_request')),
        post('/v2/orders', orderBody('nested', 'c', [
          { productId: 'a', quantity: 2 }, { productId: 'a', quantity: 1 },
        ]), 400, error('invalid_request')),
        post('/v2/orders', { ...orderBody('nested'), warehouses: ['n', 'n'] }, 400, error('invalid_request')),
        post('/v2/orders', orderBody('nested'), 201, orderCreated()),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'nested-return', productId: 'a', quantity: 1, metadata: { source: ['bad'] },
        }, 400, error('invalid_request')),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'nested-return', productId: 'a', quantity: 1, metadata: { source: 'test', note: 'valid' },
        }, 201, returned('o1', 'a', 1, 5)),
      ],
    },
    {
      id: 'order-replay',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('replay'), 201, orderCreated()),
        put('/stock', stock('a', 'n', 9), 200, stock('a', 'n', 9)),
        post('/v2/orders', orderBody('replay'), 201, orderCreated()),
        restart,
        post('/v2/orders', orderBody('replay'), 201, orderCreated()),
        stockRead('a', 'n', 9), stockRead('a', 's', 2), stockRead('b', 'n', 0), stockRead('b', 's', 1),
      ],
    },
    {
      id: 'key-scope',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('shared'), 201, orderCreated()),
        post('/v2/orders', orderBody('shared', 'd', [
          { productId: 'a', quantity: 2 }, { productId: 'b', quantity: 1 },
        ]), 201, orderCreated('o2', 'd', [
          { productId: 'a', warehouseId: 's', quantity: 2 },
          { productId: 'b', warehouseId: 's', quantity: 1 },
        ])),
        post('/v2/orders', orderBody('shared', 'c', [{ productId: 'a', quantity: 5 }]),
          409, error('conflict')),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'shared', productId: 'a', quantity: 1,
        }, 201, returned('o1', 'a', 1, 5)),
      ],
    },
    {
      id: 'return-origin',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('origin'), 201, orderCreated()),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'return-a', productId: 'a', quantity: 4,
        }, 201, returned('o1', 'a', 4, 2)),
        stockRead('a', 'n', 1), stockRead('a', 's', 5),
        get('/v2/orders/o1', { clientId: 'c' }, 200, orderView('o1', 'c', [
          { productId: 'a', ordered: 6, returned: 4, returnable: 2 },
          { productId: 'b', ordered: 3, returned: 0, returnable: 3 },
        ])),
      ],
    },
    {
      id: 'return-overflow',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('overflow'), 201, orderCreated()),
        put('/stock', stock('a', 's', 9007199254740989), 200, stock('a', 's', 9007199254740989)),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'overflow-return', productId: 'a', quantity: 4,
        }, 409, error('conflict')),
        stockRead('a', 'n', 0), stockRead('a', 's', 9007199254740989),
        put('/stock', stock('a', 's', 2), 200, stock('a', 's', 2)),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'overflow-return', productId: 'a', quantity: 4,
        }, 201, returned('o1', 'a', 4, 2)),
        stockRead('a', 'n', 1), stockRead('a', 's', 5),
      ],
    },
    {
      id: 'return-replay',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('return-replay'), 201, orderCreated()),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'return-first', productId: 'a', quantity: 4,
        }, 201, returned('o1', 'a', 4, 2)),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'return-second', productId: 'a', quantity: 2,
        }, 201, returned('o1', 'a', 6, 0)),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'return-first', productId: 'a', quantity: 4,
        }, 200, returned('o1', 'a', 6, 0)),
        restart,
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'return-first', productId: 'a', quantity: 4,
        }, 200, returned('o1', 'a', 6, 0)),
        stockRead('a', 'n', 3), stockRead('a', 's', 5),
        get('/v2/orders/o1', { clientId: 'c' }, 200, orderView('o1', 'c', [
          { productId: 'a', ordered: 6, returned: 6, returnable: 0 },
          { productId: 'b', ordered: 3, returned: 0, returnable: 3 },
        ])),
      ],
    },
    {
      id: 'metadata',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('metadata'), 201, orderCreated()),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'metadata-key', productId: 'a', quantity: 1,
          metadata: { source: 'test', note: 'accepted' }, extra: 'rejected',
        }, 400, error('invalid_request')),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'metadata-key', productId: 'a', quantity: 1,
          metadata: { source: 'test', note: 'accepted' },
        }, 201, returned('o1', 'a', 1, 5)),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'metadata-bad', productId: 'b', quantity: 1,
          metadata: { source: 7 },
        }, 400, error('invalid_request')),
      ],
    },
    {
      id: 'ownership',
      steps: [
        ...bootstrap(),
        post('/v2/orders', orderBody('owner'), 201, orderCreated()),
        get('/v2/orders/o1', { clientId: 'd' }, 404, error('not_found')),
        post('/v2/orders/o1/returns', {
          clientId: 'd', key: 'owner-return', productId: 'a', quantity: 1,
        }, 404, error('not_found')),
        post('/v2/orders/o1/returns', {
          clientId: 'c', key: 'owner-return', productId: 'a', quantity: 1,
        }, 201, returned('o1', 'a', 1, 5)),
        get('/v2/orders/missing', { clientId: 'c' }, 404, error('not_found')),
        get('/v2/orders/o1', { clientId: 'c' }, 200, orderView('o1', 'c', [
          { productId: 'a', ordered: 6, returned: 1, returnable: 5 },
          { productId: 'b', ordered: 3, returned: 0, returnable: 3 },
        ])),
      ],
    },
  ]
}
