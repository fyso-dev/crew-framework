import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const driver = fileURLToPath(new URL('./driver.mjs', import.meta.url))
const knownTickets = ['T01', 'T02', 'T03', 'T04', 'T05']
const cancellationTickets = new Set(['T04', 'T05'])
const resourceNames = ['/products', '/warehouses', '/clients', '/stock', '/reservations', '/transfers']
const simpleId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const errors = { notFound: { error: 'not_found' }, conflict: { error: 'conflict' } }

export function validRegressions(text, ticketId, invalid) {
  const fail = (scenario, step) => {
    invalid?.({ reason: 'suite-invalid', scenario, step })
    return null
  }
  if (!knownTickets.includes(ticketId)) return fail()
  let scenarios
  try { scenarios = JSON.parse(text) } catch { return fail() }
  if (!Array.isArray(scenarios) || !scenarios.length || scenarios.length > 50) return fail()
  const names = new Set()
  let hasContractRoute = false
  for (const [scenarioIndex, scenario] of scenarios.entries()) {
    if (typeof scenario?.name !== 'string' || !scenario.name.trim() || names.has(scenario.name) ||
        !Array.isArray(scenario.steps) || !scenario.steps.length || scenario.steps.length > 25) return fail(scenarioIndex)
    names.add(scenario.name)
    for (const [stepIndex, step] of scenario.steps.entries()) {
      if (!Array.isArray(step) || step.length !== 2) return fail(scenarioIndex, stepIndex)
      const [request, expected] = step
      if (!request || typeof request.method !== 'string' || typeof request.path !== 'string' || !expected || !Number.isInteger(expected.status) ||
          expected.status < 100 || expected.status > 599 || !Object.hasOwn(expected, 'body')) return fail(scenarioIndex, stepIndex)
      const contractRoute = publicRoute(ticketId, request.method, request.path)
      const notFound = expected.status === 404 && isDeepStrictEqual(expected.body, errors.notFound)
      const conflict = expected.status === 409 && isDeepStrictEqual(expected.body, errors.conflict)
      const safeNegative = (notFound && safeNotFoundProbe(ticketId, request.method, request.path)) ||
        (conflict && safeCancellationConflict(ticketId, request.method, request.path))
      if (!contractRoute && !safeNegative) return fail(scenarioIndex, stepIndex)
      if (contractRoute) hasContractRoute = true
      if ((request.query !== undefined && (!request.query || typeof request.query !== 'object' || Array.isArray(request.query))) ||
          (request.body !== undefined && JSON.stringify(request.body) === undefined)) return fail(scenarioIndex, stepIndex)
    }
  }
  return hasContractRoute ? scenarios : fail()
}

function contractPath(ticketId, path) {
  let parsed
  try { parsed = new URL(path, 'http://127.0.0.1') } catch { return false }
  if (parsed.origin !== 'http://127.0.0.1' || parsed.search || parsed.hash || parsed.pathname !== path) return false
  const allowed = {
    T01: ['/products', '/warehouses', '/clients', '/stock'],
    T02: ['/products', '/warehouses', '/clients', '/stock', '/reservations'],
    T03: ['/products', '/warehouses', '/clients', '/stock', '/reservations'],
    T04: ['/products', '/warehouses', '/clients', '/stock', '/reservations'],
    T05: ['/products', '/warehouses', '/clients', '/stock', '/reservations', '/transfers'],
  }[ticketId]
  return allowed.includes(parsed.pathname)
}

function safeProbePath(path) {
  return path.length <= 128 && path.startsWith('/') && !path.startsWith('//') && !/[^a-zA-Z0-9_/-]/.test(path)
}

function safeCancellationConflict(ticketId, method, path) {
  if (!cancellationTickets.has(ticketId) || method !== 'POST' || !safeProbePath(path)) return false
  const parts = path.split('/')
  return parts.length === 4 && parts[0] === '' && parts[1] === 'reservations' &&
    simpleId.test(parts[2]) && parts[3] === 'cancel'
}

function safeNotFoundProbe(ticketId, method, path) {
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method) || !safeProbePath(path)) return false
  if (path === '/') return method === 'GET'
  const parts = path.slice(1).split('/')
  const [resource, id, action, extra] = parts
  const root = '/' + resource
  if (parts.length === 1) {
    if (contractPath(ticketId, root)) return true
    // The complete API has no future ticket routes to reserve. A negative POST
    // still needs an exact not_found response and cannot count as route coverage.
    if (method !== 'GET' && !(ticketId === 'T05' && method === 'POST')) return false
    if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(resource)) return false
    const normalized = root.toLowerCase()
    return resourceNames.includes(normalized) ? contractPath(ticketId, normalized) : true
  }
  if (!contractPath(ticketId, root)) return false
  if (parts.length === 2) return simpleId.test(id) || (method === 'GET' && id === '')
  if (!cancellationTickets.has(ticketId) || resource !== 'reservations' || action !== 'cancel') return false
  if (parts.length === 3) return simpleId.test(id) || (method === 'POST' && id === '')
  return parts.length === 4 && method === 'POST' && simpleId.test(id) && simpleId.test(extra)
}

