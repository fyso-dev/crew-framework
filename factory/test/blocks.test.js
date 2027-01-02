import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { writeFakeCli } from '../test-support/fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const block = (id, needs = [], extra = {}) => ({
  id, goal: 'Build ' + id, files: [id + '.txt'], criteria: [1], needs, checks: [id], ...extra,
})
const abc = [block('a'), block('b'), block('c', ['a', 'b'])]

const fake = String.raw`
const fs = require('node:fs')
const dir = process.env.BLOCKS_TEST
const scenario = process.env.BLOCKS_SCENARIO
const trace = event => fs.appendFileSync(dir + '/trace', JSON.stringify(event) + '\n')
const seen = () => fs.existsSync(dir + '/trace') ? fs.readFileSync(dir + '/trace', 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []
const until = async condition => {
  const end = Date.now() + 15000
  while (!condition()) {
    if (Date.now() > end) process.exit(3)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
const say = text => console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
const done = () => console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } }))
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', async () => {
  if (prompt.startsWith('Review this checked candidate')) {
    const reviews = seen().filter(event => event.role === 'reviewer').length
    trace({ role: 'reviewer', blocks: prompt.includes('Separate workers built these blocks') })
    const reject = scenario === 'review' && reviews === 0
    say(JSON.stringify({ verdict: reject ? 'changes-requested' : 'approved',
      findings: reject ? [{ path: 'a.txt', line: 1, message: 'Review marker' }] : [] }))
    return done()
  }
  if (process.argv.includes('read-only')) {
    trace({ role: 'planner', asked: prompt.includes('crew-blocks') })
    say(fs.readFileSync(dir + '/plan', 'utf8'))
    return done()
  }
  const task = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1))
  const launches = seen().filter(event => event.role === 'start' && event.id === task.id).length
  trace({ role: 'start', id: task.id, prompt, network: process.argv.find(arg => arg.includes('network_access')) })
  console.log(JSON.stringify({ type: 'turn.started' }))
  const started = id => seen().some(event => event.role === 'start' && event.id === id)
  if (scenario === 'barrier' && ['A-1', 'B-1'].includes(task.id)) await until(() => started('A-1') && started('B-1'))
  if (scenario === 'hold' && !fs.existsSync(dir + '/release')) await until(() => fs.existsSync(dir + '/release'))
  if (scenario === 'scope' && task.id === 'A-1') fs.writeFileSync('b.txt', 'stolen')
  if (scenario === 'escape' && task.id === 'A-1') {
    fs.unlinkSync('a.txt')
    fs.symlinkSync(dir + '/repo/a.txt', 'a.txt')
    trace({ role: 'end', id: task.id })
    return done()
  }
  for (const file of task.files) {
    const broken = (scenario === 'local-failure' && task.id === 'A-1' && launches === 0) || scenario === 'always-broken'
    const inputs = file === 'c.txt' ? fs.readFileSync('a.txt', 'utf8') + fs.readFileSync('b.txt', 'utf8') : ''
    // An idle worker writes the same broken content on every launch.
    const idle = scenario === 'idle-worker' && task.id === 'A-1'
    fs.writeFileSync(file, idle ? 'broken' : broken ? 'broken ' + launches : 'built by ' + task.id + ' ' + inputs)
  }
  trace({ role: 'end', id: task.id })
  done()
})
`

