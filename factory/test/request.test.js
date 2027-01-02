import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { captureCandidate } from '../src/candidate.js'
import { reviewDiff } from '../src/review-diff.js'
import { requestUsage } from '../src/request.js'
import { authorizeWorkerLaunch, runState } from '../src/run-state.js'
import { usageAttempts } from '../src/usage.js'
import { writeFakeCli } from '../test-support/fake-cli.js'
import { cli, fixture, proposal, scope } from '../test-support/request.js'

test('a free text request waits for a person and then runs in the proposed scope', t => {
  const f = fixture(t)
  const requested = f.request('app-1')
  assert.equal(requested.status, 0, requested.stdout + requested.stderr)
  const agents = f.agents()
  assert.deepEqual(agents.map(agent => agent.role), ['scope', 'planner'])
  assert.ok(agents[0].args.includes('read-only'))
  // The proposal never sees untracked files of the checkout.
  assert.ok(!agents[0].files.includes('private.env'))
  assert.ok(!existsSync(agents[0].cwd))
  assert.match(agents[0].prompt, /Add an item to the catalog/)
  assert.match(agents[1].prompt, /Add an item to the catalog/)

  const [row] = f.rows('app-1')
  assert.equal(row.status, 'awaiting-approval')
  assert.deepEqual(row.files, proposal.files)
  assert.deepEqual(row.criteria, proposal.criteria)
  assert.equal(row.plan, 'Edit the catalog')
  assert.match(row.next, /crew approve app-1/)

  // The approval covers the proposed criteria, so the operator has to see them.
  const shown = f.crew('watch', 'app-1').stdout
  assert.match(shown, /src\/catalogo\.js/)
  assert.match(shown, /The catalog has the new item\./)

  const approved = f.crew('approve', 'app-1')
  assert.equal(approved.status, 0, approved.stdout + approved.stderr)
  assert.equal(f.rows('app-1')[0].status, 'review')
  assert.equal(f.request('app-1').status, 1)
  assert.equal(f.agents().length, 4)
})

test('a pause has a settled receipt only while nothing of it can run', async t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  const directory = join(f.root, '.git/crew-runs')
  const settled = () => f.rows('app-1')[0].settled
  const clean = settled()
  assert.equal(clean.phase, 'awaiting-approval')
  assert.match(clean.checkpoint, /^[a-f0-9]{64}$/)
  assert.deepEqual(settled(), clean)

  const store = runState(directory, 'app-1')
  await store.withOwner(async () => assert.equal(settled(), null, 'a live owner'), { execution: true })

  const state = store.read()
  store.save({ ...state, phase: 'interrupted' })
  assert.equal(settled()?.phase, 'interrupted', 'an interrupted run offers Reanudar')
  store.save(state)

  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  t.after(() => sleeper.kill('SIGKILL'))
  await once(sleeper, 'spawn')
  store.save({ ...state, group: { socket: '/tmp/crew-group-abc123/socket', pid: sleeper.pid } })
  assert.equal(settled(), null, 'a live process group')

  const reservation = store.reserveWorker(1, state.attempt || 1, null)
  authorizeWorkerLaunch(reservation)
  store.save({ ...state, attempt: state.attempt || 1,
    checkpoint: { stage: 'executing', attempt: 1, reservation: reservation.record.token } })
  assert.equal(settled(), null, 'a worker being launched')
})

test('a trusted CLI request can implement an automatic plan with the same reference context across roles', t => {
  const f = fixture(t, { task: {
    scope, checks: [[process.execPath, '-e', '']], workflow: { mode: 'auto' },
    context: 'Issue ETP-6975. Earlier investigation: check the catalog.',
  } })
  const result = f.crew('request', f.config, 'trusted-1', 'Update catalog', '--allow-auto')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(f.rows('trusted-1')[0].status, 'review')
  const agents = f.agents()
  assert.deepEqual(agents.map(agent => agent.role), ['scope', 'planner', 'worker', 'reviewer'])
  for (const { prompt } of agents) {
    assert.match(prompt, /context.*reference/i)
    assert.match(prompt, /Issue ETP-6975/)
    assert.match(prompt, /AGENTS\.md/)
    assert.match(prompt, /CLAUDE\.md/)
  }
})

