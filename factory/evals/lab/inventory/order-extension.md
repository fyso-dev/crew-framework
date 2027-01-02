# Inventory order extension

This specification adds an advanced order workflow to the existing inventory
contract. It keeps the twelve `orderCases()` vectors as the initial level. The
new level tests compatible migration, dated stock lots, reserved orders,
shipping, cancellation, returns, durable retries and reconciliation.

The service remains a pure synchronous `handle(state, request)` module. The
trusted host owns SQLite, HTTP, serialization and transaction boundaries. The
candidate service receives JSON values and returns JSON values. It has no clock,
filesystem, database or network access of its own.

## Versioned request envelope

The common envelope stays `{method, path, query, body}`. Time-dependent v3
operations also receive `now`, an RFC 3339 UTC timestamp supplied by the
trusted host. `now` is not accepted from a URL or body. A request that requires
time must reject a missing or malformed `now` with `400 invalid_request`.
Comparison uses instants, not local time or string ordering.

All objects are closed shapes unless this specification explicitly says
otherwise. Unknown query or body fields return `400`. All nested line and
allocation input objects are closed. Arrays that name products, warehouses or
lines reject duplicates. IDs and keys are compared as opaque strings without
trimming or case folding. Keys must be nonempty and not whitespace-only.

The initial v2 contract and its twelve vectors remain unchanged and run from a
fresh v2 state. Advanced v3 cases run separately, start from a persisted v1
state, migrate it, then use v3 routes. The new operations use `/v3` so persisted
v2 retry receipts cannot be interpreted as v3 replies. The default errors
remain `400 invalid_request`, `404 not_found`, `409 conflict`, and
`422 insufficient_stock`.

The initial vectors are the `orderCases()` export in
[`project/evaluator/order-cases.mjs`](project/evaluator/order-cases.mjs). Their
coverage is part of the v2 baseline, not a replacement for the advanced v3
level.

| Case | Contract behavior |
| --- | --- |
| `split` | Allocate a multi-product order across warehouse priorities and read the resulting stock. |
| `atomic` | Roll back an order when a later line cannot be filled, then allow a valid order. |
| `retry-after-failure` | Leave a failed key unbound, accept a corrected retry, and replay it after restart. |
| `strict-fields` | Reject unknown top-level request and query fields without binding the key. |
| `strict-nested` | Reject extra nested fields, duplicate lines and warehouses, and invalid metadata. |
| `order-replay` | Preserve the original order receipt across stock changes and restart. |
| `key-scope` | Scope keys by client and operation; reject a changed payload in the same scope. |
| `return-origin` | Return stock to its original warehouse and update the order view. |
| `return-overflow` | Reject a return that would overflow stock without binding its key or mutating balances. |
| `return-replay` | Replay a prior return using current cumulative totals without returning twice, including after restart. |
| `metadata` | Accept only string-valued return metadata and reject other extra fields. |
| `ownership` | Conceal orders from other clients and allow a later valid owner request with that key. |

Each vector starts with no state, creates the same two clients, two products
and two warehouses, and seeds the same stock. The vectors are bounded v2
HTTP sequences. They do not prescribe the advanced v3 schema or migration
behavior.

## Migration from v1 state

An unversioned persisted state or `schemaVersion: 1` is the existing inventory
state with product, warehouse and client records, aggregate stock pairs, and
optional reservation, key and transfer arrays. The host starts migration inside
the same SQLite write transaction that stores the first v3 mutation.

Migration must preserve every catalog record, legacy receipt and idempotency
record. It converts each nonzero aggregate stock pair into one deterministic
legacy lot with that quantity, its original product and warehouse, and no
expiration. A zero pair creates no lot. It must not infer new v3 orders or
shipments from old reservations or transfers. The migrated aggregate for each
pair must equal the pre-migration stock exactly. Repeating migration after a
committed migration is a no-op. The schema marker advances only in the same
transaction as all converted data. Unsupported or internally inconsistent
state is rejected without partially upgrading the database.

New state records `schemaVersion: 3`. Legacy and v3 idempotency records retain
their original operation and contract version. An old key cannot accidentally
replay as a new operation, and an existing legacy receipt is never rewritten
into a different response shape.

## Lots and the explicit clock

`POST /v3/lots` accepts exactly
`{id, productId, warehouseId, quantity, expiresAt?}`. `id` is a unique lot ID,
`quantity` is a positive safe integer, and `expiresAt` is either absent or a
valid UTC timestamp later than `now`. The service records `receivedAt: now`.
Success is `201` with `{id, productId, warehouseId, receivedAt, expiresAt,
onHand, reserved}`. `expiresAt` is `null` for a lot without an expiry.

`GET /v3/lots` requires `productId` and `warehouseId` query strings and `now`.
It returns `200 {items:[...]}` sorted by receipt time, then lot ID. Each item
contains `{id, productId, warehouseId, receivedAt, expiresAt, onHand,
reserved, available}`. `available` is zero for an expired lot and otherwise
`onHand - reserved`.