function fixture(t, { blocks = abc, integration = [2], plan, policy = {}, workflow = {}, files, prepare, task = {} } = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-blocks-test-')))
  const root = join(temp, 'repo')
  const bin = join(temp, 'bin')
  mkdirSync(root)
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH, BLOCKS_TEST: temp,
    GIT_CONFIG_GLOBAL: join(temp, 'global'), GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  const names = ['a', 'b', 'c', 'd']
  for (const name of names) writeFileSync(join(root, name + '.txt'), 'base ' + name)
  prepare?.(root)
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  writeFakeCli(join(bin, 'codex'), fake)
  writeFileSync(join(temp, 'plan'), plan ?? 'Plan\n```crew-blocks\n' + JSON.stringify({ blocks, integration }) + '\n```')
  const quick = name => [process.execPath, '-e', `
const fs = require('node:fs')
fs.appendFileSync(process.env.BLOCKS_TEST + '/checks', '${name}\\n')
if (process.env.BLOCKS_SCENARIO === 'hold-check' && !fs.existsSync(process.env.BLOCKS_TEST + '/release')) setTimeout(() => {}, 30000)
if (process.env.BLOCKS_SCENARIO === 'environment' && '${name}' === 'a') {
  console.error('npm error code EAI_AGAIN')
  process.exit(1)
}
if (fs.readFileSync('${name}.txt', 'utf8').startsWith('broken')) {
  console.log('not ok 1 - ${name} works')
  process.exitCode = 7
}`]
  const common = [process.execPath, '-e', `
const fs = require('node:fs')
fs.appendFileSync(process.env.BLOCKS_TEST + '/checks', 'common\\n')
if (process.env.BLOCKS_SCENARIO === 'common-failure' && !fs.readFileSync('a.txt', 'utf8').includes('flow')) process.exit(9)`]
  writeFileSync(join(temp, 'task.json'), JSON.stringify({
    id: 'flow', title: 'Build everything', files: files ?? blocks.flatMap(item => item.files), checks: [common], ...task,
    workflow: {
      criteria: ['Each part works', 'They work together'], mode: 'auto', maxAttempts: 3,
      blocks: { maxLaunches: 12, checks: Object.fromEntries(names.map(name => [name, quick(name)])), ...policy }, ...workflow,
    },
  }))
  t.after(() => {
    writeFileSync(join(temp, 'release'), '')
    for (const record of git('worktree', 'list', '--porcelain', '-z').split('\0\0').slice(1)) {
      const field = record.split('\0')[0]
      if (field.startsWith('worktree ')) git('worktree', 'remove', '--force', field.slice(9))
    }
    rmSync(temp, { recursive: true, force: true })
  })
  const lines = file => existsSync(join(temp, file)) ? readFileSync(join(temp, file), 'utf8').trim().split('\n') : []
  const runs = join(root, '.git', 'crew-runs')
  const f = {
    temp, root, git,
    crew: (scenario, args, extra = {}) => spawnSync(process.execPath, [cli, ...args], {
      cwd: root, env: { ...env, BLOCKS_SCENARIO: scenario, ...extra }, encoding: 'utf8', timeout: 45_000,
    }),
    spawn: (scenario, args) => spawn(process.execPath, [cli, ...args], {
      cwd: root, env: { ...env, BLOCKS_SCENARIO: scenario }, stdio: 'ignore',
    }),
    run: scenario => f.crew(scenario, ['run', join(temp, 'task.json')]),
    // An agent can still be writing the last line.
    trace: () => (existsSync(join(temp, 'trace')) ? readFileSync(join(temp, 'trace'), 'utf8') : '').split('\n').slice(0, -1).map(line => JSON.parse(line)),
    starts: () => f.trace().filter(event => event.role === 'start').map(event => event.id),
    roles: role => f.trace().filter(event => event.role === role).length,
    checks: name => lines('checks').filter(line => line === name).length,
    state: () => JSON.parse(readFileSync(join(runs, 'flow', 'state.json'), 'utf8')),
    events: () => readFileSync(join(runs, 'flow.jsonl'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)),
    child: id => JSON.parse(readFileSync(join(runs, 'flow', 'blocks', id, 'state.json'), 'utf8')),
    // Rewinds the records to the moment before Crew could confirm the dispatch.
    forgetLaunch(id) {
      const directory = join(runs, 'flow', 'blocks')
      const receipt = readdirSync(join(directory, id), { recursive: true }).map(name => join(directory, id, name))
        .find(file => file.endsWith('.json') && JSON.parse(readFileSync(file, 'utf8')).status === 'dispatched')
      const record = JSON.parse(readFileSync(receipt, 'utf8'))
      writeFileSync(receipt, JSON.stringify({ ...record, status: 'launching' }))
      const { workerAttempts, ...state } = f.child(id)
      state.checkpoint.reservation = record.token
      writeFileSync(join(directory, id, 'state.json'), JSON.stringify(state))
      const journal = join(directory, id + '.jsonl')
      writeFileSync(journal, readFileSync(journal, 'utf8').split('\n').filter(line => !line.includes('"type":"attempt"')).join('\n'))
    },
    children: () => existsSync(join(runs, 'flow', 'blocks'))
      ? readdirSync(join(runs, 'flow', 'blocks')).filter(name => !name.endsWith('.jsonl')).sort() : [],
    result: name => readFileSync(join(f.state().workspace.cwd, name + '.txt'), 'utf8'),
    async until(condition) {
      const end = Date.now() + 20_000
      while (!condition()) {
        assert.ok(Date.now() < end, 'timed out')
        await delay(25)
      }
    },
  }
  return f
}

