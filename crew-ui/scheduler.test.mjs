// Scheduled tasks: durable one-shot jobs, verified callers, atomic dispatch and the real launch path with a fake Claude.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { waitForLaunchCleanup } from '../tests/fixtures/launch-drain.mjs'
import { launchProjectSession } from './launch.mjs'
import { createAdapterRegistry } from './launch-adapters.mjs'
import { createHandler } from './mcp-crew.mjs'
import { acquireLock, writeLaunchRecord } from './operator.mjs'
import { processIdentity } from './processes.mjs'
import {
  cancelJob, createDispatcher, listJobs, maxPendingJobs, parseDueTime, resolveCaller, runDue, scheduleCurrent, scheduleNew, startScheduler,
} from './scheduler.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const cli = join(repo, 'crew.mjs')
const hour = 3600000
const inOneHour = () => new Date(Date.now() + hour).toISOString()
const later = (ms = 2 * hour) => () => Date.now() + ms
const uuid = '11111111-2222-4333-8444-555555555555'
const wait = ms => new Promise(done => setTimeout(done, ms))
async function until(read, ms = 15000) {
  for (let waited = 0; waited < ms; waited += 50) { const value = await read(); if (value?.length ?? value) return value; await wait(50) }
  throw Error('timed out')
}
const cleanEnv = extra => {
  const env = {...process.env, ...extra}
  for (const name of ['CREW_SESSION', 'CREW_AGENT', 'CREW_MODEL', 'CREW_STATE_ROOT', 'CREW_CLI', 'CREW_DELEGATING', 'CREW_EVOLVING', 'CREW_MAKING_TOOL', 'CREW_LAUNCH_ADAPTERS', 'CREW_REQUIRE_CWD_WITHIN']) {
    if (!(extra && name in extra)) delete env[name]
  }
  return env
}

async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scheduler-')))
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  execFileSync(process.execPath, [cli, 'init'], {cwd:workspace, stdio:'pipe', env:cleanEnv()})
  await writeFile(join(workspace, '.crew', 'agents', 'developer.md'), '# role\n')
  return {root, workspace, state:join(workspace, '.crew'), close:() => rm(root, {recursive:true, force:true})}
}

const newJob = (p, extra = {}) => scheduleNew({workspace:p.workspace, state:p.state, at:inOneHour(), agent:'developer', model:'sonnet', prompt:'do it', ...extra})
const recorder = (calls, result = {ok:true}) => async job => { calls.push(job.id); await wait(20); return result }

test('a due time needs an explicit timezone, a real calendar date and the future', () => {
  const now = Date.parse('2030-01-01T00:00:00Z')
  assert.equal(parseDueTime('2030-01-02T10:00:00-03:00', now), Date.parse('2030-01-02T13:00:00Z'))
  assert.equal(parseDueTime('2030-01-02T10:00Z', now), Date.parse('2030-01-02T10:00:00Z'))
  for (const bad of ['2030-01-02T10:00:00', '2030-01-02', 'tomorrow', '', '2030-02-30T10:00:00Z', '2030-01-02T24:00:00Z', '2030-01-02T10:00:00+25:00', 5]) {
    assert.throws(() => parseDueTime(bad, now), /ISO 8601/, String(bad))
  }
  assert.throws(() => parseDueTime('2029-12-31T23:59:59Z', now), /future/)
})

test('jobs are private durable files that can be listed and cancelled once', async () => {
  const p = await project()
  try {
    const job = await newJob(p)
    assert.match(job.target.session, /^scheduled-[0-9a-f]{8}$/)
    const file = join(p.state, 'scheduler', 'pending', job.id + '.json')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.deepEqual((await listJobs(p.state)).map(item => [item.id, item.status]), [[job.id, 'pending']])
    assert.equal((await cancelJob(p.state, job.id)).status, 'cancelled')
    await assert.rejects(cancelJob(p.state, job.id), /not pending/)
    const calls = []
    await runDue({state:p.state, dispatch:recorder(calls), now:later()})
    assert.deepEqual(calls, [])
    assert.deepEqual((await listJobs(p.state)).map(item => item.status), ['cancelled'])
  } finally { await p.close() }
})

