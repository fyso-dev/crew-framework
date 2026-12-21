import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdtemp, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {manualCommand, openHumanActionTerminal, terminalPlan, terminalScript, TerminalUnavailable} from './human-action-terminal.mjs'

// Nothing here starts a process: `check` and `spawn` are recording stubs.
const id = '3f2b8c1e-5d4a-4b7e-9c60-1a2b3c4d5e6f'
const base = {nodePath:'/opt/node/bin/node', crewPath:'/opt/crew/crew.mjs'}
const present = async () => {}
const absent = async () => { throw Object.assign(Error('missing'), {code:'ENOENT'}) }
const request = (workspace = '/work/project', decision = 'run') => ({workspace, id, decision})
const rejects = (promise, code) => assert.rejects(promise, error => error instanceof TerminalUnavailable && error.code === code)
const words = (workspace, decision = 'run') => [base.nodePath, base.crewPath, 'actions', '--state-root', workspace, decision, id]

test('macOS passes only static source and positional argv to osascript', async () => {
  const workspace = "/Users/owner/My Work/it's $(touch x);`y`"
  const plan = await terminalPlan(request(workspace, 'reject'), {...base, platform:'darwin', env:{HOME:'/Users/owner'}, check:present})
  assert.equal(plan.file, '/usr/bin/osascript')
  assert.deepEqual(plan.args, ['-e', terminalScript, ...words(workspace, 'reject')])
  assert.ok(!terminalScript.includes(id) && !terminalScript.includes('Users') && !terminalScript.includes('${'))
  assert.match(terminalScript, /quoted form of/)
  assert.match(terminalScript, /on run argv/)
})

test('the terminal receives a fixed environment and only the handoff words', async () => {
  const env = {HOME:'/home/o', PATH:'/usr/bin', DISPLAY:':0', CREW_SESSION:'agent-session', CREW_AGENT:'developer', CREW_STATE_ROOT:'/x',
    OPENAI_API_KEY:'secret', GITHUB_TOKEN:'secret'}
  const plan = await terminalPlan(request(), {...base, platform:'linux', env, check:present})
  assert.deepEqual(plan.env, {HOME:'/home/o', PATH:'/usr/bin', DISPLAY:':0'})
  assert.equal(plan.file, '/usr/bin/x-terminal-emulator')
  assert.deepEqual(plan.args, ['-e', ...words('/work/project')])
  assert.ok(plan.args.every(arg => typeof arg === 'string'))
  assert.equal(plan.args.some(arg => /payload|argv|prompt/.test(arg)), false)
})

test('only a lowercase UUID and the run or reject decisions are accepted', async () => {
  const options = {...base, platform:'darwin', env:{}, check:present}
  for (const bad of ['', 'x', id.toUpperCase(), id + ';id', id + ' ', '../' + id, `${id}\n`, undefined, 7])
    await assert.rejects(terminalPlan({workspace:'/work/project', id:bad, decision:'run'}, options), TypeError)
  for (const decision of ['approve', 'done', 'RUN', 'run ', '--help', undefined, ['run']])
    await assert.rejects(terminalPlan({workspace:'/work/project', id, decision}, options), TypeError)
  assert.throws(() => manualCommand(id, 'delete'), TypeError)
  assert.throws(() => manualCommand('a;b', 'run'), TypeError)
  assert.equal(manualCommand(id, 'run'), `crew actions run ${id}`)
  assert.equal(manualCommand(id, 'reject'), `crew actions reject ${id}`)
})

test('relative paths and control characters never reach a terminal', async () => {
  const options = {...base, platform:'darwin', env:{}, check:present}
  for (const workspace of ['project', './project', '', '/work/pro\nject', '/work/pro\u001bject', '/work/pro\u0000ject', undefined, ['/work']])
    await rejects(terminalPlan({workspace, id, decision:'run'}, options), 'unsafe')
  await rejects(terminalPlan(request(), {...options, nodePath:'node'}), 'unsafe')
  await rejects(terminalPlan(request(), {...options, crewPath:'crew.mjs'}), 'unsafe')
})