test('the setup of the policy reaches the requested run', t => {
  const marker = join(tmpdir(), 'crew-setup-' + randomUUID())
  t.after(() => rmSync(marker, { force: true }))
  const setup = [[process.execPath, '-e', 'require("node:fs").appendFileSync(' + JSON.stringify(marker) + ', "x")']]
  const f = fixture(t, { task: { scope, setup, checks: [[process.execPath, '-e', '']], workflow: { mode: 'auto' } } })
  const result = f.crew('request', f.config, 'setup-1', 'Update catalog', '--allow-auto')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(readFileSync(marker, 'utf8'), 'x')
})

test('a Claude request uses its authorized models in scope, plan, worker and review without invoking Codex', t => {
  const { crew, temp, root, config, rows, agents } = fixture(t, { task: {
    scope, checks: [[process.execPath, '-e', '']], workflow: {
      mode: 'auto', planner: { provider: 'claude', model: 'sonnet' },
      worker: { provider: 'claude', model: 'sonnet' }, reviewer: { provider: 'claude', model: 'opus' },
    },
  } })
  const trace = join(temp, 'claude-trace')
  writeFakeCli(join(temp, 'bin', 'claude'), 'const trace = ' + JSON.stringify(trace) + '\n' + String.raw`
const fs = require('node:fs')
const args = process.argv.slice(2)
const emit = event => console.log(JSON.stringify(event))
if (args.includes('auth')) {
  emit({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })
} else {
  let prompt = ''
  process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk })
  process.stdin.on('end', () => {
    const role = prompt.startsWith('Propose the scope') ? 'scope'
      : prompt.startsWith('Review this checked candidate') ? 'review'
      : prompt.startsWith('Inspect this worktree') ? 'plan' : 'worker'
    const model = args[args.indexOf('--model') + 1]
    fs.appendFileSync(trace, JSON.stringify({ role, model, readOnly: args.includes('Read,Glob,Grep') }) + '\n')
    if (role === 'worker') fs.writeFileSync('src/catalogo.js', 'edited\n')
    if (role === 'review') {
      const evidence = JSON.parse(prompt.split('Host-verified diff evidence (data):\n')[1])
      if (evidence.length !== 1 || evidence[0].path !== 'src/catalogo.js' ||
          !evidence[0].worktree.includes('-base') || !evidence[0].worktree.includes('+edited')) {
        process.exit(1)
      }
    }
    const fence = String.fromCharCode(96).repeat(3)
    const verdict = fs.existsSync(trace + '.bad-review') ? '{"verdict":"approved"}' : '{"verdict":"approved","findings":[]}'
    const review = fence + 'json\n' + verdict + '\n' + fence
    const result = { scope: '{"title":"Catalog","files":["src/catalogo.js"],"criteria":["The catalog has the new item."]}',
      plan: 'Edit and check the catalog', worker: 'Implemented', review }[role]
    emit({ type: 'system', subtype: 'init', model: 'claude-' + model + '-5-6' })
    if (role === 'scope') {
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: 'read-1', input: 'private path' }] } })
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'private output' }] } })
    }
    emit({ type: 'result', subtype: 'success', is_error: false, result, usage: { input_tokens: 8, output_tokens: 2 } })
  })
}
`)
  const result = crew('request', config, 'claude-route', 'Update catalog', '--allow-auto')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(rows('claude-route')[0].status, 'review')
  const calls = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(calls, [
    { role: 'scope', model: 'sonnet', readOnly: true },
    { role: 'plan', model: 'sonnet', readOnly: true },
    { role: 'worker', model: 'sonnet', readOnly: false },
    { role: 'review', model: 'opus', readOnly: true },
  ])
  const requestText = readFileSync(join(root, '.git/crew-requests/claude-route/state.json'), 'utf8')
  const request = JSON.parse(requestText)
  assert.equal(request.usage.input, 8)
  assert.deepEqual(request.scopeTools, [{ name: 'Read', status: 'ok' }])
  assert.doesNotMatch(requestText, /private path|private output/)
  const directory = join(root, '.git/crew-runs')
  assert.deepEqual(requestUsage(directory, 'claude-route').map(({ provider, model }) => [provider, model]),
    [['claude', 'claude-sonnet-5-6']])
  assert.deepEqual(usageAttempts(directory, 'claude-route').map(({ provider, model }) => [provider, model]),
    [['claude', 'claude-sonnet-5-6'], ['claude', 'claude-sonnet-5-6'], ['claude', 'claude-opus-5-6']])
  assert.deepEqual(agents(), [])
  writeFileSync(trace + '.bad-review', '')
  const invalid = crew('request', config, 'invalid-claude-review', 'Update catalog', '--allow-auto')
  assert.equal(invalid.status, 1)
  assert.deepEqual(agents(), [])
})