function publicRoute(ticketId, method, path) {
  let parsed
  try { parsed = new URL(path, 'http://127.0.0.1') } catch { return false }
  let decoded
  try { decoded = decodeURIComponent(parsed.pathname) } catch { return false }
  if (parsed.origin !== 'http://127.0.0.1' || parsed.search || parsed.hash || parsed.pathname !== path || path.includes('\\') ||
      path.startsWith('//') || decoded.startsWith('/__lab')) return false
  const allowed = {
    T01: ['POST /products', 'GET /products', 'POST /warehouses', 'GET /warehouses', 'POST /clients', 'GET /clients', 'PUT /stock', 'GET /stock'],
    T02: ['POST /products', 'GET /products', 'POST /warehouses', 'GET /warehouses', 'POST /clients', 'GET /clients', 'PUT /stock', 'GET /stock', 'POST /reservations', 'GET /reservations'],
    T03: ['POST /products', 'GET /products', 'POST /warehouses', 'GET /warehouses', 'POST /clients', 'GET /clients', 'PUT /stock', 'GET /stock', 'POST /reservations', 'GET /reservations'],
    T04: ['POST /products', 'GET /products', 'POST /warehouses', 'GET /warehouses', 'POST /clients', 'GET /clients', 'PUT /stock', 'GET /stock', 'POST /reservations', 'GET /reservations'],
    T05: ['POST /products', 'GET /products', 'POST /warehouses', 'GET /warehouses', 'POST /clients', 'GET /clients', 'PUT /stock', 'GET /stock', 'POST /reservations', 'GET /reservations', 'POST /transfers'],
  }[ticketId]
  return allowed.includes(method + ' ' + parsed.pathname) ||
    (['T04', 'T05'].includes(ticketId) && method === 'POST' && /^\/reservations\/r[1-9]\d*\/cancel$/.test(parsed.pathname))
}

export async function start(source, database, directory) {
  const args = ['--experimental-vm-modules', '--max-old-space-size=64']
  const flags = process.allowedNodeEnvironmentFlags
  if (flags.has('--permission') && flags.has('--allow-net') && flags.has('--allow-fs-read') && flags.has('--allow-fs-write')) {
    args.push('--permission', '--allow-fs-read=' + driver, '--allow-fs-write=' + directory, '--allow-net=127.0.0.1')
  } else if (flags.has('--experimental-permission') && flags.has('--allow-fs-read') && flags.has('--allow-fs-write')) {
    args.push('--experimental-permission', '--allow-fs-read=' + driver, '--allow-fs-write=' + directory)
  }
  const child = spawn(process.execPath, [...args, driver], {
    cwd: directory, env: { PATH: process.env.PATH || '/usr/bin:/bin', TMPDIR: directory, LANG: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })
  child.stdin.end(JSON.stringify({ source, database }) + '\n')
  const lines = createInterface({ input: child.stdout })
  let timer
  const ready = new Promise((resolve, reject) => {
    // Starting Node on a loaded host can take seconds. An early failure does not wait for this limit.
    timer = setTimeout(() => reject(Error('driver start timeout')), 15_000)
    lines.once('line', line => {
      try { resolve(JSON.parse(line)) } catch { reject(Error('driver start failed')) }
    })
    child.once('error', reject)
    child.once('exit', code => { if (code !== 0) reject(Error('driver exited ' + code + ': ' + stderr)) })
  }).finally(() => clearTimeout(timer))
  let address
  try { address = await ready } catch (error) {
    child.kill('SIGKILL')
    throw error
  }
  if (address.candidateRejected) return { candidateRejected: true, child,
    async close() {
      if (child.exitCode === null) child.kill('SIGTERM')
      if (child.exitCode === null) await Promise.race([
        new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 500)),
      ])
      if (child.exitCode === null) child.kill('SIGKILL')
    } }
  if (!Number.isInteger(address.port)) {
    child.kill('SIGKILL')
    throw Error('Inventory evaluator did not provide an HTTP port')
  }
  const url = 'http://127.0.0.1:' + address.port
  async function send(method, path, body) {
    const response = await fetch(url + path, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(1500),
    })
    // Fetch exposes no body for 204, 205 and 304. Keep decoding errors for responses that do have a body.
    return { status: response.status, body: response.body === null ? null : await response.json() }
  }
  return {
    child,
    send,
    async reset() { return (await send('POST', '/__lab/reset')).status === 200 },
    async close() {
      try { await send('POST', '/__lab/close') } catch (error) { child.kill('SIGTERM') }
      if (child.exitCode === null) {
        await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 1200))])
      }
      if (child.exitCode === null) child.kill('SIGKILL')
    },
  }
}

export async function regressionPass(server, tests, { failed, signal } = {}) {
  let scenarioCount = 0
  let stepCount = 0
  let passed = true
  let firstFailure
  const markFailure = (reason, scenario, step) => {
    passed = false
    if (firstFailure) return
    firstFailure = reason
    failed?.({ reason, scenario, step })
  }
  for (const [scenarioIndex, scenario] of tests.entries()) {
    signal?.throwIfAborted()
    let reset
    try { reset = await server.reset() } catch { reset = false }
    if (!reset) {
      markFailure('reset-failed', scenarioIndex)
      continue
    }
    scenarioCount++
    for (const [stepIndex, [request, expected]] of scenario.steps.entries()) {
      signal?.throwIfAborted()
      const target = request.path + (request.query ? '?' + new URLSearchParams(request.query) : '')
      let actual
      try { actual = await server.send(request.method, target, request.body) } catch {
        markFailure('request-failed', scenarioIndex, stepIndex)
        continue
      }
      stepCount++
      if (actual.status !== expected.status) {
        markFailure('status-mismatch', scenarioIndex, stepIndex)
      } else if (!isDeepStrictEqual(actual.body, expected.body)) {
        markFailure('body-mismatch', scenarioIndex, stepIndex)
      }
    }
  }
  return { passed, scenarioCount, stepCount, ...(firstFailure ? { firstFailure } : {}) }
}