function ok(result) {
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr)
  return result.stdout
}

test('independent blocks overlap, dependents wait and one review covers the integrated result', t => {
  const f = fixture(t)
  ok(f.run('barrier'))
  const order = f.trace().filter(event => ['start', 'end'].includes(event.role)).map(event => event.role + ' ' + event.id)
  assert.deepEqual(order.slice(0, 2).sort(), ['start A-1', 'start B-1'])
  assert.deepEqual(order.slice(-2), ['start C-1', 'end C-1'])
  assert.equal(order.length, 6)
  assert.equal(f.roles('planner'), 1)
  assert.equal(f.roles('reviewer'), 1)
  assert.equal(f.checks('common'), 1)
  assert.equal(f.state().phase, 'review')
  assert.equal(f.result('c'), 'built by C-1 built by A-1 built by B-1 ')
  assert.equal(readFileSync(join(f.root, 'a.txt'), 'utf8'), 'base a')
  assert.equal(f.git('status', '--porcelain'), '')
  assert.ok(f.trace().find(event => event.role === 'reviewer').blocks)
  const usage = ok(f.crew('barrier', ['usage', 'flow']))
  for (const id of ['A-1', 'B-1', 'C-1']) assert.match(usage, new RegExp(id + ' impl\\. 1'))
  assert.doesNotMatch(usage, /crew\/bloques/)
  assert.match(usage, /REGISTRADO +50 /)
  assert.match(ok(f.crew('barrier', ['watch', 'flow'])), /block +C · c · verificado/)
})

test('every block worktree gets the setup, one install at a time', t => {
  // The directory makes a second install fail while another one is running.
  const setup = [[process.execPath, '-e', `
const fs = require('node:fs')
const dir = process.env.BLOCKS_TEST
fs.mkdirSync(dir + '/installing')
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
fs.appendFileSync(dir + '/setups', process.cwd() + '\\n')
fs.rmdirSync(dir + '/installing')`]]
  const f = fixture(t, { task: { setup } })
  ok(f.run('barrier'))
  const installed = readFileSync(join(f.temp, 'setups'), 'utf8').trim().split('\n')
  assert.equal(installed.length, 4)
  assert.equal(new Set(installed).size, 4)
})

test('a third independent block waits for capacity', t => {
  const f = fixture(t, {
    blocks: [block('a'), block('b'), block('c'), block('d')], workflow: { worker: { network: false } },
  })
  ok(f.run('barrier'))
  for (const { network } of f.trace().filter(event => event.role === 'start')) {
    assert.equal(network, 'sandbox_workspace_write.network_access=false')
  }
  let active = 0
  let peak = 0
  for (const { role } of f.trace()) {
    if (role === 'start') peak = Math.max(peak, ++active)
    if (role === 'end') active--
  }
  assert.equal(peak, 2)
  assert.equal(f.starts().length, 4)
})

for (const [name, options] of [
  ['one block', { blocks: [block('a')] }], ['no plan of blocks', { plan: 'Plain plan', files: ['a.txt'] }],
  ['a dependency chain', { blocks: [block('a'), block('b', ['a'])] }],
  ['too few launches', { policy: { maxLaunches: 2 } }],
]) {
  test(name + ' follows the serial path', t => {
    const f = fixture(t, options)
    ok(f.run('serial'))
    assert.deepEqual(f.starts(), ['flow'])
    assert.deepEqual(f.children(), [])
  })
}

