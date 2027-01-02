import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { reference } from '../evals/lab/inventory/case.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyTrace } from '../evals/lab/evidence/validation.mjs'
import { readActivity } from '../evals/lab/evidence/activity.mjs'
import { grade, regressionPass, validRegressions } from '../evals/lab/inventory/project/evaluator/grade.mjs'

test('validation trace keeps only bounded HTTP evidence and recomputes outcomes', () => {
  const checks = { 'warehouse-stock': false }
  const rows = [{ id: 'http-warehouse-stock', acceptanceKey: 'warehouse-stock', channel: 'http', mode: 'revalidation', steps: [{
    request: { method: 'GET', path: '/stock', query: { productId: 'p', warehouseId: 'w' } },
    expected: { status: 200, body: { productId: 'p', warehouseId: 'w', quantity: 8 } },
    observed: { status: 200, body: { productId: 'p', warehouseId: 'w', quantity: 8, private: 'candidate output' } },
  }] }]
  const safe = verifyTrace('T01', checks, rows, 'revalidation')
  assert.equal(safe[0].passed, false)
  assert.equal(safe[0].steps[0].observed.extraFieldCount, 1)
  assert.equal(JSON.stringify(safe).includes('candidate output'), false)
  const reread = verifyTrace('T01', checks, safe, 'revalidation')
  assert.equal(reread[0].passed, false)
  assert.equal(reread[0].steps[0].observed.extraFieldCount, 1)
  assert.equal(JSON.stringify(reread).includes('candidate output'), false)
  assert.throws(() => verifyTrace('T01', checks, [{ ...rows[0], steps: [{ ...rows[0].steps[0], request: { method: 'POST', path: '/__lab/reset' } }] }], 'revalidation'))
})

test('validation trace keeps failed acceptance visible when one independent check passed', () => {
  const checks = { 'warehouse-stock': false }
  const passed = { id: 'sqlite-restart-warehouse-stock', acceptanceKey: 'warehouse-stock', channel: 'sqlite-restart', mode: 'revalidation', steps: [
    { request: { method: 'GET', path: '/stock', query: { productId: 'p', warehouseId: 'w' } },
      expected: { status: 200, body: { productId: 'p', warehouseId: 'w', quantity: 4 } },
      observed: { status: 200, body: { productId: 'p', warehouseId: 'w', quantity: 4 } } },
  ] }
  const missingRestart = { id: 'runtime-warehouse-stock', acceptanceKey: 'warehouse-stock', channel: 'runtime', mode: 'revalidation', passed: false }
  const safe = verifyTrace('T01', checks, [passed, missingRestart], 'revalidation')
  assert.deepEqual(safe.map(row => row.passed), [true, false])
  assert.equal(verifyTrace('T01', checks, safe, 'revalidation').length, 2)
})

test('grading preserves the documentation verdict when the candidate module throws on load', async () => {
  const files = await reference('T01')
  files['service.mjs'] = [
    "throw new Error('private module failure')",
    'export function handle(state) { return { state, status: 200, body: {} } }',
  ].join('\n')
  const mode = 'revalidation'
  const { checks, validations } = await grade('T01', files, { evidence: true, mode })
  assert.equal(checks.documentation, true)
  const runtimeChecks = Object.keys(checks).filter(key => key !== 'documentation')
  assert.ok(runtimeChecks.length > 0)
  assert.ok(runtimeChecks.every(key => checks[key] === false))
  assert.deepEqual(validations.find(row => row.acceptanceKey === 'documentation'), {
    id: 'documentation', acceptanceKey: 'documentation', channel: 'documentation', mode, passed: true,
  })
  assert.deepEqual(validations.filter(row => row.channel === 'runtime').map(row => row.acceptanceKey), runtimeChecks)
  assert.deepEqual(verifyTrace('T01', checks, validations, mode), validations)
  assert.doesNotMatch(JSON.stringify(validations), /private module failure/)
})