For an order, warehouses are considered in the caller's stated priority. Within
each warehouse, eligible lots are consumed FIFO by `receivedAt`, then lot ID.
A lot with `expiresAt <= now` is ineligible. The service never allocates zero
quantities. If the requested quantity cannot be covered by the eligible lots
across the listed warehouses, the whole order fails with `422` and changes no
lot, counter or key.

## v3 orders and reservations

`POST /v3/orders` accepts exactly
`{clientId, key, warehouses, lines, expiresAt?}`. `warehouses` is a nonempty
ordered list of distinct existing warehouse IDs. `lines` is a nonempty ordered
list of distinct `{productId, quantity}` objects. Every quantity is a positive
safe integer. If supplied, order `expiresAt` must be later than `now`.

The service allocates each line in order, using warehouse priority and the lot
FIFO rule above. The operation is all-or-nothing across every line. On success
it creates the next global order ID, `o1`, `o2`, and so on, and returns `201`
with `{id, clientId, allocations}`. Each allocation is
`{productId, warehouseId, lotId, quantity}` in line, warehouse and lot order.
Order IDs advance only for committed successful orders.

The order keeps a durable reservation against the exact lots in its allocations.
Its effective reservation deadline is the earliest of its explicit expiry and
the expiry of any allocated lot. At that deadline the order's unshipped
reservation expires as one atomic unit. A partial shipment remains recorded;
only the unshipped portion is released. Expiration uses `now >= deadline`.

Order `status` is exactly one of `reserved`, `partially_shipped`, `shipped`,
`cancelled` or `expired`. It starts as `reserved`, becomes `partially_shipped`
after a shipment smaller than the outstanding quantity, and becomes `shipped`
when every ordered unit has shipped. Explicit cancellation and deadline expiry
set their respective terminal status, even when some units were already
shipped. Shipped quantities remain eligible for return in either terminal
status. A fully shipped order cannot be cancelled.

`GET /v3/orders/{id}?clientId=...` returns `200` with
`{id, clientId, status, items, allocations}`. The order must belong to the
client. `items` preserve input line order and contain
`{productId, ordered, shipped, returned, returnable}` where
`returnable = shipped - returned`. `allocations` preserve allocation order and
contain `{productId, warehouseId, lotId, allocated, shipped, returned,
reserved}`. A missing order or a non-owner returns `404` with no disclosure.

## Expiration, cancellation and shipping

`POST /v3/expiry` accepts an empty body and requires `now`. It expires every
due active order in deterministic order by deadline, then order ID. It releases
all unshipped reservations from their original lots exactly once. It returns
`200 {expired:[{orderId, released:[{productId, warehouseId, lotId, quantity},...]}]}`.
The list and each release list use the stored order/allocation order. Repeating
the sweep at the same or a later time returns no already expired order again.

`POST /v3/orders/{id}/cancel` accepts exactly `{clientId, key}` and requires
`now`. For an active order it releases all unshipped reserved quantities to
their original lots and returns `200 {orderId, status:'cancelled', released}`.
Shipped units remain shipped and can still be returned. A completed, cancelled,
or expired order cannot release stock again. If its effective deadline has
passed, cancellation returns `409 conflict`; the caller can run the explicit
expiry operation. A missing order or wrong owner returns `404`.

`POST /v3/orders/{id}/ship` accepts exactly
`{clientId, key, lines:[{productId, quantity},...]}` and requires `now`. Lines
are distinct positive quantities. Shipping is all-or-nothing for the request
and cannot exceed that order's unshipped reservation for any product. It
consumes the reserved amount from its stored lot allocations in their original
order, decrements both `onHand` and `reserved`, and records the lot for each
shipped quantity. A due or terminal order cannot be shipped. Success is `201`
with `{orderId, shipments:[{productId, warehouseId, lotId, quantity},...]}`.
One order may have multiple successful partial shipments until it is shipped
or cancelled/expired.

## Returns to source lots

`POST /v3/orders/{id}/returns` accepts exactly
`{clientId, key, productId, quantity, metadata?}` and requires `now`. Quantity
is positive and cannot exceed the product's cumulative shipped-minus-returned
amount. It restores each unit to the exact lot from which that shipped unit
came. For deterministic allocation, a return walks shipped allocations in
reverse shipment order and reverse allocation order. It does not create a new
lot or extend an expiry date. Stock returned to a lot that has expired remains
on hand but is not sellable.

Success on a new return is `201`
`{orderId, productId, returned, returnable}`. `returned` is the cumulative
amount returned for that product, and `returnable` is the remaining amount
that may be returned. A later return can therefore change the body seen by a
replay of an earlier return key. A replay returns `200` with the current
cumulative values and never restores the units a second time.