test('without the option the planner is not asked for blocks', t => {
  const f = fixture(t, { workflow: { blocks: undefined } })
  ok(f.run('serial'))
  assert.equal(f.trace().find(event => event.role === 'planner').asked, false)
  assert.deepEqual(f.starts(), ['flow'])
})

for (const [name, blocks] of [
  ['a cycle', [block('a', ['b']), block('b', ['a']), block('c')]],
  ['two writers', [block('a'), block('b', [], { files: ['a.txt'] }), block('c', [], { files: ['b.txt', 'c.txt'] })]],
  ['an unknown check', [block('a', [], { checks: ['deploy'] }), block('b'), block('c')]],
  ['a foreign file', [block('a', [], { files: ['a.txt', 'd.txt'] }), block('b'), block('c')]],
]) {
  test('a plan with ' + name + ' launches nothing', t => {
    const f = fixture(t, { blocks, files: ['a.txt', 'b.txt', 'c.txt'] })
    assert.equal(f.run('invalid').status, 1)
    assert.equal(f.state().phase, 'failed')
    assert.deepEqual(f.starts(), [])
  })
}

test('a supervised plan shows its blocks and waits for approval', t => {
  const f = fixture(t, { workflow: { mode: 'supervised' } })
  assert.match(ok(f.run('barrier')), /blocks +3 bloques/)
  assert.deepEqual(f.starts(), [])
  ok(f.crew('barrier', ['approve', 'flow']))
  assert.equal(f.starts().length, 3)
})

test('a block that writes outside its files stops the run before publication', t => {
  const f = fixture(t)
  assert.equal(f.run('scope').status, 1)
  assert.equal(f.state().phase, 'paused')
  assert.equal(f.state().outcome.reason, 'scope')
  assert.ok(!f.starts().includes('C-1'))
  assert.equal(f.roles('reviewer'), 0)
  assert.equal(f.git('status', '--porcelain'), '')
  assert.equal(readFileSync(join(f.root, 'b.txt'), 'utf8'), 'base b')
})

test('a local failure returns to its block without spending a review', t => {
  const f = fixture(t)
  ok(f.run('local-failure'))
  assert.deepEqual(f.starts().sort(), ['A-1', 'A-1', 'B-1', 'C-1'])
  assert.match(f.trace().filter(event => event.id === 'A-1' && event.role === 'start')[1].prompt, /exited with code 7/)
  assert.equal(f.roles('reviewer'), 1)
  assert.equal(f.checks('common'), 1)
})

test('a common failure gets one coordinated repair before any review', t => {
  const f = fixture(t)
  ok(f.run('common-failure'))
  assert.deepEqual(f.starts().filter(id => id === 'flow'), ['flow'])
  assert.equal(f.starts().at(-1), 'flow')
  assert.equal(f.checks('common'), 2)
  assert.equal(f.roles('reviewer'), 1)
  assert.equal(f.state().coordinated, true)
})

test('review findings rebuild their owner and dependents and keep the rest', t => {
  const f = fixture(t)
  ok(f.run('review'))
  assert.deepEqual(f.starts().sort(), ['A-1', 'A-2', 'B-1', 'C-1', 'C-2'])
  const prompt = id => f.trace().find(event => event.role === 'start' && event.id === id).prompt
  assert.match(prompt('A-2'), /Review marker/)
  assert.doesNotMatch(prompt('C-2'), /Review marker/)
  assert.equal(f.result('c'), 'built by C-2 built by A-2 built by B-1 ')
  assert.equal(f.roles('reviewer'), 2)
  assert.equal(f.checks('common'), 2)
  assert.equal(f.checks('b'), 1)
  assert.ok(f.events().some(event => event.type === 'block' && event.block === 'B' && event.status === 'reutilizado'))
  const [first, second] = f.events().filter(event => event.type === 'review-verdict')
  assert.notEqual(first.candidate.tree, second.candidate.tree)
})

