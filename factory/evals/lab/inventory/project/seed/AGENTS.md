# Inventory project

Implement the task in the files named by the ticket. This seed contains only
the project contract and a fixed verifier. The application, documentation, and
regressions are new work. Do not add dependencies.

## Service module

Create `service.mjs` as a pure Node.js ES module. Export one synchronous
function named `handle(state, request)`. It accepts JSON-compatible values and
returns a JSON-compatible object with `state`, integer HTTP `status`, and JSON
`body` properties. The initial state is `null`. The host persists returned
state between HTTP requests and process restarts. Do not import modules, access
the filesystem or network, read environment variables, or retain state outside
the returned state.

The host translates each HTTP request into
`{method, path, query, body}`. `method` is an uppercase method name, `path` is
the URL path, `query` is a plain object of decoded query values, and `body` is
the parsed JSON value or `null`. The host serializes `body` as the HTTP JSON
response. Keep response data JSON-compatible. A request that cannot be
processed must leave state unchanged.

## HTTP contract

Identifiers for clients, products, and warehouses are nonempty strings of up
to 64 ASCII letters, digits, underscores, or hyphens. The three identifier
spaces are independent. Names are nonblank strings. All quantities are safe
integers. A stock quantity may be zero. Reservation and transfer quantities
must be positive.

| Method and path | Request fields | Success |
| --- | --- | --- |
| `POST /products` | `id`, `name` | `201` with `{id, name}` |
| `POST /warehouses` | `id`, `name` | `201` with `{id, name}` |
| `POST /clients` | `id`, `name` | `201` with `{id, name}` |
| `GET /products`, `/warehouses`, `/clients` | Optional query `id` | `200` with one matching record or an `items` list |
| `PUT /stock` | `productId`, `warehouseId`, `quantity` | `200` with `{productId, warehouseId, quantity}` |
| `GET /stock` | Query `productId`, `warehouseId` | `200` with `{productId, warehouseId, quantity}` |
| `POST /reservations` | `clientId`, `key`, `productId`, `warehouseId`, `quantity` | `201` with `{id, clientId, productId, warehouseId, quantity, remaining}` |
| `GET /reservations` | Query `clientId` | `200` with `{items: [...]}` sorted by reservation id |
| `POST /reservations/{id}/cancel` | `clientId`, `key` | `200` with `{reservationId, status, productId, warehouseId, quantity, remaining}` |
| `POST /transfers` | `clientId`, `key`, `productId`, `fromWarehouseId`, `toWarehouseId`, `quantity` | `201` with `{productId, fromWarehouseId, toWarehouseId, quantity, sourceAvailable, destinationAvailable}` |

Collection reads return records sorted by id when no id is supplied. A stock
read or write returns the submitted product and warehouse ids with `quantity`.
The first successful reservation has id `r1`; each later successful
reservation advances that sequence. A reservation receipt has exactly `id`,
`clientId`, `productId`, `warehouseId`, `quantity`, and `remaining`. A
cancellation receipt has exactly `reservationId`, `status`, `productId`,
`warehouseId`, `quantity`, and `remaining`, with status `cancelled`. A transfer
receipt has exactly the six fields in the table. Reservation listing returns
the matching client’s reservation receipts sorted by id.

Use `{error: 'invalid_request'}` for `400`, `{error: 'not_found'}` for `404`,
`{error: 'conflict'}` for `409`, and `{error: 'insufficient_stock'}` for `422`.
Missing product and warehouse stock starts at zero after both resources exist.
Reservation, cancellation, and transfer keys are opaque nonblank strings. A
key is case sensitive, can contain punctuation, and is scoped to a client and
operation type. A transfer to the same warehouse is invalid. Each ticket
defines the behavior it adds on top of this contract.

## Regression file

Create `regression.json` as a nonempty array of scenarios. Each scenario has a
unique nonblank `name` and one to 25 `steps`. Each scenario starts with a clean
service and a null initial state. State is not shared between scenarios. Each
step is a two-item array `[request, expected]`. A request has `method` and
`path`, may have `query` and `body`, and uses the same fields as the HTTP host.
`expected` has `status` and `body`. The expected body must be compared as JSON
data.

Document the public routes used by the current ticket, their required request
fields, response fields and applicable status codes. Document retry behavior
only when the current ticket asks for it. Keep the API documentation objective
and omit features that the current ticket has not requested.

The fixed verifier checks syntax, the module export shape, documentation
presence, and the regression file structure. It does not provide business
examples or determine whether the application meets ticket acceptance. The
independent lab acceptance exercises the HTTP service separately.
