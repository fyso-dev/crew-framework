import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {startGlobalUi, startUi} from './server.mjs'

// The server's timers are unref'd, so process.getActiveResourcesInfo() would not show them.
function trackTimers(t) {
  const live = new Map(), created = []
  const real = {setTimeout, setInterval, clearTimeout, clearInterval}
  const track = (name, once) => (callback, ms, ...args) => {
    const ours = /\/crew-ui\/(?!server-timers)/.test(Error().stack)
    const timer = real[name]((...values) => { if (once) live.delete(timer); callback(...values) }, ms, ...args)
    if (ours) { live.set(timer, ms); created.push(ms) }
    return timer
  }
  const clear = name => timer => { live.delete(timer); real[name](timer) }
  Object.assign(globalThis, {setTimeout:track('setTimeout', true), setInterval:track('setInterval', false),
    clearTimeout:clear('clearTimeout'), clearInterval:clear('clearInterval')})
  t.after(() => {
    Object.assign(globalThis, real)
    for (const timer of live.keys()) real.clearInterval(timer)
  })
  return {live, created}
}

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-timers-')))
  await mkdir(join(workspace, '.crew'), {mode:0o700})
  await writeFile(join(workspace, '.crew', 'live.log'), '', {mode:0o600})
  const previous = {...process.env}
  Object.assign(process.env, {HOME:workspace, CREW_UI_PORT:'0', CREW_SCHEDULER:'0', CREW_CLAUDE_BIN:join(workspace, 'missing')})
  delete process.env.CREW_THREAD_SUMMARIES
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
    await rm(workspace, {recursive:true, force:true})
  })
  return workspace
}

async function closeWithoutTimers(server, {live, created}) {
  assert.ok(created.includes(3000) && created.includes(15000), 'the summary timers started')
  server.closeAllConnections()
  await new Promise(done => server.close(done))
  assert.deepEqual([...live.values()].filter(ms => ms >= 3000), [])
  // Short waits of work already under way may still be finishing.
  for (let waited = 0; live.size && waited < 1000; waited += 20) await delay(20)
  assert.deepEqual([...live.values()], [])
}

test('closing the global server clears every timer it started', async t => {
  const workspace = await project(t)
  const timers = trackTimers(t)
  const server = await startGlobalUi(workspace, {mode:'--claude'})
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/')
  assert.equal(response.status, 200)
  await response.text()
  await closeWithoutTimers(server, timers)
})

test('closing a project server stops the queued session summaries', async t => {
  const workspace = await project(t)
  delete process.env.CLAUDE_CONFIG_DIR
  const calls = join(workspace, 'calls'), bin = join(workspace, 'claude')
  await writeFile(bin, '#!/bin/sh\necho call >> "' + calls + '"\nexec sleep 1\n', {mode:0o755})
  process.env.CREW_CLAUDE_BIN = bin
  const folder = join(workspace, '.claude', 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'))
  await mkdir(folder, {recursive:true})
  for (const digit of ['1', '2', '3']) {
    const base = {cwd:join(workspace, 'worktrees', 'ETP-' + digit), timestamp:new Date().toISOString()}
    const sessionId = [8, 4, 4, 4, 12].map(length => digit.repeat(length)).join('-')
    await writeFile(join(folder, sessionId + '.jsonl'), [
      {...base, sessionId, type:'user', message:{content:'task ' + digit}},
      {...base, sessionId, type:'assistant', message:{id:'m' + digit, model:'claude-x', content:[{type:'text', text:'done ' + digit}]}},
    ].map(line => JSON.stringify(line)).join('\n') + '\n')
  }
  const timers = trackTimers(t)
  const server = await startUi(join(workspace, '.crew', 'live.log'), {mode:'--claude', etendo:true})
  t.after(() => { server.closeAllConnections(); server.close() })
  if (!server.listening) await once(server, 'listening')
  const count = async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean).length
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/events')
  assert.equal(response.status, 200)
  await response.text()
  for (let waited = 0; !(await count()) && waited < 5000; waited += 20) await delay(20)
  assert.equal(await count(), 1, 'the first summary call is running')
  await closeWithoutTimers(server, timers)
  await delay(2500) // long enough for the running call to end and the next one to start
  assert.equal(await count(), 1)
})

test('closing a project server clears every timer it started', async t => {
  const workspace = await project(t)
  const timers = trackTimers(t)
  const server = await startUi(join(workspace, '.crew', 'live.log'), {mode:'--claude', etendo:true})
  if (!server.listening) await once(server, 'listening')
  await closeWithoutTimers(server, timers)
})