test('new jobs are validated and the number of pending jobs is bounded', async () => {
  const p = await project()
  try {
    await assert.rejects(newJob(p, {agent:'tool-maker'}), /development role/)
    await assert.rejects(newJob(p, {model:'gpt-6'}), /model/)
    await assert.rejects(newJob(p, {model:undefined}), /model/)
    await assert.rejects(newJob(p, {prompt:'  '}), /prompt/)
    await assert.rejects(newJob(p, {prompt:'x'.repeat(4001)}), /prompt/)
    await assert.rejects(newJob(p, {session:'../x'}), /session/)
    for (let i = 0; i < maxPendingJobs; i++) await newJob(p)
    await assert.rejects(newJob(p), /Too many pending/)
  } finally { await p.close() }
})

test('a job runs only when due, and concurrent schedulers dispatch it exactly once', async () => {
  const p = await project()
  try {
    const job = await newJob(p)
    const calls = []
    await runDue({state:p.state, dispatch:recorder(calls)})
    assert.deepEqual(calls, [], 'not due yet')
    await Promise.all(Array.from({length:6}, () => runDue({state:p.state, dispatch:recorder(calls), now:later()})))
    assert.deepEqual(calls, [job.id])
    const [done] = await listJobs(p.state)
    assert.deepEqual([done.status, done.result], ['dispatched', {ok:true}])
    await runDue({state:p.state, dispatch:recorder(calls), now:later()})
    assert.equal(calls.length, 1)
  } finally { await p.close() }
})

test('a busy target waits with backoff and expires after a day, other failures are final', async () => {
  const p = await project()
  try {
    await newJob(p)
    let attempts = 0
    const busy = async () => { attempts++; throw Object.assign(Error('A task is already running for this session'), {code:'busy'}) }
    const start = Date.now() + 2 * hour
    await runDue({state:p.state, dispatch:busy, now:() => start})
    await runDue({state:p.state, dispatch:busy, now:() => start + 1000})
    assert.equal(attempts, 1, 'backoff holds the retry')
    assert.equal((await listJobs(p.state))[0].status, 'pending')
    await runDue({state:p.state, dispatch:busy, now:() => start + hour})
    assert.equal(attempts, 2)
    await runDue({state:p.state, dispatch:busy, now:() => start + 25 * hour})
    assert.equal((await listJobs(p.state))[0].status, 'expired')

    const job = await newJob(p)
    let failures = 0
    for (let i = 0; i < 2; i++) await runDue({state:p.state, dispatch:async () => { failures++; throw Error('boom') }, now:later()})
    const failed = (await listJobs(p.state)).find(item => item.id === job.id)
    assert.deepEqual([failures, failed.status, failed.error], [1, 'failed', 'boom'])
  } finally { await p.close() }
})

test('a claim left by a dead process is retried only when the dispatch had not started', async () => {
  const p = await project()
  try {
    const safe = await newJob(p), unsafe = await newJob(p)
    const claimed = join(p.state, 'scheduler', 'claimed')
    await mkdir(claimed, {recursive:true, mode:0o700})
    for (const [job, extra] of [[safe, {}], [unsafe, {dispatchStartedAt:new Date().toISOString()}]]) {
      const pending = join(p.state, 'scheduler', 'pending', job.id + '.json')
      // pid 999999 with a start hash that matches no live process: a claimer that died.
      await writeFile(join(claimed, `${job.id}.999999.deadbeef.json`), JSON.stringify({...JSON.parse(await readFile(pending, 'utf8')), ...extra}), {mode:0o600})
      await rm(pending)
    }
    const calls = []
    await runDue({state:p.state, dispatch:recorder(calls), now:later()})
    assert.deepEqual(calls, [safe.id])
    const status = Object.fromEntries((await listJobs(p.state)).map(item => [item.id, item.status]))
    assert.deepEqual([status[safe.id], status[unsafe.id]], ['dispatched', 'unknown'])
    assert.deepEqual(await readdir(claimed), [])
  } finally { await p.close() }
})

