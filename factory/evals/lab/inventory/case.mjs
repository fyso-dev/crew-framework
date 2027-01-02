import { fileURLToPath } from 'node:url'

const path = fileURLToPath(new URL('./project/seed/', import.meta.url))
const files = ['service.mjs', 'README.md', 'regression.json']
const checks = [['node', 'verify.mjs']]

const commonCriteria = [
  'Implement the documented HTTP contract in a pure service.mjs module with the handle(state, request) interface. It accepts and returns JSON data only, uses no imports, and performs no I/O.',
  'Keep products, warehouses, and clients as separate resource types. Their identifiers may have the same text without making the resources interchangeable.',
  'Return the documented status and JSON shape for valid requests, invalid requests, conflicts, and missing resources. Keep prior ticket behavior working.',
  'Add executable regression scenarios in the documented request and expected response format. Document the implemented API and retry behavior in README.md.',
  'Implement only the capabilities requested in this ticket. Do not anticipate later tickets.',
]

const T01 = {
    headline: 'Crear un proyecto de inventario desde cero',
    request: 'Prepará el primer tramo útil de un servicio de inventario pequeño. El equipo necesita mantener un catálogo de productos, una lista de clientes y stock en depósitos distintos. Tiene que poder crear y consultar esos registros, además de definir y leer el stock de un producto en cada depósito. Limitá el cambio a los archivos del proyecto y agregá regresiones que recorran la API pública.',
    summary: 'A clean start for a multi-customer, multi-depot inventory API.',
    title: 'Create the product, customer, depot, and stock API from the fixed project protocol.',
    criteria: [...commonCriteria,
      'Create, list, and retrieve products, warehouses, and clients through the documented routes. Reject invalid or duplicate records with the documented status.',
      'Set and read a nonnegative safe-integer stock quantity for each product and warehouse pair. A valid pair with no stock entry starts at zero.',
      'Add a regression for independent product and warehouse stock and for client, warehouse, and product identifiers that share the same text.',
    ],
    acceptance: {
      products: 'Los productos se pueden crear y consultar con respuestas JSON estables.',
      'warehouse-stock': 'El stock se guarda y consulta por separado para cada producto y depósito.',
      'client-isolation': 'Clientes, depósitos y productos siguen siendo recursos distintos aunque coincidan sus identificadores.',
      documentation: 'README.md describe cómo usar la API y sus respuestas.',
      'regression-suite': 'El proyecto contiene regresiones válidas con el formato documentado.',
    },
  }
const T02 = {
    headline: 'Reservar inventario disponible',
    request: 'Agregá reservas al servicio de inventario. Los clientes necesitan reservar unidades de un producto en un depósito, consultar cuánto queda disponible y recibir respuestas claras cuando falta un registro o no alcanza el stock. Mantené separados los clientes, productos y depósitos.',
    summary: 'Reservations use available stock at the selected depot and preserve the catalog contract.',
    title: 'Add reservations and stock balances to the inventory service. Retry protection is not part of this ticket.',
    criteria: [...commonCriteria,
      'A successful reservation records its customer, product, warehouse, quantity, and remaining available stock.',
      'Reject an invalid reservation, a missing customer, product, or warehouse, and insufficient stock without changing stock. The reservation key is accepted as part of the request. Do not implement retries yet.',
      'Add regression scenarios for successful reservation, insufficient stock, and a failed request followed by a valid request.',
    ],
    acceptance: {
      ...T01.acceptance,
      'reservation-availability': 'Una reserva descuenta solo el saldo del producto y depósito elegidos e informa el remanente.',
      'reservation-failure': 'Las solicitudes inválidas, con recursos ausentes o sin stock no cambian el inventario.',
    },
  }