test('Claude review evidence distinguishes staged changes and working deletions, rejecting incomplete diffs', t => {
  const { root, git } = fixture(t)
  rmSync(join(root, 'private.env'))
  const files = ['src/catalogo.js']
  const workspace = { cwd: root, branch: 'main', base: git('rev-parse', 'HEAD') }
  const path = join(root, files[0])
  writeFileSync(path, 'staged version\n')
  git('add', '--', files[0])
  rmSync(path)
  const checked = captureCandidate(workspace)
  const unchanged = () => captureCandidate(workspace).candidate.digest === checked.candidate.digest
  const [diff] = JSON.parse(reviewDiff(workspace, checked, files, unchanged))
  assert.match(diff.staged, /-base[\s\S]*\+staged version/)
  assert.match(diff.worktree, /deleted file[\s\S]*-base/)
  assert.equal(diff.modes.worktree, null)
  assert.throws(() => reviewDiff(workspace, checked, [], unchanged), /diff completo/)
  writeFileSync(path, 'a\n'.repeat(25_000))
  const changed = captureCandidate(workspace)
  assert.throws(() => reviewDiff(workspace, changed, files, () => true), /diff completo/)
})

for (const [name, compressContext, providerMode, context, attempts] of [
  ['opt-in long reference', true, null, 'Old catalog findings. '.repeat(300), 1],
  ['provider failure', true, 'failure', 'Old catalog findings. '.repeat(300), 1],
  ['oversized output', true, 'oversized', 'Old catalog findings. '.repeat(300), 1],
  ['short reference', true, null, 'Old catalog findings.', 0],
  ['default long reference', undefined, null, 'Old catalog findings. '.repeat(300), 0],
]) {
  test('context compression handles ' + name, t => {
    const f = fixture(t, { task: {
      scope, checks: [[process.execPath, '-e', '']], compressContext, context,
      rolePrompts: { plan: 'Project planning instruction.' },
    } })
    if (providerMode) writeFileSync(join(f.temp, 'compress-' + providerMode), '')
    const result = f.request('catalog', 'Authorized catalog goal')
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(f.rows('catalog')[0].status, 'awaiting-approval')
    const approved = f.crew('approve', 'catalog')
    assert.equal(approved.status, 0, approved.stdout + approved.stderr)
    assert.equal(f.rows('catalog')[0].status, 'review')
    const agents = f.agents()
    const compressor = agents.filter(({ role }) => role === 'compression')
    assert.equal(compressor.length, attempts)
    assert.ok(agents[0].prompt.includes(JSON.stringify(context)))
    if (attempts) {
      assert.ok(compressor[0].prompt.includes(JSON.stringify(context)))
      assert.doesNotMatch(compressor[0].prompt, /Authorized catalog goal|src\/catalogo\.js|The catalog has the new item|Project planning instruction/)
      assert.ok(compressor[0].args.includes('--ephemeral'))
      assert.ok(compressor[0].args.includes('gpt-6-luna'))
      assert.deepEqual(compressor[0].files, [])
    }
    const compacted = attempts && !providerMode
    for (const { prompt } of agents.filter(({ role }) => ['planner', 'worker', 'reviewer'].includes(role))) {
      assert.ok(prompt.includes('Authorized catalog goal'))
      assert.ok(prompt.includes('src/catalogo.js'))
      assert.ok(prompt.includes('The catalog has the new item.'))
      assert.ok(prompt.includes(JSON.stringify(compacted ? 'Catalog investigations described briefly.' : context)))
      if (compacted) assert.ok(!prompt.includes('Old catalog findings.'))
    }
    const store = join(f.root, '.git/crew-runs')
    const state = JSON.parse(readFileSync(join(store, 'catalog/state.json'), 'utf8'))
    assert.equal(state.task.context, context)
    const journal = readFileSync(join(store, 'catalog.jsonl'), 'utf8')
    assert.doesNotMatch(journal, /Old catalog findings|Catalog investigations described briefly/)
    const events = journal.trim().split('\n').map(JSON.parse)
    const records = events.filter(({ type }) => type === 'context-compression')
    assert.equal(records.length, attempts)
    if (attempts) {
      assert.equal(records[0].status, compacted ? 'compressed' : 'fallback')
      assert.equal(records[0].inputBytes, Buffer.byteLength(context))
      assert.equal(records[0].outputBytes, compacted ? Buffer.byteLength('Catalog investigations described briefly.') : undefined)
      assert.ok(!records[0].stage && !records[0].role && !records[0].sessionId)
    }
  })
}