test('the launch budget stops one dispatch before exceeding it', t => {
  const f = fixture(t, { policy: { maxLaunches: 4 } })
  assert.equal(f.run('review').status, 1)
  assert.equal(f.starts().length, 4)
  assert.equal(f.state().outcome.reason, 'blocks-budget')
  assert.equal(f.crew('review', ['resume', 'flow']).status, 1)
  assert.equal(f.starts().length, 4)
})

test('a repeated failure pauses and keeps the independent block', t => {
  const f = fixture(t, { workflow: { maxAttempts: 1 } })
  assert.equal(f.run('local-failure').status, 1)
  assert.equal(f.state().phase, 'paused')
  // The parent run shows what the stopped block's check printed.
  assert.deepEqual(f.state().outcome.failures, ['not ok 1 - a works'])
  assert.deepEqual(f.starts().sort(), ['A-1', 'B-1'])
  assert.equal(f.child('B-1').phase, 'completed')
  assert.equal(f.roles('reviewer'), 0)
})

test('a block worker that changes nothing pauses, and resuming repeats its check without a launch', t => {
  const f = fixture(t, { workflow: { maxAttempts: 3 } })
  assert.equal(f.run('idle-worker').status, 1)
  assert.equal(f.state().outcome.reason, 'worker-no-changes')
  assert.match(f.state().outcome.message, /Bloque A: El worker no cambió nada/)
  assert.equal(f.checks('a'), 1)
  const starts = f.starts().length
  assert.equal(f.crew('idle-worker', ['resume', 'flow']).status, 1)
  assert.equal(f.state().outcome.reason, 'check-repeated')
  assert.equal(f.checks('a'), 2)
  assert.equal(f.starts().length, starts)
})

test('pausing and resuming keeps one record per block and does not relaunch finished work', async t => {
  const f = fixture(t)
  const child = f.spawn('hold', ['run', join(f.temp, 'task.json')])
  const exit = once(child, 'exit')
  await f.until(() => f.starts().length === 2 && ['A-1', 'B-1'].every(id => f.child(id).workerAttempts === 1))
  ok(f.crew('hold', ['pause', 'flow']))
  await exit
  assert.equal(f.state().phase, 'paused')
  assert.equal(f.state().outcome.reason, 'operator')
  assert.equal(f.state().workerAttempts ?? 0, 0)
  assert.ok(['A-1', 'B-1'].every(id => f.child(id).group === null))
  ok(f.crew('resumed', ['resume', 'flow']))
  assert.deepEqual(f.children(), ['A-1', 'B-1', 'C-1'])
  assert.deepEqual(f.starts().sort(), ['A-1', 'A-1', 'B-1', 'B-1', 'C-1'])
  assert.equal(f.state().phase, 'review')
})

test('a killed supervisor is reconciled before resuming its blocks', async t => {
  const f = fixture(t)
  const child = f.spawn('hold', ['run', join(f.temp, 'task.json')])
  const exit = once(child, 'exit')
  await f.until(() => f.starts().length === 2 && ['A-1', 'B-1'].every(id => f.child(id).workerAttempts === 1))
  child.kill('SIGKILL')
  await exit
  ok(f.crew('resumed', ['resume', 'flow']))
  assert.deepEqual(f.children(), ['A-1', 'B-1', 'C-1'])
  assert.equal(f.child('A-1').workerAttempts, 2)
  assert.equal(f.state().phase, 'review')
})

test('a changed environment repeats a local check without another launch', t => {
  const f = fixture(t, { workflow: { maxAttempts: 2 }, blocks: [block('a'), block('b'), block('c', ['a'])] })
  assert.equal(f.run('always-broken').status, 1)
  writeFileSync(join(f.temp, 'plan'), '')
  const paused = f.starts().length
  assert.equal(f.crew('always-broken', ['resume', 'flow']).status, 1)
  assert.equal(f.starts().length, paused)

  const g = fixture(t, { workflow: { maxAttempts: 1 } })
  assert.equal(g.run('local-failure').status, 1)
  assert.equal(g.checks('b'), 1)
  const starts = g.starts().length
  const extra = { PATH: join(g.temp, 'bin') + delimiter + process.env.PATH + delimiter + g.temp }
  assert.equal(g.crew('local-failure', ['resume', 'flow'], extra).status, 1)
  assert.equal(g.checks('b'), 2)
  assert.equal(g.starts().length, starts)
})