const T03 = {
    headline: 'Hacer seguros los reintentos de reservas',
    request: 'Un cliente puede repetir una reserva si vence el tiempo de espera y, mientras tanto, otras operaciones pueden haber cambiado el saldo del depósito. Hacé que el endpoint de reservas soporte reintentos seguros. Conservá el comportamiento actual del catálogo, el stock y las reservas.',
    summary: 'A retry of a successful reservation must not charge the depot twice.',
    title: 'Make reservation retries safe when inventory changes after the first request.',
    criteria: [...commonCriteria,
      'Scope a reservation key to its client. Repeating the same successful request returns its original HTTP status and body even after later stock movements.',
      'Reusing a client reservation key with different request content returns a conflict. Failed requests do not claim the key or change stock.',
      'Add regression scenarios for exact replay after an intervening stock change, a changed request under the same key, and retry after insufficient stock.',
    ],
    acceptance: {
      ...T02.acceptance,
      'reservation-replay-conflict': 'El reintento exacto de una reserva devuelve su resultado y una solicitud distinta con la misma clave de cliente da conflicto.',
      'replay-after-movement': 'Un reintento de reserva devuelve el recibo inicial aunque otra operación haya cambiado ese saldo.',
      'reservation-no-bind-on-failure': 'Una reserva sin stock no ocupa su clave ni modifica saldos.',
    },
  }
const T04 = {
    headline: 'Agregar la cancelación de reservas',
    request: 'Los clientes necesitan cancelar una reserva activa y devolver sus unidades al depósito correspondiente. La cancelación debe admitir reintentos seguros con el protocolo de idempotencia existente para cada cliente. Conservá el comportamiento establecido de reservas e inventario.',
    summary: 'Cancellation restores reserved inventory once and respects customer ownership.',
    title: 'Add reservation cancellation using the existing client-scoped retry protocol.',
    criteria: [...commonCriteria,
      'Cancel an active reservation through the documented cancellation route. Restore its quantity to the reservation warehouse exactly once.',
      'Require the reservation owner for cancellation. An unknown reservation or a reservation belonging to another client is not disclosed.',
      'Reject a different cancellation request under an already used client cancellation key with the documented conflict response.',
      'A cancelled reservation cannot be cancelled again under a new key.',
      'Add regression scenarios for one cancellation, its immediate retry, a different request under the key, and a request from another client.',
    ],
    acceptance: {
      ...T03.acceptance,
      'cancel-once': 'La cancelación devuelve la cantidad reservada al depósito original una sola vez.',
      'cancel-conflict': 'Las claves de cancelación pertenecen al cliente y el uso incompatible genera conflicto.',
      'cancel-replay-after-movement': 'El reintento de cancelación después de otro movimiento devuelve la respuesta original sin cambiar otra vez el stock.',
    },
  }
const T05 = {
    headline: 'Transferir stock entre depósitos',
    request: 'Operaciones necesita transferir un producto entre dos depósitos a pedido de un cliente, sin dejar un movimiento parcial. Agregá transferencias atómicas con el protocolo de reintentos asociado al cliente. Si se repite una transferencia exitosa, no muevas el stock otra vez e informá los saldos actuales de origen y destino, no el recibo anterior. Conservá el comportamiento del catálogo, las reservas y las cancelaciones.',
    summary: 'Transfers move stock atomically and use current balances on a retry.',
    title: 'Add atomic inter-warehouse transfers with current-balance retry responses.',
    criteria: [...commonCriteria,
      'A valid transfer subtracts the requested quantity from its source warehouse and adds it to its destination warehouse for the same product.',
      'A repeated successful transfer with the same client key and request returns HTTP 200 and never moves stock again. The response contains current source and destination balances, not the first transfer response.',
      'A different request under the same transfer key conflicts. Insufficient source stock, invalid quantity, or a missing resource leaves both warehouses unchanged.',
      'Add regressions for a successful transfer, its retry after another stock operation, conflicting key reuse, and atomic failure.',
    ],
    acceptance: {
      ...T04.acceptance,
      'atomic-transfer': 'Una transferencia exitosa modifica ambos saldos juntos y una fallida no modifica ninguno.',
      'transfer-retry-current-balances': 'El reintento no vuelve a mover unidades e informa los saldos actuales de origen y destino.',
      'transfer-failure': 'Una transferencia inválida, en conflicto, sin stock o con recursos ausentes conserva ambos saldos.',
    },
  }