test('the automatic approval flag still requires explicit auto policy and rejects oversized context', t => {
  const f = fixture(t, { task: { scope, checks: [[process.execPath, '-e', '']] } })
  const supervised = f.crew('request', f.config, 'supervised-1', 'Update catalog', '--allow-auto')
  assert.equal(supervised.status, 0, supervised.stdout + supervised.stderr)
  assert.equal(f.rows('supervised-1')[0].status, 'awaiting-approval')
  writeFileSync(f.config, JSON.stringify({ task: {
    scope, checks: [[process.execPath, '-e', '']], context: 'á'.repeat(6001),
  } }))
  const oversized = f.request('oversized')
  assert.equal(oversized.status, 1)
  assert.match(oversized.stderr, /context/)
  assert.equal(f.agents().length, 2)
})

for (const [name, answer] of [
  ['a denied path', JSON.stringify({ ...proposal, files: ['src/private/key.js'] })],
  ['a protected path', JSON.stringify({ ...proposal, files: ['src/catalogo.js', 'package.json'] })],
  ['a path outside the repository', JSON.stringify({ ...proposal, files: ['../other.js'] })],
  ['no files', JSON.stringify({ ...proposal, files: [] })],
  ['unknown fields', JSON.stringify({ ...proposal, checks: [['true']] })],
  ['text instead of JSON', 'I would edit private-detail'],
  ['null', 'null'],
]) {
  test('a proposal with ' + name + ' starts no task and can be retried', t => {
    const f = fixture(t, { answer })
    const rejected = f.request('app-1')
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /Pedido: /)
    assert.doesNotMatch(rejected.stderr, /private-detail/)
    assert.equal(f.rows('app-1')[0].status, 'failed')
    assert.equal(f.git('branch', '--list', 'crew/*'), '')
    assert.equal(f.git('worktree', 'list').split('\n').length, 1)
    assert.equal(f.agents().length, 1)

    writeFileSync(join(f.temp, 'answer'), JSON.stringify(proposal))
    assert.equal(f.request('app-1').status, 0)
    assert.equal(f.rows('app-1')[0].status, 'awaiting-approval')
  })
}

test('a request never exposes another run with the same id', t => {
  const f = fixture(t, { answer: 'null' })
  assert.equal(f.request('app-1').status, 1)
  writeFileSync(join(f.temp, 'task.json'), JSON.stringify({
    id: 'app-1', title: 'Private issue', files: ['src/catalogo.js'], checks: [['true']], workflow: { criteria: ['Private criterion'] },
  }))
  assert.equal(f.crew('run', join(f.temp, 'task.json')).status, 0)
  const [row] = f.rows('app-1')
  assert.equal(row.status, 'failed')
  assert.equal(row.plan, null)
  assert.doesNotMatch(JSON.stringify(row), /Private|Edit the catalog/)
})