test('the current conversation is inferred from process ancestry, never from the environment', async () => {
  const p = await project()
  try {
    const mine = await processIdentity(process.pid)
    const table = new Map([[500, {ppid:400, command:'node crew.mjs schedule'}], [400, {ppid:process.pid, command:'claude -p'}], [process.pid, {ppid:1, command:'node crew.mjs run'}]])
    const options = {state:p.state, pid:500, table, env:{CODEX_THREAD_ID:uuid, CREW_SESSION:'someone-else'}}
    assert.equal(await resolveCaller(options), null, 'no launch record, so no verified identity')
    await writeLaunchRecord(p.state, {ticket:'work', sessionId:uuid, pid:process.pid, started:mine.started, adapter:'generic', agent:'developer', model:'sonnet'})
    assert.deepEqual(await resolveCaller(options), {kind:'claude-session', session:'work', sessionId:uuid, adapter:'generic', agent:'developer', model:'sonnet'})
    table.set(400, {ppid:450, command:'codex exec --json'}).set(450, {ppid:process.pid, command:'node'})
    assert.equal(await resolveCaller(options), null, 'a Codex worker nested in a Claude session is not that conversation')
  } finally { await p.close() }
})

test('a current job has a meaningful default prompt and refuses an unverified caller', async () => {
  const p = await project()
  try {
    const caller = {kind:'claude-session', session:'work', sessionId:uuid, adapter:'generic', agent:'developer', model:'sonnet'}
    const job = await scheduleCurrent({state:p.state, caller, at:inOneHour()})
    assert.match(job.prompt, /Scheduled resume.*continue/s)
    assert.deepEqual(job.target, caller)
    assert.equal((await scheduleCurrent({state:p.state, caller, at:inOneHour(), prompt:'check CI'})).prompt, 'check CI')
    await assert.rejects(scheduleCurrent({state:p.state, caller:null, at:inOneHour()}), /crew_schedule_new/)
  } finally { await p.close() }
})

test('the MCP offers both tools to the operator and to launched sessions', async () => {
  const p = await project()
  try {
    for (const mode of ['operator', 'readonly']) {
      const handle = createHandler({workspace:p.workspace, state:p.state, mode, ticket:'work'})
      const rpc = (method, params) => handle({jsonrpc:'2.0', id:1, method, params}).then(response => response.result)
      const names = (await rpc('tools/list')).tools.map(tool => tool.name)
      assert.ok(names.includes('crew_schedule_current') && names.includes('crew_schedule_new'), mode)
      const made = await rpc('tools/call', {name:'crew_schedule_new', arguments:{at:inOneHour(), agent:'developer', model:'sonnet', prompt:'later'}})
      assert.equal(made.isError, undefined, made.content[0].text)
      const refused = await rpc('tools/call', {name:'crew_schedule_current', arguments:{at:inOneHour()}})
      assert.equal(refused.isError, true)
    }
    assert.equal((await listJobs(p.state)).length, 2)
  } finally { await p.close() }
})

async function fakeClaude(p) {
  const log = join(p.root, 'claude.log'), gate = join(p.root, 'gate'), fake = join(p.root, 'claude-bin')
  await writeFile(fake, `#!${process.execPath}
const fs = require('fs'), {spawnSync} = require('child_process')
let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', async () => {
  const argv = process.argv.slice(2)
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({argv, stdin:input, session:process.env.CREW_SESSION}) + '\\n')
  if (input === 'first') {
    while (!fs.existsSync(${JSON.stringify(gate + '.schedule')}) && !fs.existsSync(${JSON.stringify(gate + '.end')})) await new Promise(done => setTimeout(done, 25))
    const run = spawnSync(process.execPath, [${JSON.stringify(cli)}, 'schedule', 'current', '--at', new Date(Date.now() + 3600000).toISOString(), '--prompt', 'second'], {encoding:'utf8'})
    fs.writeFileSync(${JSON.stringify(gate + '.scheduled')}, JSON.stringify({status:run.status, out:run.stdout, err:run.stderr}))
    while (!fs.existsSync(${JSON.stringify(gate + '.end')})) await new Promise(done => setTimeout(done, 25))
  }
})
`, {mode:0o755})
  await chmod(fake, 0o755)
  return {log, gate, fake, calls:async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))}
}