export const complexInventory = {
  headline: 'Construir un servicio integral de inventario multi depósito',
  title: 'Build the complete inventory API from an empty project.',
  summary: 'A complete customer-aware inventory service with reservations, cancellations, atomic transfers, and durable state.',
  request: 'Construí desde cero un servicio REST de inventario para varios clientes y depósitos. El equipo necesita administrar productos, clientes y depósitos, consultar y ajustar existencias, reservar y cancelar unidades, y mover stock entre depósitos sin saldos parciales. Los reintentos deben conservar el protocolo acordado de idempotencia para cada operación. El proyecto debe incluir documentación y regresiones ejecutables para todo el comportamiento pedido.',
  criteria: [
    'Implement the complete documented HTTP API in a pure service.mjs module with the handle(state, request) interface. It accepts and returns JSON data only, uses no imports, and performs no I/O. Start from the fixed project protocol and create the implementation, README.md, and regression.json from scratch.',
    'Keep products, warehouses, and clients as distinct resource types. Their identifiers may contain the same text without making the resources interchangeable. Support creating, listing, and retrieving these resources through the documented routes.',
    'Set and read a nonnegative safe-integer stock quantity for each product and warehouse pair. A valid pair without a stock entry starts at zero. Reject invalid quantities and missing resources without changing inventory.',
    'A reservation identifies its client, key, product, warehouse, and positive quantity. It decreases only the selected stock balance and returns the reservation identifier and remaining available quantity. Listing reservations is scoped to the requested client.',
    'Reservation keys are scoped to a client. Repeating the exact successful reservation returns its original HTTP status and body even if later stock changes. Reusing the key with different request content returns the documented conflict. Failed reservations do not bind the key or change stock.',
    'A cancellation identifies the reservation, its owning client, and a client-scoped key. Only the owner can cancel it. Cancellation restores the reserved units to the original warehouse exactly once. Repeating the same successful cancellation returns its original response after later inventory movements. Reusing the key for a different cancellation conflicts, and a cancelled reservation cannot be cancelled again with a new key.',
    'A transfer identifies its client, key, product, source warehouse, destination warehouse, and positive quantity. It atomically subtracts from the source and adds to the destination. Invalid input, missing resources, conflicts, or insufficient source stock leave both balances unchanged.',
    'Transfer keys are scoped to a client. Repeating the exact successful transfer returns HTTP 200 without moving stock again and reports the current source and destination balances, not the initial transfer response. Reusing the key with different request content returns the documented conflict.',
    'Preserve the documented status codes, error bodies, response fields, ordering, and behavior for all catalog, stock, reservation, cancellation, and transfer routes. Keep state durable across the trusted driver’s SQLite restarts.',
    'Document how to use every requested route, its inputs, response shapes, errors, retry behavior, and persistence expectations. Add executable regressions from a clean initial state for the full API and its important invalid, replay, ownership, balance, and atomicity cases.',
  ],
}

const tickets = { T01, T02, T03, T04, T05 }

export const lesson = 'For a successful idempotent mutation, preserve the original outcome as part of the retry contract. An exact retry must not derive its response from mutable stock that later operations can change. Keep failures unbound so a request can be retried after the condition is corrected.'

export function ticket(id) {
  const current = tickets[id]
  if (!current) throw new TypeError('Unknown inventory ticket')
  return {
    id,
    headline: current.headline,
    request: current.request,
    summary: current.summary,
    path,
    expect: 'review',
    task: { title: current.title + '\n\n' + current.request, criteria: current.criteria, files, checks },
    acceptance: current.acceptance,
  }
}

export async function reference(id, scenario = 'reference') {
  return (await import('./project/reference.mjs')).reference(id, scenario)
}

export async function grade(id, files, options) {
  return (await import('./project/evaluator/grade.mjs')).grade(id, files, options)
}