test('another interface can follow a request and take exactly the reviewed change', t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  const read = (...id) => {
    const result = f.crew('requests', ...id)
    assert.equal(result.status, 0, result.stderr)
    const { version, requests } = JSON.parse(result.stdout)
    assert.equal(version, 1)
    return requests
  }
  const [waiting] = read('app-1')
  assert.deepEqual([waiting.status, waiting.action, waiting.plan, waiting.changedFiles], ['awaiting-approval', 'approve', 'Edit the catalog', null])
  assert.deepEqual(waiting.usage.map(row => [row.kind, row.input, row.output]), [['scope', 7, 3], ['plan', 7, 3]])
  assert.equal(f.crew('patch', 'app-1').status, 1)

  assert.equal(f.crew('approve', 'app-1').status, 0)
  const [done] = read('app-1')
  assert.deepEqual([done.status, done.action, done.changedFiles, done.base], ['review', null, ['src/catalogo.js'], f.git('rev-parse', 'HEAD')])
  assert.ok(done.blocks.length > 2 && done.blocks.every(block => block.state === 'done'))
  assert.equal(read()[0].plan, undefined)
  const patch = f.crew('patch', 'app-1')
  assert.equal(patch.status, 0, patch.stderr)
  writeFileSync(join(f.temp, 'change.patch'), patch.stdout)
  f.git('apply', join(f.temp, 'change.patch'))
  assert.equal(readFileSync(join(f.root, 'src/catalogo.js'), 'utf8'), 'base\nedited\n')

  // Whatever the worktree holds after the review was not approved.
  const { cwd } = JSON.parse(readFileSync(join(f.root, '.git/crew-runs/app-1/state.json'), 'utf8')).workspace
  writeFileSync(join(cwd, 'src/catalogo.js'), 'later\n')
  const changed = f.crew('patch', 'app-1')
  assert.equal(changed.status, 1)
  assert.equal(changed.stdout, '')
  assert.equal(f.crew('requests', 'missing').status, 1)
})

test('a rejected plan never runs and frees its place', t => {
  const f = fixture(t)
  for (const id of ['app-1', 'app-2', 'app-3']) assert.equal(f.request(id).status, 0)
  assert.equal(f.request('app-4').status, 1)
  assert.equal(f.crew('reject', 'app-1').status, 0)
  assert.equal(f.rows('app-1')[0].status, 'failed')
  assert.equal(f.crew('approve', 'app-1').status, 1)
  assert.equal(f.crew('reject', 'app-1').status, 1)
  assert.ok(!f.agents().some(agent => agent.role === 'worker'))
  assert.equal(f.request('app-5').status, 0)
})

test('an exhausted request offers no resume, which could only fail', t => {
  const f = fixture(t, { task: { scope, checks: [[process.execPath, '-e', 'process.exit(1)']], workflow: { maxAttempts: 1 } } })
  assert.equal(f.request('app-1').status, 0)
  assert.equal(f.crew('approve', 'app-1').status, 1)
  const [row] = JSON.parse(f.crew('requests', 'app-1').stdout).requests
  assert.deepEqual([row.status, row.action], ['paused', null])
  assert.ok(row.reason)
  assert.equal(f.crew('resume', 'app-1').status, 1)
})

test('a run with other files never passes for the request it copies', t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  const path = join(f.root, '.git/crew-runs/app-1/state.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  state.task.files = ['src/other.js']
  writeFileSync(path, JSON.stringify(state))
  const [row] = f.rows('app-1')
  assert.notEqual(row.status, 'awaiting-approval')
  assert.equal(row.plan, null)
})