test('an environment failure in a block pauses without a repair and resumes without another launch', t => {
  const f = fixture(t, { workflow: { maxAttempts: 1 } })
  assert.equal(f.run('environment').status, 1)
  assert.equal(f.state().outcome.reason, 'check-environment')
  assert.match(f.state().outcome.message, /Bloque A: El control 1 .*EAI_AGAIN/)
  assert.deepEqual(f.starts().sort(), ['A-1', 'B-1'])
  assert.equal(f.crew('environment', ['resume', 'flow']).status, 1)
  assert.equal(f.state().outcome.reason, 'check-environment')
  assert.deepEqual(f.starts().sort(), ['A-1', 'B-1'])
  ok(f.crew('resumed', ['resume', 'flow']))
  assert.deepEqual(f.starts().sort(), ['A-1', 'B-1', 'C-1'])
  assert.equal(f.state().phase, 'review')
})

test('a link to the original checkout stops the run before its check', t => {
  const f = fixture(t)
  assert.equal(f.run('escape').status, 1)
  assert.equal(f.state().outcome.reason, 'scope')
  assert.equal(f.checks('a'), 0)
  assert.equal(readFileSync(join(f.root, 'a.txt'), 'utf8'), 'base a')
})

test('an interrupted check resumes without another launch', async t => {
  const f = fixture(t, { workflow: { maxAttempts: 1 }, policy: { maxLaunches: 3 } })
  const child = f.spawn('hold-check', ['run', join(f.temp, 'task.json')])
  const exit = once(child, 'exit')
  await f.until(() => f.checks('a') + f.checks('b') === 1 && f.trace().filter(event => event.role === 'end').length === 2)
  ok(f.crew('hold-check', ['pause', 'flow']))
  await exit
  assert.equal(f.state().phase, 'paused')
  ok(f.crew('resumed', ['resume', 'flow']))
  assert.deepEqual(f.starts().sort(), ['A-1', 'B-1', 'C-1'])
  assert.equal(f.state().phase, 'review')
})

test('a failure found by a resumed check reaches the next attempt', async t => {
  const f = fixture(t, { workflow: { maxAttempts: 2 } })
  const child = f.spawn('hold-check', ['run', join(f.temp, 'task.json')])
  const exit = once(child, 'exit')
  await f.until(() => f.checks('a') + f.checks('b') === 1 && f.trace().filter(event => event.role === 'end').length === 2)
  ok(f.crew('hold-check', ['pause', 'flow']))
  await exit
  writeFileSync(join(f.child('A-1').workspace.cwd, 'a.txt'), 'broken')
  ok(f.crew('resumed', ['resume', 'flow']))
  const starts = f.trace().filter(event => event.role === 'start' && event.id === 'A-1')
  assert.equal(starts.length, 2)
  assert.match(starts[1].prompt, /exited with code 7/)
  assert.deepEqual(f.starts().filter(id => id === 'B-1'), ['B-1'])
})

test('a base link outside the worktree launches nothing', t => {
  const f = fixture(t, { prepare(root) {
    rmSync(join(root, 'a.txt'))
    symlinkSync(join(root, 'b.txt'), join(root, 'a.txt'))
  } })
  assert.equal(f.run('barrier').status, 1)
  assert.equal(f.state().outcome.reason, 'scope')
  assert.deepEqual(f.starts(), [])
})

test('an uncertain launch blocks every other block', async t => {
  const f = fixture(t)
  const child = f.spawn('hold', ['run', join(f.temp, 'task.json')])
  const exit = once(child, 'exit')
  await f.until(() => f.starts().length === 2 && ['A-1', 'B-1'].every(id => f.child(id).workerAttempts === 1))
  child.kill('SIGKILL')
  await exit
  f.forgetLaunch('B-1')
  assert.equal(f.crew('resumed', ['resume', 'flow']).status, 1)
  assert.equal(f.state().outcome.reason, 'worker-launch-unconfirmed')
  assert.equal(f.starts().length, 2)
})