test('Linux needs a graphical session, the absolute terminal and paths that no terminal can split', async () => {
  const linux = {...base, platform:'linux', check:present}
  await rejects(terminalPlan(request(), {...linux, env:{}}), 'unsupported')
  await rejects(terminalPlan(request(), {...linux, env:{DISPLAY:':0'}, check:absent}), 'unsupported')
  for (const workspace of ['/work/my project', "/work/it's", '/work/$HOME', '/work/a;b', '/work/a"b', '/work/a*'])
    await rejects(terminalPlan(request(workspace), {...linux, env:{DISPLAY:':0'}}), 'unsafe')
  assert.equal((await terminalPlan(request(), {...linux, env:{WAYLAND_DISPLAY:'wayland-0'}})).file, '/usr/bin/x-terminal-emulator')
})

test('remote, automated, disabled and unsupported hosts fail with a reason', async () => {
  const options = {...base, check:present}
  for (const env of [{SSH_CONNECTION:'1 2 3 4'}, {SSH_CLIENT:'1 2 3'}, {SSH_TTY:'/dev/pts/1'}, {CI:'true'}])
    await rejects(terminalPlan(request(), {...options, platform:'darwin', env}), 'remote')
  await rejects(terminalPlan(request(), {...options, platform:'darwin', env:{CREW_HUMAN_ACTION_TERMINAL:'0'}}), 'disabled')
  await rejects(terminalPlan(request(), {...options, platform:'win32', env:{}}), 'unsupported')
  await rejects(terminalPlan(request(), {...options, platform:'darwin', env:{}, check:absent}), 'unsupported')
})

function recorder(behavior) {
  const calls = []
  const spawn = (file, args, options) => {
    const child = new EventEmitter()
    child.unref = () => { child.unreferenced = true }
    calls.push({file, args, options, child})
    behavior(child)
    return child
  }
  return {calls, spawn}
}

test('the opener starts one detached process without a shell and reports its outcome', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-terminal-')))
  try {
    const options = {...base, platform:'darwin', env:{HOME:'/Users/o', CREW_SESSION:'x'}, check:present}
    const done = recorder(child => setImmediate(() => child.emit('exit', 0)))
    assert.deepEqual(await openHumanActionTerminal(request(workspace), {...options, spawn:done.spawn}), {opened:true})
    assert.equal(done.calls.length, 1)
    const [{file, args, options:spawnOptions, child}] = done.calls
    assert.equal(file, '/usr/bin/osascript')
    assert.deepEqual(args.slice(-7), words(workspace))
    assert.deepEqual(spawnOptions, {env:{HOME:'/Users/o'}, stdio:'ignore', detached:true, windowsHide:true, shell:false})
    assert.equal(child.unreferenced, true)

    const failed = recorder(child => setImmediate(() => child.emit('exit', 1)))
    await rejects(openHumanActionTerminal(request(workspace), {...options, spawn:failed.spawn}), 'failed')
    const broken = recorder(child => setImmediate(() => child.emit('error', Error('spawn failed'))))
    await rejects(openHumanActionTerminal(request(workspace), {...options, spawn:broken.spawn}), 'failed')
    await rejects(openHumanActionTerminal(request(workspace), {...options, spawn() { throw Error('boom') }}), 'failed')
    const missing = recorder(() => {})
    await rejects(openHumanActionTerminal(request(join(workspace, 'missing')), {...options, spawn:missing.spawn}), 'unsafe')
    assert.equal(missing.calls.length, 0)
  } finally { await rm(workspace, {recursive:true, force:true}) }
})

test('a terminal that is still starting after the wait counts as opened', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-terminal-')))
  try {
    const slow = recorder(() => {})
    const options = {...base, platform:'linux', env:{DISPLAY:':0'}, check:present, spawn:slow.spawn}
    assert.deepEqual(await openHumanActionTerminal(request(workspace), options), {opened:true})
    assert.equal(slow.calls[0].args[0], '-e')
  } finally { await rm(workspace, {recursive:true, force:true}) }
})
