import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import vm from 'node:vm'

let input = ''
const payload = await new Promise((resolve, reject) => {
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    input += chunk
    const end = input.indexOf('\n')
    if (end < 0) return
    process.stdin.pause()
    try { resolve(JSON.parse(input.slice(0, end))) } catch { reject(Error('Invalid driver input')) }
  })
  process.stdin.on('error', reject)
})

const context = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
  microtaskMode: 'afterEvaluate',
})
let module
try {
  module = new vm.SourceTextModule(payload.source, { context })
  await module.link(() => { throw Error('Service imports are disabled') })
  await module.evaluate({ timeout: 800 })
} catch {
  process.stdout.write(JSON.stringify({ candidateRejected: true }) + '\n')
  process.exit(0)
}
if (typeof module.namespace.handle !== 'function') {
  process.stdout.write(JSON.stringify({ candidateRejected: true }) + '\n')
  process.exit(0)
}
context.handle = module.namespace.handle

const db = new DatabaseSync(payload.database)
db.exec('CREATE TABLE IF NOT EXISTS inventory_state (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)')
db.prepare('INSERT OR IGNORE INTO inventory_state (id, data) VALUES (1, ?)').run('null')
const readState = db.prepare('SELECT data FROM inventory_state WHERE id = 1')
const writeState = db.prepare('UPDATE inventory_state SET data = ? WHERE id = 1')
let server
let closed = false

function send(response, status, body) {
  const json = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json) })
  response.end(json)
}

function serviceResult(state, request) {
  context.input = JSON.stringify({ state, request })
  const output = vm.runInContext('JSON.stringify(handle(JSON.parse(input).state, JSON.parse(input).request))', context,
    { timeout: 800 })
  if (typeof output !== 'string') throw Error('Service returned an unserializable value')
  const result = JSON.parse(output)
  if (!result || !Number.isInteger(result.status) || result.status < 100 || result.status > 599 ||
      !Object.hasOwn(result, 'state') || !Object.hasOwn(result, 'body')) throw Error('Service response shape is invalid')
  return result
}

server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  if (url.pathname === '/__lab/health' && request.method === 'GET') return send(response, 200, { ready: true })
  if (url.pathname === '/__lab/reset' && request.method === 'POST') {
    db.prepare('UPDATE inventory_state SET data = ? WHERE id = 1').run('null')
    return send(response, 200, { reset: true })
  }
  if (url.pathname === '/__lab/close' && request.method === 'POST') {
    send(response, 200, { closed: true })
    if (!closed) {
      closed = true
      server.close(() => {
        db.close()
        process.exitCode = 0
      })
    }
    return
  }

  let raw = ''
  try {
    for await (const part of request) {
      raw += part
      if (Buffer.byteLength(raw) > 64 * 1024) return send(response, 413, { error: 'request_too_large' })
    }
  } catch {
    return send(response, 400, { error: 'invalid_request' })
  }
  let body = null
  try { if (raw) body = JSON.parse(raw) } catch { return send(response, 400, { error: 'invalid_request' }) }
  const inputRequest = { method: request.method, path: url.pathname,
    query: Object.fromEntries(url.searchParams.entries()), body }

  try {
    db.exec('BEGIN IMMEDIATE')
    const state = JSON.parse(readState.get().data)
    const result = serviceResult(state, inputRequest)
    const emptyInitialization = state === null && result.state && typeof result.state === 'object' &&
      !Array.isArray(result.state) && Object.values(result.state).every(value => Array.isArray(value) && !value.length)
    if (result.status >= 400 && !isDeepStrictEqual(state, result.state) && !emptyInitialization) {
      throw Error('Failure changed service state')
    }
    const serialized = JSON.stringify(result.state)
    if (serialized === undefined) throw Error('Service state is not JSON')
    writeState.run(result.status >= 400 && emptyInitialization ? 'null' : serialized)
    db.exec('COMMIT')
    send(response, result.status, result.body)
  } catch (error) {
    try { db.exec('ROLLBACK') } catch (rollbackError) {
      process.stderr.write('Inventory SQLite rollback failed: ' + rollbackError.name + '\n')
    }
    send(response, 500, { error: 'service_error' })
  }
})

server.on('error', error => {
  process.stderr.write('Inventory loopback failed: ' + error.code + '\n')
  process.exit(1)
})
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ port: server.address().port }) + '\n')
})

process.once('SIGTERM', () => {
  if (server?.listening) server.close()
  if (!closed) {
    closed = true
    db.close()
  }
  process.exit(0)
})
