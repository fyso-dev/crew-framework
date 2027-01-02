import assert from 'node:assert/strict'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { requestUsage } from '../src/request.js'
import { usageAttempts } from '../src/usage.js'
import { resolveAgent, resolveWorkflow } from '../src/workflow.js'
import { writeFakeCli } from '../test-support/fake-cli.js'
import { fixture, scope } from '../test-support/request.js'

const provider = 'opencode-go'
const planner = { provider, model: 'deepseek-v4.1-flash' }
const worker = { provider, model: 'glm-5.3-flash' }
const reviewer = { provider, model: 'deepseek-v4-pro' }

function project(t, check = '') {
  const p = fixture(t, { task: { scope, checks: [[process.execPath, '-e', check]],
    workflow: { mode: 'auto', planner, worker, reviewer } } })
  const trace = join(p.temp, 'opencode-trace')
  const scenario = join(p.temp, 'scenario')
  delete p.env.CREW_OPENCODE_GO_ENV_FILE
  Object.assign(p.env, { OPENCODE_CONFIG_CONTENT: 'untrusted', OPENCODE_API_KEY: 'private',
    OPENCODE_GO_API_KEY: 'fixture-go-key', ANTHROPIC_API_KEY: 'private', CREW_SECRET: 'private' })
  writeFakeCli(join(p.temp, 'bin', 'opencode'), 'const trace = ' + JSON.stringify(trace) +
    ', scenario = ' + JSON.stringify(scenario) + '\n' + String.raw`
const fs = require('node:fs')
const args = process.argv.slice(2)
const prompt = fs.readFileSync(0, 'utf8')
const role = prompt.startsWith('Propose the scope') ? 'scope'
  : prompt.startsWith('Review this checked candidate') ? 'review'
  : prompt.startsWith('Inspect this worktree') ? 'plan' : 'worker'
const config = JSON.parse(fs.readFileSync(process.env.XDG_CONFIG_HOME + '/opencode/opencode.json', 'utf8'))
const mode = fs.existsSync(scenario) && fs.readFileSync(scenario,'utf8')
if (process.env.OPENCODE_GO_API_KEY !== (mode ? undefined : 'fixture-go-key')) process.exit(1)
if (process.env.CREW_OPENCODE_GO_ENV_FILE || process.env.UNRELATED_SECRET) process.exit(1)
if (mode && config.providers) process.exit(1)
if (process.env.OPENCODE_CONFIG_CONTENT || process.env.OPENCODE_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.CREW_SECRET) process.exit(1)
if (JSON.stringify({ args, config, prompt }).includes('fixture-go-key')) process.exit(1)
if (role === 'review' && (!prompt.includes('Host-verified diff evidence') || !prompt.includes('+edited'))) process.exit(1)
fs.appendFileSync(trace, JSON.stringify({ args, config, role, home:process.env.HOME, data:process.env.XDG_DATA_HOME }) + '\n')
const emit = (type,part) => console.log(JSON.stringify({ type, part }))
if (mode === 'exited') {
  console.error('secret-token')
  process.exit(1)
}
if (mode === 'error') {
  console.log(JSON.stringify({type:'error', error:{name:'APIError', data:{statusCode:401, message:'secret-token'}}}))
  process.exit(0)
}
const step = reason => emit('step_finish',{ reason, cost:0.25, tokens:{input:5,output:4,reasoning:1,cache:{read:3,write:2}} })
emit('step_start',{})
emit('text',{text:'non-final explanation'})
const tool = mode === 'shell' ? 'shell' : role === 'worker' || mode === 'readonly' ? 'edit' : 'read'
emit('tool_use',{tool,state:{status:'completed',input:{private:'secret-token'},output:'secret-token'}})
step('tool-calls')
if (role === 'worker') fs.writeFileSync('src/catalogo.js','edited\n')
emit('step_start',{})
emit('text',{ text:{ scope:'{"title":"Catalog","files":["src/catalogo.js"],"criteria":["The catalog has the new item."]}',
  plan:'Edit the catalog',worker:'Done',review:'{"verdict":"approved","findings":[]}' }[role] })
if (mode !== 'truncated') step('stop')
`)
  return { ...p, trace, scenario, run: id => p.crew('request', p.config, id, 'Update catalog', '--allow-auto') }
}