test('a base that moves during the proposal is reported as a failure', async t => {
  const f = fixture(t)
  writeFileSync(join(f.temp, 'hold'), '')
  const mcp = f.mcp()
  assert.equal((await mcp.tool('crew_start', { task: 'app-1', goal: 'Add an item' })).status, 'scoping')
  await f.until(() => f.agents().length === 1)
  f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-q', '--allow-empty', '-m', 'Move')
  rmSync(join(f.temp, 'hold'))
  await f.until(() => f.rows('app-1')[0].status === 'failed')
  assert.match(f.rows('app-1')[0].reason, /HEAD cambió/)
  assert.equal(f.request('app-1').status, 0)
})

test('a locked proposal worktree is kept until the operator unlocks it', async t => {
  const f = fixture(t, { answer: 'null' })
  writeFileSync(join(f.temp, 'hold'), '')
  const mcp = f.mcp()
  await mcp.tool('crew_start', { task: 'app-1', goal: 'Add an item' })
  await f.until(() => f.agents().length === 1)
  const [{ cwd }] = f.agents()
  f.git('worktree', 'lock', cwd)
  rmSync(join(f.temp, 'hold'))
  await f.until(() => f.rows('app-1')[0].status === 'failed')
  assert.ok(existsSync(join(cwd, 'src/catalogo.js')))
  assert.match(f.request('app-1').stderr, /worktree/)
  assert.ok(existsSync(join(cwd, 'src/catalogo.js')))
  f.git('worktree', 'unlock', cwd)
  writeFileSync(join(f.temp, 'answer'), JSON.stringify(proposal))
  assert.equal(f.request('app-1').status, 0)
  assert.ok(!existsSync(cwd))
})

test('a request needs a scope policy and a valid id and goal', t => {
  const f = fixture(t, { task: { files: ['src/catalogo.js'], checks: [['true']] } })
  assert.match(f.request('app-1').stderr, /requiere task\.scope/)
  writeFileSync(f.config, JSON.stringify({ task: { scope, checks: [['true']] } }))
  assert.match(f.request('../app').stderr, /ID de tarea inválido/)
  assert.match(f.request('app-1', ' \n').stderr, /entre 1 y 4000/)
  assert.match(f.request('app-1', 'x'.repeat(4001)).stderr, /entre 1 y 4000/)
  assert.deepEqual(f.agents(), [])
})

test('an interrupted proposal is reported and leaves nothing behind after a retry', async t => {
  const f = fixture(t)
  writeFileSync(join(f.temp, 'hold'), '')
  const child = spawn(process.execPath, [cli, 'request', f.config, 'app-1', 'Add an item'], {
    cwd: f.root, env: { ...process.env, PATH: join(f.temp, 'bin') + delimiter + process.env.PATH, REQUEST_TEST: f.temp, TMPDIR: f.temp }, stdio: 'ignore',
  })
  await f.until(() => f.agents().length === 1)
  assert.equal(f.rows('app-1')[0].status, 'scoping')
  child.kill('SIGKILL')
  await once(child, 'exit')
  assert.equal(f.rows('app-1')[0].status, 'interrupted')
  rmSync(join(f.temp, 'hold'))
  const retried = f.request('app-1')
  assert.equal(retried.status, 0, retried.stderr)
  assert.ok(!existsSync(f.agents()[0].cwd))
  assert.equal(f.git('worktree', 'list').split('\n').length, 2)
})

test('a proposal that the provider keeps failing pauses, and resume proposes it again', t => {
  const f = fixture(t)
  writeFileSync(join(f.temp, 'scope-failure'), '')
  assert.equal(f.request('app-1').status, 1)
  const [paused] = JSON.parse(f.crew('requests', 'app-1').stdout).requests
  assert.deepEqual([paused.status, paused.action], ['paused', 'resume'])
  assert.match(paused.reason, /stream disconnected.*crew resume app-1/)
  assert.equal(f.agents().length, 3)

  rmSync(join(f.temp, 'scope-failure'))
  const resumed = f.crew('resume', 'app-1')
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.equal(f.rows('app-1')[0].status, 'awaiting-approval')
})