test('validation trace rejects unsupported modes, acceptance keys, and oversized data', () => {
  assert.throws(() => verifyTrace('T01', {}, [], 'live-ish'))
  assert.throws(() => verifyTrace('T01', { products: true }, [{ id: 'x', acceptanceKey: 'unknown', channel: 'runtime', mode: 'live', passed: true }], 'live'))
  assert.throws(() => verifyTrace('T01', { 'regression-suite': false }, [{ id: 'agent-regression', acceptanceKey: 'regression-suite',
    channel: 'agent-regression', mode: 'live', scenarioCount: 8, stepCount: 83, counts: 'candidate-says', passed: false }], 'live'))
  assert.throws(() => verifyTrace('T01', { 'regression-suite': false }, [{ id: 'agent-regression', acceptanceKey: 'regression-suite',
    channel: 'agent-regression', mode: 'live', scenarioCount: 8, stepCount: 83, firstFailure: 'private text', passed: false }], 'live'))
  assert.throws(() => verifyTrace('T01', { 'regression-suite': true }, [{ id: 'agent-regression', acceptanceKey: 'regression-suite',
    channel: 'agent-regression', mode: 'live', counts: 'observed', scenarioCount: 8, stepCount: 83, firstFailure: 'body-mismatch', passed: true }], 'live'))
})

test('regression execution reports completed HTTP counts and a safe first failure', async () => {
  let resetCalls = 0
  const requests = []
  const server = {
    async reset() { resetCalls++; return true },
    async send(method, target) {
      requests.push([method, target])
      return { status: 200, body: { value: target === '/one' ? 'different' : 'ok' } }
    },
  }
  const tests = [
    { name: 'first', steps: [
      [{ method: 'GET', path: '/one' }, { status: 200, body: { value: 'expected' } }],
      [{ method: 'GET', path: '/two' }, { status: 200, body: { value: 'ok' } }],
    ] },
    { name: 'second', steps: [[{ method: 'GET', path: '/three' }, { status: 200, body: { value: 'ok' } }]] },
  ]
  const result = await regressionPass(server, tests)
  assert.deepEqual(result, { passed: false, scenarioCount: 2, stepCount: 3, firstFailure: 'body-mismatch' })
  assert.equal(resetCalls, 2)
  assert.equal(requests.length, 3, 'later steps and scenarios still execute after a failed response')
  const safe = verifyTrace('T01', { 'regression-suite': false }, [{ id: 'agent-regression', acceptanceKey: 'regression-suite',
    channel: 'agent-regression', mode: 'live', counts: 'observed', ...result }], 'live')
  assert.equal(safe[0].counts, 'observed')
  assert.equal(safe[0].firstFailure, 'body-mismatch')
  assert.deepEqual(verifyTrace('T01', { 'regression-suite': false }, safe, 'live'), safe)
})