test('OpenCode Go uses a restricted per-role CLI and records tool and token totals for every Factory turn', t => {
  const p = project(t)
  const result = p.run('go-routed')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(p.rows('go-routed')[0].status, 'review')
  const calls = readFileSync(p.trace, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(calls.map(call => call.role), ['scope', 'plan', 'worker', 'review'])
  for (const [i, { args, config, role, home, data }] of calls.entries()) {
    const { model } = [planner, planner, worker, reviewer][i]
    assert.deepEqual(args, ['--standalone', 'run', '--format', 'json', '--agent', 'factory',
      '--model', provider + '/' + model, '--title', 'Factory ' + role])
    assert.deepEqual(config.agents.factory.permissions, config.permissions)
    assert.deepEqual(config.providers, { 'opencode-go': { env: ['OPENCODE_GO_API_KEY'] } })
    assert.equal(data, join(home, 'data'))
    assert.deepEqual(config.permissions, [
      { action: '*', resource: '*', effect: 'deny' },
      ...['read', 'glob', 'grep'].map(action => ({ action, resource: '*', effect: 'allow' })),
      { action: 'read', resource: '*.env', effect: 'deny' },
      { action: 'read', resource: '*.env.*', effect: 'deny' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      ...(role === 'worker' ? [{ action: 'edit', resource: 'src/catalogo.js', effect: 'allow' }] : []),
    ])
    assert.ok(!existsSync(home))
  }
  const dir = join(p.root, '.git/crew-runs')
  const usage = [...requestUsage(dir, 'go-routed'), ...usageAttempts(dir, 'go-routed')]
  assert.deepEqual(usage.map(({ provider, model }) => ({ provider, model })), [planner, planner, worker, reviewer])
  for (const row of usage) assert.deepEqual([row.input, row.cached, row.output, row.usd], [20, 6, 10, 0.5])
  const request = readFileSync(join(p.root, '.git/crew-requests/go-routed/state.json'), 'utf8')
  const journal = readFileSync(join(dir, 'go-routed.jsonl'), 'utf8')
  assert.deepEqual(JSON.parse(request).scopeTools, [{ name: 'Read', status: 'ok' }])
  assert.deepEqual(journal.trim().split('\n').map(JSON.parse).filter(row => row.type === 'tool').map(row => row.name),
    ['Read', 'Edit', 'Read'])
  assert.doesNotMatch(request + journal, /secret-token|non-final explanation|fixture-go-key/)
  assert.deepEqual(p.agents(), [])
})

test('an explicit Go credential file supplies only the Go process and never changes the environment of checks', t => {
  const p = project(t, 'if (process.env.OPENCODE_GO_API_KEY || process.env.UNRELATED_SECRET) process.exit(1)')
  const path = join(p.temp, 'private-credentials.env')
  writeFileSync(path, 'UNRELATED_SECRET=private-value\nexport OPENCODE_GO_API_KEY="fixture-go-key" # key\n', { mode: 0o600 })
  delete p.env.OPENCODE_GO_API_KEY
  p.env.CREW_OPENCODE_GO_ENV_FILE = path
  const result = p.run('go-file')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(p.rows('go-file')[0].status, 'review')
  const trace = readFileSync(p.trace, 'utf8')
  assert.equal(trace.trim().split('\n').length, 4)
  assert.doesNotMatch(trace + readFileSync(join(p.root, '.git/crew-runs/go-file.jsonl'), 'utf8'),
    /fixture-go-key|private-value|private-credentials\.env/)
})

test('an unsafe or invalid Go credential file fails closed without publishing its path or contents', t => {
  const p = project(t)
  delete p.env.OPENCODE_GO_API_KEY
  const file = join(p.temp, 'private-credentials.env')
  writeFileSync(file, 'UNRELATED_SECRET=private-value\n')
  writeFileSync(file + '.valid', 'OPENCODE_GO_API_KEY=fixture-go-key\n')
  symlinkSync(file + '.valid', file + '.link')
  writeFileSync(file + '.big', 'OPENCODE_GO_API_KEY=fixture-go-key\n#' + 'x'.repeat(1024 * 1024))
  for (const [i, path] of [file, file + '.link', file + '.missing', file + '.big', p.temp].entries()) {
    p.env.CREW_OPENCODE_GO_ENV_FILE = path
    const id = 'go-bad-' + i
    const result = p.run(id)
    assert.equal(result.status, 1)
    const record = readFileSync(join(p.root, '.git/crew-requests', id, 'state.json'), 'utf8')
    assert.match(record, /archivo de credenciales/)
    assert.doesNotMatch(record + result.stdout + result.stderr, /private-credentials\.env|private-value|fixture-go-key/)
  }
  assert.ok(!existsSync(p.trace))
})

test('OpenCode Go rejects other models, unauthorized tools, incomplete turns and project configuration without fallback', t => {
  assert.throws(() => resolveAgent({ provider, model: 'gpt-6-luna' }), /Modelo de OpenCode Go/)
  assert.throws(() => resolveWorkflow({ criteria: ['Check'], reviewer }, { pullRequest: true }), /diff Git completo/)
  const p = project(t)
  delete p.env.OPENCODE_GO_API_KEY
  for (const mode of ['error', 'shell', 'readonly', 'truncated', 'exited']) {
    writeFileSync(p.scenario, mode)
    const result = p.run('go-' + mode)
    assert.equal(result.status, 1)
    const state = readFileSync(join(p.root, '.git/crew-requests/go-' + mode + '/state.json'), 'utf8')
    assert.doesNotMatch(state + result.stdout + result.stderr, /secret-token/)
    if (mode === 'error') assert.match(state, /401/)
    if (mode === 'exited') {
      assert.equal(JSON.parse(state).phase, 'paused')
      assert.match(JSON.parse(state).reason, /crew resume go-exited/)
    }
  }
  writeFileSync(join(p.temp, 'opencode.json'), '{"permissions":[]}')
  assert.equal(p.run('go-override').status, 1)
  assert.equal(readFileSync(p.trace, 'utf8').trim().split('\n').length, 5)
  assert.deepEqual(p.agents(), [])
})