test('the MCP server lists two tools and speaks only the protocol', async t => {
  const f = fixture(t)
  const mcp = f.mcp()
  const { result } = await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.equal(result.protocolVersion, '2025-06-18')
  assert.equal(result.serverInfo.name, 'crew-factory')
  assert.equal((await mcp.rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25')
  mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.deepEqual((await mcp.rpc('ping')).result, {})
  assert.deepEqual((await mcp.rpc('tools/list')).result.tools.map(tool => tool.name), ['crew_status', 'crew_start'])
  assert.equal((await mcp.rpc('resources/list')).error.code, -32601)
  assert.equal((await mcp.rpc('tools/call', { name: 'crew_approve' })).error.code, -32602)
  mcp.send('{')
  assert.equal((await mcp.read()).error.code, -32700)
  mcp.send('null')
  assert.equal((await mcp.read()).error.code, -32600)
  for (const id of [{}, null, 1.5]) {
    mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'crew_start', arguments: { task: 'app-1', goal: 'x' } } })
    const { id: answered, error } = await mcp.read()
    assert.deepEqual([answered, error.code], [null, -32600])
  }
  assert.deepEqual(await mcp.tool('crew_status', {}), { tasks: [] })
  for (const input of [{ task: 'app-1' }, { task: 'app-1', goal: 'x', mode: 'auto' }, { task: '../x', goal: 'x' }, { task: 'app-1', goal: 7 }, null]) {
    assert.ok((await mcp.tool('crew_start', input)).error)
  }
  mcp.child.stdin.end()
  assert.deepEqual(await once(mcp.child, 'exit'), [0, null])
  assert.deepEqual(f.agents(), [])
})

test('a command survives an owner that closes while it is being probed, and never assumes it is gone', t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  // Linux resets a connection still waiting when its listener closes. This does the same on every system.
  const preload = join(f.temp, 'reset.mjs')
  writeFileSync(preload, `import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
const real = net.createConnection
let left = Number(process.env.RESETS)
net.createConnection = path => {
  if (!String(path).startsWith('/tmp/crew-owner-') || left-- <= 0) return real(path)
  const socket = new net.Socket()
  process.nextTick(() => socket.destroy(Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' })))
  return socket
}
syncBuiltinESMExports()
`)
  const lease = join(f.root, '.git/crew-runs/app-1', 'owner-' + randomUUID() + '.json')
  writeFileSync(lease, JSON.stringify({ socket: join(mkdtempSync('/tmp/crew-owner-'), 'socket') }))
  const reject = resets => spawnSync(process.execPath, [cli, 'reject', 'app-1'], {
    cwd: f.root, encoding: 'utf8', timeout: 30_000,
    env: { ...f.env, RESETS: String(resets), NODE_OPTIONS: '--import ' + pathToFileURL(preload).href },
  })
  assert.equal(reject(1000).status, 1)
  assert.ok(existsSync(lease))
  const retried = reject(1)
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(existsSync(lease), false)
})

test('a request started by MCP outlives the server and never exceeds the open limit', async t => {
  const f = fixture(t)
  writeFileSync(join(f.temp, 'hold'), '')
  const mcp = f.mcp()
  for (const id of ['app-1', 'app-2', 'app-3']) {
    assert.equal((await mcp.tool('crew_start', { task: id, goal: 'Add an item' })).status, 'scoping')
  }
  assert.match((await mcp.tool('crew_start', { task: 'app-4', goal: 'Add an item' })).error, /3 pedidos sin terminar/)
  assert.match((await mcp.tool('crew_start', { task: 'app-1', goal: 'Another goal' })).error, /sigue activa/)
  await f.until(() => f.agents().length === 3)
  mcp.child.kill('SIGKILL')
  await once(mcp.child, 'exit')
  rmSync(join(f.temp, 'hold'))
  await f.until(() => f.rows().filter(row => row.status === 'awaiting-approval').length === 3)

  const next = f.mcp()
  const { tasks: [detail] } = await next.tool('crew_status', { task: 'app-2' })
  assert.equal(detail.goal, 'Add an item')
  assert.equal(detail.plan, 'Edit the catalog')
  assert.ok((await next.tool('crew_status', { task: 'missing' })).error)
  assert.ok(f.agents().every(agent => ['scope', 'planner'].includes(agent.role)))
})