test('operator activity binds delivery to the exact private global job and published file', async t => {
  const project = mkdtempSync(join(tmpdir(), 'crew-activity-test-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const state = join(project, '.crew')
  const operator = join(state, 'operator-chat')
  mkdirSync(operator, { recursive: true, mode: 0o700 })
  const jobId = '6e5a9cd8-3987-4823-a39c-09e2cdb1aa25'
  const startedAt = Date.now() - 500
  const job = { id: jobId, scope: 'global', status: 'done', startedAt, tools: [
    { name: 'Bash', status: 'ok', input: 'private prompt' },
    { name: 'mcp__crew__crew_publish_project_status', status: 'ok', output: 'private markdown' },
  ] }
  const jobs = join(operator, 'jobs.json')
  writeFileSync(jobs, JSON.stringify({ workspace: realpathSync(project), jobs: [job] }), { mode: 0o600 })
  assert.deepEqual(await readActivity({ project, jobId }), { status: 'blocked', delivered: false, roles: [
    { role: 'operator', tools: [
      { name: 'Bash', calls: 1, ok: 1, errors: 0 },
      { name: 'mcp__crew__crew_publish_project_status', calls: 1, ok: 1, errors: 0 },
    ] },
  ], factoryLinks: [] })
  const published = join(operator, 'project-status.md')
  writeFileSync(published, 'private report body', { mode: 0o600 })
  utimesSync(published, new Date(), new Date())
  assert.equal((await readActivity({ project, jobId })).delivered, true)
  assert.equal((await readActivity({ project: join(project, '..'), jobId })).status, 'blocked')
  assert.equal((await readActivity({ project, jobId: 'different-job-id' })).delivered, false)
})

test('developer tools require a session started by this job and bound to this project', async t => {
  const project = mkdtempSync(join(tmpdir(), 'crew-activity-role-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const root = realpathSync(project)
  const state = join(root, '.crew')
  const operator = join(state, 'operator-chat')
  const launches = join(operator, 'launches')
  mkdirSync(launches, { recursive: true, mode: 0o700 })
  const jobId = '6e5a9cd8-3987-4823-a39c-09e2cdb1aa25'
  const operatorSession = '4b996c90-1ba6-469d-9b65-5c7cd9852c91'
  const devSession = '9c805fa8-ea30-423e-a4a7-0895c9f4a66a'
  const sessionName = 'inventory-review'
  writeFileSync(join(operator, 'sessions.json'), JSON.stringify({ [sessionName]: { chat: [], dev: [devSession] } }), { mode: 0o600 })
  writeFileSync(join(launches, `${sessionName}-${devSession}.json`), JSON.stringify({
    ticket: sessionName, sessionId: devSession, provider: 'claude', agent: 'reviewer', root, cwd: root,
    adapter: 'generic', spawnedAt: new Date().toISOString(),
  }), { mode: 0o600 })
  writeFileSync(join(operator, 'jobs.json'), JSON.stringify({ workspace: root, jobs: [{
    id: jobId, sessionId: operatorSession, scope: 'global', status: 'done', more: 1, tools: [],
  }] }), { mode: 0o600 })
  const oldConfigDir = process.env.CLAUDE_CONFIG_DIR
  const configDir = join(root, 'claude-config')
  const transcriptFolder = join(configDir, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(transcriptFolder, { recursive: true, mode: 0o700 })
  const transcript = (sessionId, events) => writeFileSync(join(transcriptFolder, `${sessionId}.jsonl`), events.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 })
  transcript(operatorSession, [
    { sessionId: operatorSession, cwd: root, type: 'system' },
    { sessionId: operatorSession, cwd: root, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'start-1', name: 'mcp__crew__crew_start_project_session', input: { session: sessionName, agent: 'reviewer', prompt: 'private agent prompt' } }] } },
    { sessionId: operatorSession, cwd: root, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'start-1', content: [{ type: 'text', text: JSON.stringify({ sessionId: devSession, session: sessionName, agent: 'reviewer' }) }] }] } },
  ])
  transcript(devSession, [
    { sessionId: devSession, cwd: root, type: 'system' },
    { sessionId: devSession, cwd: root, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'service.mjs' } }] } },
    { sessionId: devSession, cwd: root, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: [{ type: 'text', text: 'private file contents' }] }] } },
  ])
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    const activity = await readActivity({ project, jobId })
    assert.deepEqual(activity.roles, [
      { role: 'operator', tools: [{ name: 'mcp__crew__crew_start_project_session', calls: 1, ok: 1, errors: 0 }] },
      { role: 'reviewer', tools: [{ name: 'Read', calls: 1, ok: 1, errors: 0 }] },
    ])
    assert.equal(JSON.stringify(activity).includes('private'), false)
  } finally {
    if (oldConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = oldConfigDir
  }
})

