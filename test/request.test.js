import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeFakeCli } from '../test-support/fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const proposal = { title: 'Update the catalog', files: ['src/catalogo.js'], criteria: ['The catalog has the new item.'] }
const scope = { allow: ['src/**'], deny: ['src/private/**'], protected: ['test/**', 'package.json'] }

function fixture(t, { answer = JSON.stringify(proposal), task } = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-request-test-')))
  const root = join(temp, 'repo')
  const bin = join(temp, 'bin')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH, REQUEST_TEST: temp, TMPDIR: temp,
    GIT_CONFIG_GLOBAL: join(temp, 'global'), GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  writeFileSync(join(root, 'src/catalogo.js'), 'base\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Baseline')
  writeFileSync(join(root, 'private.env'), 'private')
  writeFileSync(join(temp, 'answer'), answer)
  writeFileSync(join(temp, 'project.json'), JSON.stringify({ task: task ?? {
    scope, checks: [[process.execPath, '-e', '']], workflow: { mode: 'auto' },
  } }))
  writeFakeCli(join(bin, 'codex'), String.raw`
const fs = require('node:fs')
const dir = process.env.REQUEST_TEST
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', async () => {
  const role = prompt.startsWith('Propose the scope') ? 'scope'
    : prompt.startsWith('Review this checked candidate') ? 'reviewer'
    : process.argv.includes('read-only') ? 'planner' : 'worker'
  fs.appendFileSync(dir + '/agents.log', JSON.stringify({ role, prompt, args: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync('.') }) + '\n')
  while (role === 'scope' && fs.existsSync(dir + '/hold')) await new Promise(done => setTimeout(done, 20))
  if (role === 'worker') fs.appendFileSync('src/catalogo.js', 'edited\n')
  const text = { scope: fs.readFileSync(dir + '/answer', 'utf8'), planner: 'Edit the catalog', reviewer: '{"verdict":"approved","findings":[]}' }[role]
  if (text) console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } }))
})
`)
  const children = []
  t.after(async () => {
    rmSync(join(temp, 'hold'), { force: true })
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
    // A detached request may still be finishing.
    for (let poll = 0; poll < 200 && existsSync(join(root, '.git/crew-requests')); poll++) {
      if (!rows().some(row => ['scoping', 'starting', 'active'].includes(row.status))) break
      await delay(50)
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
  })
  const options = { cwd: root, env, encoding: 'utf8', timeout: 30_000 }
  const crew = (...args) => spawnSync(process.execPath, [cli, ...args], options)
  const module = new URL('../src/request.js', import.meta.url).href
  const rows = id => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { readRequests } from ${JSON.stringify(module)}
console.log(JSON.stringify(await readRequests(process.argv[1], process.argv[2])))`, join(root, '.git/crew-runs'), ...(id ? [id] : [])], options)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return {
    temp, root, git, crew, rows,
    config: join(temp, 'project.json'),
    request: (id, goal = 'Add an item to the catalog') => crew('request', join(temp, 'project.json'), id, goal),
    // An agent can still be writing the last line.
    agents: () => existsSync(join(temp, 'agents.log'))
      ? readFileSync(join(temp, 'agents.log'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [],
    async until(check) {
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        if (await check()) return
        await delay(20)
      }
      assert.fail('Timed out')
    },
    mcp() {
      const child = spawn(process.execPath, [cli, 'mcp', join(temp, 'project.json')], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
      children.push(child)
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      let id = 0
      const read = async () => {
        const { value, done } = await lines.next()
        assert.ok(!done, stderr)
        return JSON.parse(value)
      }
      const send = message => child.stdin.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n')
      const rpc = async (method, params) => {
        send({ jsonrpc: '2.0', id: ++id, method, params })
        const response = await read()
        assert.equal(response.id, id)
        return response
      }
      return {
        child, send, read, rpc,
        async tool(name, input) {
          const { result } = await rpc('tools/call', { name, arguments: input })
          const [{ text }] = result.content
          return result.isError ? { error: text } : JSON.parse(text)
        },
      }
    },
  }
}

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