test('a launched session schedules its own resume through the CLI; it waits while busy and then resumes; a new job starts a conversation', async () => {
  const p = await project()
  const claude = await fakeClaude(p)
  const env = cleanEnv({CREW_CLAUDE_BIN:claude.fake, CLAUDE_CONFIG_DIR:join(p.root, 'claude-config')})
  try {
    const started = await launchProjectSession({adapters:createAdapterRegistry(), workspace:p.workspace, state:p.state, project:'p', session:'work', prompt:'first', agent:'developer', model:'sonnet', env, chatIds:[]})
    await writeFile(claude.gate + '.schedule', '')
    const outcome = JSON.parse(await until(() => readFile(claude.gate + '.scheduled', 'utf8').catch(() => '')))
    assert.equal(outcome.status, 0, outcome.err)
    const [job] = await listJobs(p.state)
    assert.deepEqual([job.target.session, job.target.sessionId], ['work', started.sessionId])

    const dispatch = createDispatcher({workspace:p.workspace, state:p.state, env})
    await runDue({state:p.state, dispatch, now:later()})
    assert.equal((await listJobs(p.state))[0].status, 'pending', 'the conversation is still running')
    await writeFile(claude.gate + '.end', '')
    await waitForLaunchCleanup(p.state)
    await runDue({state:p.state, dispatch, now:later(3 * hour)})
    const resumed = await until(async () => (await claude.calls())[1])
    assert.equal(resumed.argv[resumed.argv.indexOf('--resume') + 1], started.sessionId)
    assert.deepEqual([resumed.stdin, resumed.session], ['second', 'work'])
    await waitForLaunchCleanup(p.state)

    await newJob(p, {session:'fresh', prompt:'brand new'})
    await runDue({state:p.state, dispatch, now:later()})
    const fresh = await until(async () => (await claude.calls())[2])
    assert.ok(fresh.argv.includes('--session-id'))
    assert.deepEqual([fresh.stdin, fresh.session], ['brand new', 'fresh'])
    assert.deepEqual((await listJobs(p.state)).map(item => item.status), ['dispatched', 'dispatched'])
  } finally {
    await writeFile(claude.gate + '.end', '')
    await waitForLaunchCleanup(p.state)
    await p.close()
  }
})

test('an operator job is held by a server without the operator and by a running chat', async () => {
  const p = await project()
  try {
    await scheduleCurrent({state:p.state, caller:{kind:'claude-operator', sessionId:uuid, ticket:''}, at:inOneHour()})
    await runDue({state:p.state, dispatch:createDispatcher({workspace:p.workspace, state:p.state, operator:false}), now:later()})
    assert.equal((await listJobs(p.state))[0].status, 'pending')
    const {recordProjectChat} = await import('./operator.mjs')
    await recordProjectChat(p.state, p.workspace, uuid)
    const lock = await acquireLock(p.state, 'project', process.pid, 'chat-project')
    try {
      await runDue({state:p.state, dispatch:createDispatcher({workspace:p.workspace, state:p.state, operator:true}), now:later(3 * hour)})
      const [job] = await listJobs(p.state)
      assert.deepEqual([job.status, job.attempts], ['pending', 2], job.error)
    } finally { await lock.release() }
  } finally { await p.close() }
})

test('a started scheduler picks up jobs stored before it started and stops cleanly', async () => {
  const p = await project()
  try {
    await newJob(p)
    const calls = []
    const scheduler = startScheduler({state:p.state, dispatch:recorder(calls), intervalMs:20, now:later()})
    await until(() => calls)
    await scheduler.stop()
    await newJob(p)
    await wait(80)
    assert.equal(calls.length, 1)
  } finally { await p.close() }
})

test('the Claude UI server runs due jobs and a log-only server leaves them pending', async () => {
  const p = await project()
  const claude = await fakeClaude(p)
  const saved = {...process.env}
  Object.assign(process.env, {CREW_UI_PORT:'0', CREW_CLAUDE_BIN:claude.fake, CLAUDE_CONFIG_DIR:join(p.root, 'claude-config')})
  const close = server => new Promise(done => server.close(done))
  try {
    const job = await newJob(p, {prompt:'from the server'})
    // Make it due now, as after a restart that happened past its time.
    const file = join(p.state, 'scheduler', 'pending', job.id + '.json')
    await writeFile(file, JSON.stringify({...JSON.parse(await readFile(file, 'utf8')), dueMs:Date.now() - 1000}), {mode:0o600})
    const {startUi} = await import('./server.mjs')
    const plain = await startUi(join(p.state, 'live.log'))
    await wait(300)
    await close(plain)
    assert.equal((await listJobs(p.state))[0].status, 'pending')
    const server = await startUi(join(p.state, 'live.log'), {mode:'--claude'})
    await until(async () => (await claude.calls()).some(call => call.stdin === 'from the server'))
    await until(async () => (await listJobs(p.state))[0].status === 'dispatched')
    await close(server)
  } finally {
    for (const name of ['CREW_UI_PORT', 'CREW_CLAUDE_BIN', 'CLAUDE_CONFIG_DIR']) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    await waitForLaunchCleanup(p.state)
    await p.close()
  }
})