test('regressions allow only exact public 404 probes alongside contract routes', () => {
  const product = { method: 'POST', path: '/products', body: { id: 'p', name: 'Widget' } }
  const notFound = { status: 404, body: { error: 'not_found' } }
  const scenario = (steps, name = 'fixed') => JSON.stringify([{ name, steps }])
  const baseline = [[product, { status: 201, body: { id: 'p', name: 'Widget' } }]]
  const probes = [
    [{ method: 'GET', path: '/otra' }, notFound],
    [{ method: 'GET', path: '/constructor' }, notFound],
    [{ method: 'GET', path: '/products/p' }, notFound],
    [{ method: 'DELETE', path: '/products' }, notFound],
  ]
  const protocolNegatives = [
    [{ method: 'GET', path: '/products/p' }, notFound],
    [{ method: 'GET', path: '/transfers' }, notFound],
    [{ method: 'GET', path: '/reservations/r1/cancel' }, notFound],
    [{ method: 'POST', path: '/stock' }, notFound],
  ]
  assert.ok(validRegressions(JSON.stringify([
    { name: 'catalog', steps: baseline }, { name: 'unknown-route', steps: probes },
    { name: 'protocol-negative-probes', steps: protocolNegatives },
  ]), 'T05'))
  assert.ok(validRegressions(JSON.stringify([
    { name: 'catalog', steps: baseline }, { name: 'unsupported-methods-and-subroutes', steps: [
      protocolNegatives[0], protocolNegatives[3],
    ] },
  ]), 'T01'))
  assert.equal(validRegressions(JSON.stringify([
    { name: 'catalog', steps: baseline }, { name: 'future-transfer-route', steps: [protocolNegatives[1]] },
  ]), 'T01'), null)
  assert.equal(validRegressions(scenario(probes), 'T01'), null, 'the whole suite must still cover its ticket contract')
  for (const request of [
    { method: 'POST', path: '/otra' },
    { method: 'GET', path: '/__lab/health' },
    { method: 'GET', path: '/unknown/subroute' },
    { method: 'GET', path: '/products/%2fadmin' },
    { method: 'POST', path: '/stock?mode=x' },
    { method: 'GET', path: 'https://example.test/otra' },
    { method: 'GET', path: '/a/../otra' },
    { method: 'TRACE', path: '/products' },
  ]) assert.equal(validRegressions(JSON.stringify([
    { name: 'catalog', steps: baseline }, { name: 'bad-probe', steps: [[request, notFound]] },
  ]), 'T01'), null, `${request.method} ${request.path}`)
  assert.equal(validRegressions(JSON.stringify([
    { name: 'catalog', steps: baseline }, { name: 'bad-delete', steps: [[{ method: 'DELETE', path: '/products' }, { status: 200, body: {} }]] },
  ]), 'T01'), null)
  assert.equal(validRegressions(JSON.stringify([
    { name: 'catalog', steps: baseline }, { name: 'arbitrary-404', steps: [[{ method: 'GET', path: '/products/p' }, { status: 404, body: { error: 'not_found', private: 'text' } }]] },
  ]), 'T01'), null)
  assert.equal(scenario(probes).includes('private'), false)
})


test('the complete API can verify an exact 404 on an unknown top-level POST without gaining coverage', async () => {
  const baseline = [{ method: 'GET', path: '/products' }, { status: 200, body: { items: [] } }]
  const missing = { status: 404, body: { error: 'not_found' } }
  const probe = (path, expected = missing) => [{ method: 'POST', path, body: null }, expected]
  const suite = (...steps) => JSON.stringify([{ name: 'public routes', steps }])
  const text = suite(baseline, probe('/unknown'))
  const tests = validRegressions(text, 'T05')
  assert.ok(tests)
  const observed = []
  const server = {
    reset: async () => true,
    send: async (method, path) => {
      observed.push([method, path])
      return path === '/products' ? baseline[1] : missing
    },
  }
  assert.equal((await regressionPass(server, tests)).passed, true)
  assert.deepEqual(observed, [['GET', '/products'], ['POST', '/unknown']])
  assert.equal(validRegressions(suite(probe('/unknown')), 'T05'), null)
  assert.equal(validRegressions(text, 'T01'), null)
  for (const step of [
    probe('/__lab/reset'), probe('/__lab/close'), probe('/unknown/extra'), probe('/external?redirect=1'),
    probe('/products%2f..'), probe('//example.test'), probe('/unknown', { status: 200, body: {} }),
    probe('/unknown', { status: 404, body: { ...missing.body, extra: true } }),
  ]) assert.equal(validRegressions(suite(baseline, step), 'T05'), null)
})

