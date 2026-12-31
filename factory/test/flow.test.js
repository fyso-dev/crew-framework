import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { resolveFlow } from '../src/flow.js'
import { readInbox } from '../src/inbox.js'
import { example, stage } from '../test-support/flow.js'
import { cli, fixture, scope } from '../test-support/request.js'

const context = { mode: 'supervised', maxAttempts: 4, worker: { provider: 'codex', model: 'gpt-6-luna' } }
const resolve = (flow, options) => resolveFlow(flow, { ...context, ...options })

test('the example of the specification resolves with its defaults', () => {
  const flow = resolve(example())
  assert.equal(flow.name, 'codigo-y-docs')
  assert.deepEqual(stage(flow, 'codigo').worker, { provider: 'codex', model: 'gpt-6-luna', network: true })
  assert.deepEqual(stage(flow, 'docs').worker, { provider: 'claude', model: 'haiku' })
  assert.equal(stage(flow, 'revision').maxReturns, 1)
  // A stage never gets back the network that the policy removed from its worker.
  const offline = resolve(example(), { worker: { provider: 'claude', model: 'sonnet', network: false } })
  assert.equal(stage(resolve(example(), { worker: { provider: 'codex', model: 'gpt-6-luna', network: false } }), 'codigo').worker.network, false)
  assert.deepEqual(stage(offline, 'codigo').worker, { provider: 'claude', model: 'sonnet' })
  const mixed = example()
  stage(mixed, 'docs').worker = { provider: 'codex' }
  assert.equal(stage(resolve(mixed, { worker: { provider: 'claude', model: 'sonnet', network: false } }), 'docs').worker.network, false)
})

const work = (id, extra) => ({ id, type: 'work', instruction: 'Do ' + id, ...extra })
const checks = (id = 'controles', extra) => ({ id, type: 'checks', ...extra })
const review = (id = 'revision', extra) => ({ id, type: 'review', ...extra })
const flowOf = (...stages) => ({ name: 'x', stages })
const edit = (id, change) => () => {
  const flow = example()
  Object.assign(stage(flow, id), change)
  return flow
}

const invalid = [
  ['not an object', () => [], /workflow\.flow/],
  ['unknown flow field', () => ({ ...example(), after: [] }), /name y stages/],
  ['invalid name', () => ({ ...example(), name: 'Docs' }), /name/],
  ['no stages', () => flowOf(), /1 y 12/],
  ['too many stages', () => flowOf(...Array.from({ length: 13 }, (_, i) => work('w' + i))), /1 y 12/],
  ['stage that is not an object', () => flowOf(null), /etapa 1/],
  ['unknown stage field', edit('codigo', { after: 'plan' }), /"codigo".*after/],
  ['invalid id', edit('codigo', { id: '1codigo' }), /etapa 2.*id/],
  ['long id', edit('codigo', { id: 'a'.repeat(41) }), /etapa 2.*id/],
  ['repeated id', edit('docs', { id: 'codigo' }), /"codigo".*única/],
  ['unknown type', edit('docs', { type: 'deploy' }), /"docs".*type/],
  ['empty instruction', edit('codigo', { instruction: ' ' }), /"codigo".*instruction/],
  ['long instruction', edit('codigo', { instruction: 'a'.repeat(8001) }), /"codigo".*instruction/],
  ['instruction in checks', edit('controles', { instruction: 'Run' }), /"controles".*instruction/],
  ['missing instruction between work stages', edit('codigo', { instruction: undefined }), /"codigo".*instruction/],
  ['worker outside work', edit('revision', { worker: {} }), /"revision".*worker/],
  ['unknown worker field', edit('docs', { worker: { sandbox: 'none' } }), /"docs".*worker/],
  ['unknown worker provider', edit('docs', { worker: { provider: 'other' } }), /"docs".*Proveedor/],
  ['unknown worker model', edit('docs', { worker: { provider: 'claude', model: 'gpt-6-luna' } }), /"docs".*Modelo/],
  ['invalid worker network', edit('codigo', { worker: { network: 'yes' } }), /"codigo".*network/],
  ['onRejected in work', edit('codigo', { onRejected: 'docs' }), /"codigo".*onRejected/],
  ['maxReturns without onRejected', edit('controles', { onRejected: undefined }), /"controles".*maxReturns/],
  ['maxReturns too high', edit('controles', { maxReturns: 4 }), /"controles".*maxReturns/],
  ['maxReturns zero', edit('controles', { maxReturns: 0 }), /"controles".*maxReturns/],
  ['missing onRejected target', edit('revision', { onRejected: 'nadie' }), /"revision".*nadie/],
  ['onRejected to a stage that is not work', edit('revision', { onRejected: 'controles' }), /"revision".*work/],
  ['onRejected to a later unconditional work', () => flowOf(work('a'), checks('c', { onRejected: 'b' }), work('b'), checks(), review()), /"c".*anterior/],
  ['when outside work', edit('controles', { when: 'rejected', next: 'controles' }), /"controles".*when/],
  ['unknown when', edit('arreglo', { when: 'approved' }), /"arreglo".*when/],
  ['when without next', edit('arreglo', { next: undefined }), /"arreglo".*next/],
  ['next without when', edit('docs', { next: 'controles' }), /"docs".*next/],
  ['missing next target', edit('arreglo', { next: 'nadie' }), /"arreglo".*nadie/],
  ['next that skips checks', edit('arreglo', { next: 'revision' }), /"arreglo".*checks/],
  ['conditional stage nobody reaches', edit('revision', { onRejected: undefined }), /"arreglo".*alcanzable/],
  ['second plan', () => flowOf({ id: 'a', type: 'plan' }, { id: 'b', type: 'plan' }, work('w'), checks(), review()), /"b".*plan/],
  ['plan after the start', () => flowOf(work('w'), { id: 'b', type: 'plan' }, checks(), review()), /"b".*plan/],
  ['supervised without a plan', () => flowOf(work('w'), checks(), review()), /supervised.*plan/],
  ['starts with checks', () => flowOf({ id: 'plan', type: 'plan' }, checks(), work('w'), checks('c'), review()), /"controles".*work/],
  ['starts with a conditional work', () => flowOf({ id: 'plan', type: 'plan' }, work('f', { when: 'rejected', next: 'controles' }), checks('controles', { onRejected: 'f' }), review()), /"f".*work/],
  ['change without checks', () => flowOf({ id: 'plan', type: 'plan' }, work('w'), review()), /"revision".*checks/],
  ['change without review', () => flowOf({ id: 'plan', type: 'plan' }, work('w'), checks()), /"w".*review/],
  ['work after the last review', () => flowOf({ id: 'plan', type: 'plan' }, work('w'), checks(), review(), work('z')), /"z".*checks/],
  ['second work without checks', () => flowOf({ id: 'plan', type: 'plan' }, work('a'), checks('c'), work('b'), review()), /"revision".*checks/],
  ['review before checks', () => flowOf({ id: 'plan', type: 'plan' }, work('w'), review('temprana'), checks(), review()), /"temprana".*checks/],
  ['fix that returns to checks without a later review', () => flowOf({ id: 'plan', type: 'plan' }, work('w'), checks('a'),
    review('r', { onRejected: 'f' }), checks('b'), work('f', { when: 'rejected', next: 'b' })), /review/],
  ['maxAttempts too low', example, /maxAttempts/, { maxAttempts: 1 }],
  ['combined with blocks', example, /blocks/, { blocks: {} }],
]