test('the CLI creates, lists and cancels jobs and refuses supervised turns', async () => {
  const p = await project()
  const run = (args, extra) => {
    try { return {status:0, out:execFileSync(process.execPath, [cli, 'schedule', ...args], {cwd:p.workspace, env:cleanEnv(extra), encoding:'utf8', stdio:'pipe'})} }
    catch (error) { return {status:error.status, out:String(error.stderr)} }
  }
  try {
    const made = run(['new', '--at', inOneHour(), '--agent', 'developer', '--model', 'sonnet', '--prompt', 'hello'])
    assert.equal(made.status, 0, made.out)
    const {id} = JSON.parse(made.out)
    assert.equal(JSON.parse(run(['list']).out)[0].id, id)
    assert.equal(JSON.parse(run(['cancel', id]).out).status, 'cancelled')
    for (const args of [['new', '--agent', 'developer'], ['current', '--at', inOneHour()], ['new', '--bogus', 'x'], []]) assert.notEqual(run(args).status, 0, args.join(' '))
    assert.match(run(['new', '--at', inOneHour(), '--agent', 'developer', '--model', 'sonnet', '--prompt', 'x'], {CREW_DELEGATING:'1'}).out, /supervised/)
    assert.equal(existsSync(join(p.state, 'scheduler')), true)
  } finally { await p.close() }
})

test('an operator turn can schedule itself from its shell and is resumed on the same session', async () => {
  const p = await project()
  const claude = await fakeClaude(p)
  const env = cleanEnv({CREW_CLAUDE_BIN:claude.fake, CLAUDE_CONFIG_DIR:join(p.root, 'claude-config')})
  try {
    const {runOperatorChat} = await import('./operator.mjs')
    const turn = runOperatorChat({workspace:p.workspace, state:p.state, text:'first', env})
    await until(() => readdir(join(p.state, 'scheduler', 'callers')).catch(() => []))
    await writeFile(claude.gate + '.schedule', '')
    const outcome = JSON.parse(await until(() => readFile(claude.gate + '.scheduled', 'utf8').catch(() => '')))
    assert.equal(outcome.status, 0, outcome.err)
    await writeFile(claude.gate + '.end', '')
    const {sessionId} = await turn
    assert.deepEqual(await readdir(join(p.state, 'scheduler', 'callers')), [])
    await runDue({state:p.state, dispatch:createDispatcher({workspace:p.workspace, state:p.state, env}), now:later()})
    const [job] = await listJobs(p.state)
    assert.deepEqual([job.status, job.target.kind, job.result.sessionId], ['dispatched', 'claude-operator', sessionId], job.error)
    const calls = await claude.calls()
    assert.deepEqual([calls[1].stdin, calls[1].argv[calls[1].argv.indexOf('--resume') + 1]], ['second', sessionId])
  } finally {
    await writeFile(claude.gate + '.end', '')
    await p.close()
  }
})

test('the global Claude server runs due jobs of a saved project without the page being opened', async () => {
  const p = await project()
  const claude = await fakeClaude(p)
  const saved = {...process.env}
  Object.assign(process.env, {CREW_UI_PORT:'0', CREW_CLAUDE_BIN:claude.fake, CLAUDE_CONFIG_DIR:join(p.root, 'claude-config')})
  try {
    const job = await newJob(p, {prompt:'from the global server'})
    const file = join(p.state, 'scheduler', 'pending', job.id + '.json')
    await writeFile(file, JSON.stringify({...JSON.parse(await readFile(file, 'utf8')), dueMs:Date.now() - 1000}), {mode:0o600})
    const {startGlobalUi} = await import('./server.mjs')
    const server = await startGlobalUi(p.workspace, {mode:'--claude'})
    await until(async () => (await listJobs(p.state))[0].status === 'dispatched')
    await new Promise(done => server.close(done))
  } finally {
    for (const name of ['CREW_UI_PORT', 'CREW_CLAUDE_BIN', 'CLAUDE_CONFIG_DIR']) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
    await waitForLaunchCleanup(p.state)
    await p.close()
  }
})