test('native inventory accepts bounded malformed routes and cancellation key conflicts', () => {
  const create = [{ method: 'POST', path: '/products', body: { id: 'p', name: 'Part' } },
    { status: 201, body: { id: 'p', name: 'Part' } }]
  const missing = { status: 404, body: { error: 'not_found' } }
  const conflict = { status: 409, body: { error: 'conflict' } }
  const cancel = path => ({ method: 'POST', path })
  const probes = [
    [{ method: 'GET', path: '/' }, missing], [{ method: 'GET', path: '/products/' }, missing],
    [{ method: 'GET', path: '/Products' }, missing], [cancel('/reservations//cancel'), missing],
    [cancel('/reservations/order-8/cancel/extra'), missing], [cancel('/reservations/another-id/cancel'), conflict],
  ]
  const suite = (...steps) => JSON.stringify([{ name: 'bounded', steps }])
  assert.equal(validRegressions(suite(create, ...probes), 'T05').length, 1)
  assert.equal(validRegressions(suite(...probes), 'T05'), null)
  assert.ok(validRegressions(suite([{ method: 'GET', path: '/products' }, missing]), 'T05'),
    'a contractual HTTP error keeps the historical route-coverage behavior')
  for (const probe of [
    [{ method: 'GET', path: '/TRANSFERS' }, missing], [{ method: 'GET', path: '/transfers/' }, missing],
    [{ method: 'GET', path: '/transfers\n' }, missing],
    [cancel('/reservations//cancel'), missing], [cancel('/reservations/other-id/cancel'), conflict],
  ]) assert.equal(validRegressions(suite(create, probe), 'T03'), null)
  for (const probe of [
    [cancel('/__lab/reset'), missing], [cancel('/reservations/x/cancel/../extra'), missing],
    [cancel('/reservations/x/cancel/%65xtra'), missing], [cancel('/reservations/x/cancel/extra/another'), missing],
    [cancel('//localhost/'), missing], [cancel('/reservations/x/cancel/extra'), conflict],
    [cancel('/reservations/x\r/cancel'), conflict],
    [cancel('/reservations/x/cancel'), { status: 500, body: {} }],
    [{ method: 'TRACE', path: '/' }, missing],
  ]) assert.equal(validRegressions(suite(create, probe), 'T05'), null)
})


test('public HTTP and SQLite runner executes regressions and reports a safe failing step and size limit', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-public-regression-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const files = await reference('T05')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content)
  const run = file => spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], {
    cwd, env: { PATH: process.env.PATH, TMPDIR: cwd, LANG: 'C' }, timeout: 20_000, encoding: 'utf8',
  })
  const runner = '../evals/lab/inventory/project/evaluator/regressions.mjs'
  const valid = run(runner)
  assert.equal(valid.status, 0, valid.stderr)
  assert.match(valid.stdout, /Respuestas HTTP observadas [1-9]/)
  const scenarios = JSON.parse(files['regression.json'])
  scenarios[1].steps[2][1].body = { unexpected: 'private-failure-marker' }
  const changed = JSON.stringify(scenarios, null, 2)
  writeFileSync(join(cwd, 'regression.json'), changed)
  assert.equal(run('../evals/lab/inventory/project/seed/verify.mjs').status, 0, 'shape checks accept the wrong expectation')
  const rejected = run(runner)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /Escenario 2, paso 3/)
  const [, row, column] = /test at regression\.json:(\d+):(\d+)/.exec(rejected.stderr) ?? []
  assert.equal(changed.split('\n')[Number(row) - 1]?.[Number(column) - 1], '[')
  assert.doesNotMatch(rejected.stderr + rejected.stdout, /private-failure-marker/)
  writeFileSync(join(cwd, 'regression.json'), 'private-failure-marker'.repeat(4096))
  const oversized = run(runner)
  assert.equal(oversized.status, 1)
  assert.match(oversized.stderr, /regression\.json excede el límite de 64 KiB/)
  assert.doesNotMatch(oversized.stderr, /private-failure-marker/)
})