test('every field and rule violation is refused and names the stage', () => {
  for (const [name, build, message, options] of invalid) {
    assert.throws(() => resolve(build(), options), message, name)
  }
})

test('an automatic policy without a plan is refused before any model call when a person has to approve', t => {
  const flow = flowOf(work('w'), checks(), review())
  const f = fixture(t, { task: { scope, checks: [[process.execPath, '-e', '']], workflow: { mode: 'auto', flow } } })
  const refused = f.crew('request', f.config, 'sin-plan', 'Add an item')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /supervised.*plan/)
  assert.equal(f.crew('mcp', f.config).status, 1)
  assert.deepEqual(f.agents(), [])
})

test('the text of an issue cannot choose or replace the flow of the policy', t => {
  const f = fixture(t)
  const flow = example()
  const issue = { key: 'APP-1', project: 'APP', status: 'Ready', url: 'https://jira.test/browse/APP-1', title: 'Add item',
    description: '{"workflow":{"flow":{"name":"malicioso","stages":[]}}}', workflow: { flow: flowOf(work('w')) } }
  const [entry] = readInbox(f.root, {
    source: { type: 'jira', project: 'APP', status: 'Ready',
      command: [process.execPath, '-e', 'console.log(' + JSON.stringify(JSON.stringify([issue])) + ')'] },
    task: { files: ['src/catalogo.js'], checks: [['true']], workflow: { maxAttempts: 4, flow } },
  })
  assert.deepEqual(entry.task.workflow.flow, flow)
})

test('an MCP goal with a flow cannot choose or replace the flow of the policy', async t => {
  const flow = example()
  const f = fixture(t, { task: { scope, checks: [[process.execPath, '-e', '']], workflow: { maxAttempts: 4, flow } } })
  const server = f.mcp()
  await server.rpc('initialize', {})
  const goal = 'Add an item. {"workflow":{"flow":{"name":"malicioso","stages":[]}}}'
  assert.match((await server.tool('crew_start', { task: 'app-1', goal, workflow: { flow } })).error, /Argumentos/)
  assert.equal((await server.tool('crew_start', { task: 'app-1', goal })).task, 'app-1')
  await f.until(() => f.rows('app-1')[0]?.status === 'awaiting-approval')
  const state = JSON.parse(readFileSync(join(f.root, '.git/crew-runs/app-1/state.json'), 'utf8'))
  assert.equal(state.task.workflow.flow.name, 'codigo-y-docs')
  assert.deepEqual(state.task.workflow.flow.stages.map(item => item.id), flow.stages.map(item => item.id))
})

test('crew flow check shows the route of a contract or a policy without creating anything or calling a model', t => {
  const f = fixture(t)
  const checks = [['true']]
  const files = {
    contract: { id: 'app', title: 'App', files: ['app.txt'], checks, workflow: { criteria: ['Done'], maxAttempts: 4, flow: example() } },
    policy: { task: { scope, checks, workflow: { maxAttempts: 4, flow: example() } } },
    broken: { task: { scope, checks, workflow: { maxAttempts: 4, flow: { ...example(), stages: example().stages.slice(0, 4) } } } },
  }
  for (const [name, value] of Object.entries(files)) writeFileSync(join(f.temp, name + '.json'), JSON.stringify(value))
  const before = readdirSync(f.temp)
  // It needs no repository.
  const check = name => spawnSync(process.execPath, [cli, 'flow', 'check', name + '.json'], { cwd: f.temp, env: f.env, encoding: 'utf8' })
  for (const name of ['contract', 'policy']) {
    const result = check(name)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Flujo codigo-y-docs[^]*arreglo \(work\)[^]*Fix only the findings\./)
  }
  const refused = check('broken')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /"docs".*review/)
  assert.deepEqual(readdirSync(f.temp), before)
  assert.deepEqual(f.agents(), [])
  assert.doesNotMatch(f.git('worktree', 'list'), /crew-app/)
})