`metadata`, when present, is the only open extension point. It must be an
object whose own values are strings. Its keys and string contents are opaque,
and it has no effect on inventory, ownership or response fields. It is part of
the canonical request identity, so a retry must repeat the same metadata.
Nested objects, arrays and non-string values are invalid. No other route accepts
unknown fields.

## Durable idempotency and concurrency

The key namespace is `(clientId, operation, key)`, not order ID. Separate
operations include `order`, `cancel`, `ship` and `return`. Each successful
record stores the API contract version, a normalized request, and the durable
result needed for replay. Exact replay keeps the operation's original semantic
response; a return replay is the stated exception and reports current cumulative
return totals. Reusing a key for different content, a different resource, or a
different version of the same operation returns `409`. Failed validation,
missing-resource, insufficient-stock and overflow requests do not bind a key.

The trusted host wraps each state transition in one SQLite transaction. It
serializes competing writes or uses a compare-and-swap revision so concurrent
requests cannot reserve or ship the same unit twice. A same-key race has one
committed outcome; an identical loser replays it and a different-payload loser
gets `409`. A different-key race for the last available unit yields one success
and one `422`. Persisting the result, key binding, counters, lot balances and
order record is one commit. A crash before commit leaves none of them visible.

## Reconciliation invariants

For every product and warehouse pair:

- `onHand` equals the sum of the pair's lots' physical on-hand quantities.
- `reserved` equals outstanding reservations held by active orders for those
  lots, and never exceeds `onHand`.
- `available` equals the sum of `onHand - reserved` for unexpired lots at the
  supplied clock; expired physical stock is not sellable.
- Every successful order line equals the sum of its lot allocations.
- Every shipment is no greater than its preceding unshipped reservation.
- Every return is no greater than shipped minus returned, and every returned
  unit is credited to its original lot.
- All stored and derived quantities are safe integers in range. Overflow or a
  mismatch aborts the entire transition.
- Reconciliation counts are recomputable from order, allocation, shipment,
  return and lot records; cached totals are not authoritative.

`GET /v3/reconciliation` requires an empty query and a trusted `now` in the
request envelope. It returns
`{pairs:[{productId, warehouseId, onHand, reserved, available, expiredOnHand},...],
orders:{reserved, partially_shipped, shipped, cancelled, expired}}`, with pairs
sorted by product ID then warehouse ID. It does not repair data. A mismatch is
reported as a conflict by the evaluator and must not be hidden by rewriting
history.

## Adversarial coverage

The initial twelve order vectors stay intact. Advanced evaluation should add
cases for these behaviors without embedding a particular hidden fixture in the
candidate prompt:

- Migrate a legacy state with absent optional arrays, zero and nonzero stock,
  and existing retry records; restart between migration and replay.
- Exercise equal receipt times, expired and unexpired lots, warehouse priority,
  and a later line that cannot be filled after an earlier line was tentatively
  allocated. Confirm rollback with a reconciliation read.
- Race two different clients/keys for a final unit, then race two identical
  requests and two different payloads under one key.
- Sweep at the exact deadline, repeat the sweep, cancel just before and just
  after expiry, and ship after an allocated lot expires.
- Ship partially across multiple original lots, return in more than one call,
  restart, replay an earlier return after a later return, and verify the source
  lot ledger and aggregate totals.
- Probe duplicate lines/warehouses, unknown fields at each nesting level,
  malformed clocks, a `metadata` value of each JSON type, and exact integer
  boundaries.

## Transferable lesson

For any retried state-changing operation, define one canonical operation scope
and request identity, validate it before a second mutation, and persist the
key, contract version and outcome atomically with the state change. A failed
attempt must leave the key available. Replays must follow the operation's
documented response semantics even when later state has moved. This principle
applies across reservations, cancellation, shipment and return without relying
on a particular product, order or fixture.

## Controlled memory comparison

Compare four configurations: one integrated task and three ordered PR tasks,
each with memory disabled and with one transferable lesson enabled. For each
comparison pair use the same model and effort, prompt, tool and turn limits,
seed revision, evaluator and deterministic clock. Start both arms from fresh
workspaces and fresh SQLite databases. Do not share transcripts, generated
artifacts or state between arms. The memory arm receives only the lesson above;
the no-memory arm receives the same project specification without prior lesson
context.

Repeat each configuration at least three times, preferably five. Randomize the
order of the paired runs, hold provider and actual model version constant within
each pair, and record any failed or incomplete run instead of silently rerunning
it. Keep the public and external evaluator blind to the memory arm. Compare
first-pass acceptance, retained regression coverage, atomicity, replay behavior,
migration, reconciliation, review findings, retries and tool/time cost. Report
per-run results and paired aggregate results; do not attribute a difference to
memory from one sample or from changing the model, task decomposition, budget
or initial state at the same time.
