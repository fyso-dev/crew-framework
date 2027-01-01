// Scheduled tasks: durable one-shot jobs, verified callers, atomic dispatch and the real launch path with a fake Claude.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { waitForLaunchCleanup } from '../tests/fixtures/launch-drain.mjs'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import { launchProjectSession } from './launch.mjs'
import { createAdapterRegistry } from './launch-adapters.mjs'
import { createHandler } from './mcp-crew.mjs'
import { acquireLock, readFlowLaunchRecord, readLaunchRecord, writeLaunchRecord } from './operator.mjs'
import { processIdentity } from './processes.mjs'
import {
  cancelJob, createDispatcher, listJobs, maxPendingJobs, parseDueTime, publishCompletion, resolveCaller, runDue, scheduleCurrent, scheduleNew, schedulePreview, startScheduler,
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

test('retention runs at start and hourly, not per tick, and its failure never stops dispatch', async t => {
  const p = await project()
  t.after(p.close)
  t.mock.timers.enable({apis:['setInterval']})
  const errors = t.mock.method(console, 'error', () => {})
  const job = await newJob(p), calls = [], passes = []
  // Short intervals: advancing a real hour would replay thousands of dispatch passes.
  const scheduler = startScheduler({state:p.state, workspace:p.workspace, dispatch:recorder(calls), now:later(),
    intervalMs:10, retentionMs:100, retention:async state => { passes.push(state); throw Error('full disk') }})
  await scheduler.tick()
  t.mock.timers.tick(50)
  await scheduler.tick()
  assert.equal(passes.length, 1)
  t.mock.timers.tick(50)
  await scheduler.stop()
  assert.equal(passes.length, 2)
  assert.deepEqual(calls, [job.id])
  assert.ok(errors.mock.calls.some(call => call.arguments[0] === 'Crew retention: full disk'))
})

test('insights are refreshed only with a median budget, one at a time, and their failure never stops dispatch', async t => {
  const p = await project()
  t.after(p.close)
  t.mock.timers.enable({apis:['setInterval']})
  const errors = t.mock.method(console, 'error', () => {})
  const calls = [], passes = []
  const start = insights => startScheduler({state:p.state, workspace:p.workspace, dispatch:recorder(calls), now:later(),
    intervalMs:10, retentionMs:100, retention:async () => {}, insights})

  const without = start(async () => { passes.push('unset') })
  await without.tick()
  await without.stop()
  assert.deepEqual(passes, [])

  await writeFile(join(p.state, 'workflow.json'), JSON.stringify({limits:{ticketMedianRatio:2}}))
  const job = await newJob(p)
  const failing = start(async state => { passes.push(state); throw Error('no report') })
  await failing.tick()
  await failing.stop()
  assert.deepEqual(passes, [p.state])
  assert.deepEqual(calls, [job.id])
  assert.ok(errors.mock.calls.some(call => call.arguments[0] === 'Crew insights: no report'))

  // A refresh still running is not joined by the next hourly one, and stop() aborts it.
  passes.length = 0
  const slow = start((state, {signal}) => {
    passes.push(state)
    return new Promise(done => signal.addEventListener('abort', done, {once:true}))
  })
  await until(() => passes)
  t.mock.timers.tick(100)
  await slow.stop()
  assert.deepEqual(passes, [p.state])
})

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

test('an error looking at the flows is logged with its message, and due jobs still run', async t => {
  const p = await project()
  try {
    const job = await newJob(p)
    // A run file that cannot be read makes the pass over the flows fail.
    await mkdir(join(p.state, 'flows'), {recursive:true})
    await writeFile(join(p.state, 'flows', 'other-1.json'), 'not json')
    const logged = t.mock.method(console, 'error', () => {})
    const calls = []
    await runDue({state:p.state, dispatch:recorder(calls), now:later()})
    assert.deepEqual(calls, [job.id])
    assert.ok(logged.mock.calls.some(call => /^Crew: unable to inspect flows: Error: Invalid flow file: .*not valid JSON/.test(call.arguments[0])))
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

const truncated = '{"v":1,"id":"'

test('damaged job files are kept under pending, hold no queue slot and do not stop healthy jobs', async t => {
  t.mock.method(console, 'error', () => {})
  const p = await project()
  try {
    const waiting = await newJob(p), claimedJob = await newJob(p), healthy = await newJob(p), cancelled = await newJob(p)
    const pending = join(p.state, 'scheduler', 'pending')
    const claimed = join(p.state, 'scheduler', 'claimed')
    await mkdir(claimed, {recursive:true, mode:0o700})
    await writeFile(join(pending, waiting.id + '.json'), truncated)
    await rm(join(pending, claimedJob.id + '.json'))
    await writeFile(join(claimed, `${claimedJob.id}.999999.deadbeef.json`), truncated)
    await writeFile(join(pending, cancelled.id + '.json'), truncated)
    await assert.rejects(cancelJob(p.state, cancelled.id), /damaged.*scheduler\/pending\/.*\.json\.bad-/)
    const calls = []
    await runDue({state:p.state, dispatch:recorder(calls), now:later()})
    assert.deepEqual(calls, [healthy.id])
    assert.deepEqual(await readdir(claimed), [])
    const files = await readdir(pending)
    assert.equal(files.length, 3)
    for (const job of [waiting, claimedJob, cancelled]) {
      const file = files.find(name => name.startsWith(job.id + '.json.bad-'))
      assert.equal(await readFile(join(pending, file), 'utf8'), truncated)
    }
    for (let i = 0; i < maxPendingJobs; i++) await newJob(p)
  } finally { await p.close() }
})

test('a damaged outcome receipt is kept and its job ends as unknown instead of running again', async t => {
  t.mock.method(console, 'error', () => {})
  const p = await project()
  try {
    const job = await newJob(p)
    const scheduler = join(p.state, 'scheduler')
    await mkdir(join(scheduler, 'claimed'), {recursive:true, mode:0o700})
    await mkdir(join(scheduler, 'done'), {recursive:true, mode:0o700})
    await rename(join(scheduler, 'pending', job.id + '.json'), join(scheduler, 'claimed', `${job.id}.999999.deadbeef.json`))
    await writeFile(join(scheduler, 'done', job.id + '.json'), truncated)
    const calls = []
    await runDue({state:p.state, dispatch:recorder(calls), now:later()})
    assert.deepEqual(calls, [])
    assert.deepEqual((await listJobs(p.state)).map(item => [item.id, item.status]), [[job.id, 'unknown']])
    assert.deepEqual(await readdir(join(scheduler, 'claimed')), [])
    const bad = (await readdir(join(scheduler, 'done'))).find(name => name.startsWith(job.id + '.json.bad-'))
    assert.equal(await readFile(join(scheduler, 'done', bad), 'utf8'), truncated)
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

test('a dispatch that is still running does not hold up jobs that become due, and stop waits for it', async () => {
  const p = await project()
  let release, scheduler
  const held = new Promise(done => { release = done })
  try {
    const first = await newJob(p)
    const calls = []
    scheduler = startScheduler({state:p.state, intervalMs:20, now:later(), dispatch:async job => {
      calls.push(job.id)
      if (job.id === first.id) await held
      return {ok:true}
    }})
    await until(() => calls)
    const second = await newJob(p)
    await until(() => calls.includes(second.id))
    let stopped = false
    const stopping = scheduler.stop().then(() => { stopped = true })
    await wait(80)
    assert.equal(stopped, false, 'the first dispatch is still running')
    release()
    await stopping
    assert.deepEqual(calls, [first.id, second.id])
  } finally {
    release()
    await scheduler?.stop()
    await p.close()
  }
})

test('a scan that fails does not block the next one', async t => {
  const p = await project()
  let scheduler
  try {
    const job = await newJob(p)
    const pending = join(p.state, 'scheduler', 'pending')
    await rename(pending, pending + '.away')
    await writeFile(pending, 'not a directory')
    const errors = t.mock.method(console, 'error', () => {})
    const calls = []
    scheduler = startScheduler({state:p.state, dispatch:recorder(calls), intervalMs:20, now:later()})
    await until(() => errors.mock.calls.some(call => String(call.arguments[0]).startsWith('Crew scheduler:')))
    await rm(pending)
    await rename(pending + '.away', pending)
    await until(() => calls)
    assert.deepEqual(calls, [job.id])
  } finally {
    await scheduler?.stop()
    await p.close()
  }
})

test('one pass with two live claims and nothing due spawns ps once', async () => {
  const p = await project()
  const sleepers = [1, 2].map(() => spawn(process.execPath, ['-e', 'setInterval(() => {},1000)'], {stdio:'ignore'}))
  try {
    const claimed = join(p.state, 'scheduler', 'claimed')
    await mkdir(claimed, {recursive:true, mode:0o700})
    for (const child of sleepers) {
      const hash = createHash('sha256').update((await processIdentity(child.pid)).started).digest('hex').slice(0, 8)
      await writeFile(join(claimed, `${randomUUID()}.${child.pid}.${hash}.json`), '{}', {mode:0o600})
    }
    const bin = join(p.root, 'bin'), log = join(p.root, 'ps.log')
    await mkdir(bin)
    const real = execFileSync('sh', ['-c', 'command -v ps'], {encoding:'utf8'}).trim()
    await writeFile(join(bin, 'ps'), `#!/bin/sh\necho "$@" >> '${log}'\nexec '${real}' "$@"\n`, {mode:0o755})
    const module = new URL('./scheduler.mjs', import.meta.url).href
    // The first pass is the one startScheduler runs on start.
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `const {startScheduler} = await import(${JSON.stringify(module)})
await startScheduler({state:${JSON.stringify(p.state)}, dispatch:() => {}, intervalMs:3600000}).stop()
process.stdout.write('stopped', () => process.exit(0))`],
    {env:cleanEnv({PATH:`${bin}:${process.env.PATH}`}), timeout:30000, killSignal:'SIGKILL'})
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1)
    assert.equal((await readdir(claimed)).length, 2, 'both claimers are alive, so both claims stay')
  } finally {
    for (const child of sleepers) child.kill('SIGKILL')
    await p.close()
  }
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

const clock = date => () => Date.parse(date)
const daily = {now:Date.parse('2030-12-21T00:00Z'), at:'2030-12-22T09:00:00-03:00',
  recurrence:{frequency:'daily',until:'2030-12-24'}, session:'board-review'}

test('a finite fixed-offset series survives failed occurrences and concurrent scheduler passes', async t => {
  const p = await project()
  t.after(p.close)
  const series = await newJob(p, daily)
  const calls = []
  const dispatch = async job => {
    calls.push(job)
    if (calls.length === 1) throw Error('fixture failure')
    return {ok:true}
  }
  await runDue({state:p.state, dispatch, now:clock('2030-12-22T11:59:59Z')})
  assert.deepEqual(calls, [])
  const preview = await schedulePreview(p.state)
  assert.deepEqual(preview, [{id:series.id, dueAt:'2030-12-22T12:00:00.000Z', status:'pending',
    kind:'new-session',session:'board-review',agent:'developer',recurrence:daily.recurrence}])
  for (const day of [22, 23, 24, 25]) {
    await Promise.all(Array.from({length:4}, () => runDue({state:p.state, dispatch, now:clock(`2030-12-${day}T12:00:00Z`)})))
  }
  assert.deepEqual(calls.map(job => job.at.split('T')[0]), ['2030-12-22','2030-12-23','2030-12-24'])
  assert.deepEqual(calls.map(job => job.at.split('T')[1]), ['09:00:00-03:00','09:00:00.000-03:00','09:00:00.000-03:00'])
  assert.ok(calls.every(job => job.seriesId === series.id))
  assert.equal(new Set(calls.map(job => job.id)).size, 3)
  const jobs = await listJobs(p.state)
  assert.deepEqual(jobs.filter(job => job.seriesId === series.id).map(job => job.status), ['failed','dispatched','dispatched'])
  assert.equal(jobs.find(job => job.id === series.id).status, 'completed')
  assert.deepEqual(await schedulePreview(p.state), [])
})

test('coalesces overdue series slots and misses the series after the inclusive local end', async t => {
  const p = await project()
  t.after(p.close)
  const series = await newJob(p, daily)
  const expired = await newJob(p, {...daily, recurrence:{frequency:'weekly',until:'2030-12-22'}})
  const calls = []
  const dispatch = async job => calls.push(job)
  await runDue({state:p.state, dispatch, now:clock('2030-12-24T20:00:00Z')})
  assert.deepEqual(calls.map(job => [job.seriesId, job.dueMs]), [[series.id,Date.parse('2030-12-24T12:00:00Z')]])
  assert.equal((await listJobs(p.state)).find(job => job.id === expired.id).status, 'completed')
})

test('uncertain dispatch recovery never retries the occurrence, and cancellation stops a held series', async t => {
  const p = await project()
  t.after(p.close)
  const series = await newJob(p, daily)
  const pending = join(p.state,'scheduler','pending',series.id + '.json')
  const claimed = join(p.state,'scheduler','claimed')
  await mkdir(claimed,{recursive:true})
  await writeFile(pending, JSON.stringify({...series,dispatchStartedAt:'2030-12-22T12:00:00.000Z'}))
  await rename(pending,join(claimed,series.id + '.999999.deadbeef.json'))
  const calls = []
  const dispatch = recorder(calls)
  await runDue({state:p.state, dispatch, now:clock('2030-12-22T12:01:00Z')})
  assert.deepEqual(calls,[])
  assert.equal((await listJobs(p.state)).find(job => job.seriesId === series.id).status, 'unknown')

  const gated = await newJob(p, {...daily, onlyIfBoardChanged:true})
  const {promise:entered,resolve:enter} = Promise.withResolvers()
  const {promise:released,resolve:release} = Promise.withResolvers()
  const due = runDue({state:p.state, dispatch, now:clock('2030-12-23T12:00:00Z'), boardGate:async () => {
    enter()
    await released
    return {changed:true,revision:'first'}
  }})
  await entered
  try {
    assert.equal((await cancelJob(p.state,gated.id)).status,'cancelled')
  } finally { release() }
  await due
  await runDue({state:p.state, dispatch, now:clock('2030-12-24T12:00:00Z')})
  assert.equal(calls.length,2,'only the first series dispatches after cancellation')
  assert.equal((await listJobs(p.state)).find(job => job.id === gated.id).status,'cancelled')
})

test('a failed process identity probe cannot steal a live board-gated claim', async t => {
  const p = await project()
  t.after(p.close)
  const series = await newJob(p, {...daily,onlyIfBoardChanged:true})
  const {promise:entered,resolve:enter} = Promise.withResolvers()
  const {promise:released,resolve:release} = Promise.withResolvers()
  const now = clock('2030-12-22T12:00:00Z')
  const calls = []
  const dispatch = recorder(calls)
  const initial = runDue({state:p.state,now,dispatch,identity:async () => ({started:'test-owner'}),boardGate:async () => {
    enter()
    await released
    return {changed:true,revision:'test-revision'}
  }})
  await entered
  try {
    await runDue({state:p.state,now,dispatch,identity:async () => null,
      boardGate:async () => ({changed:true,revision:'test-revision'})})
    assert.deepEqual(calls,[])
  } finally {
    release()
    await initial
  }
  assert.equal(calls.length,1)
  assert.equal((await listJobs(p.state)).find(job => job.seriesId === series.id).status,'dispatched')
})

test('board revision and optional review role reach the launcher, persisting only a successful revision', async t => {
  const p = await project()
  t.after(p.close)
  const series = await newJob(p, {...daily, onlyIfBoardChanged:true, recurrence:{frequency:'daily',until:'2030-12-27'}})
  const previous = [], calls = []
  const reviewRoles = new Map([[22,'board-pm'],[23,null]])
  for (const [day, revision] of [[22,'a'],[23,'a'],[24,'a'],[25,null],[26,'b'],[27,'b']]) {
    const boardGate = async input => {
      assert.equal(input.workspace,p.workspace)
      assert.equal(input.seriesId,series.id)
      previous.push(input.previousRevision)
      if (revision === null) throw Error('board offline')
      return {changed:input.previousRevision !== revision,revision,
        ...(reviewRoles.has(day) ? {reviewAgent:reviewRoles.get(day)} : {})}
    }
    const dispatch = async job => {
      calls.push(job)
      assert.equal(job.boardCheckedRevision,revision)
      assert.equal(job.boardRevision,previous.at(-1))
      if (day === 22) throw Error('launcher failed')
      return {ok:true}
    }
    await runDue({state:p.state, dispatch, boardGate, now:clock(`2030-12-${day}T12:00:00Z`)})
    assert.ok((await listJobs(p.state)).every(job =>
      !Object.hasOwn(job,'boardCheckedRevision') && !Object.hasOwn(job,'boardCheckedReviewAgent')))
  }
  assert.deepEqual(previous,[undefined,undefined,'a','a','a','b'])
  assert.deepEqual(calls.map(job => [job.boardCheckedRevision,job.boardRevision]),[['a',undefined],['a',undefined],['b','a']])
  assert.deepEqual(calls.map(job => Object.hasOwn(job,'boardCheckedReviewAgent')), [true,true,false])
  assert.deepEqual(calls.map(job => job.boardCheckedReviewAgent), ['board-pm',null,undefined])
  assert.deepEqual((await listJobs(p.state)).filter(job => job.seriesId === series.id).map(job => job.status),
    ['failed','dispatched','skipped','failed','dispatched','skipped'])
})

test('MCP and CLI accept finite recurrence and refuse invalid options', async t => {
  const p = await project()
  t.after(p.close)
  const at = inOneHour(), until = at.slice(0,10)
  const handle = createHandler({workspace:p.workspace,state:p.state,mode:'operator'})
  const rpc = (name,args) => handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})
  const args = {at,agent:'developer',model:'sonnet',prompt:'fixture',recurrence:{frequency:'weekly',until}}
  const {result} = await rpc('crew_schedule_new',args)
  assert.deepEqual(JSON.parse(result.content[0].text).recurrence,args.recurrence)
  assert.equal((await rpc('crew_schedule_current',args)).result.isError,true)
  for (const recurrence of [null,{frequency:'yearly',until},{frequency:'weekly',until:'2030-02-30'},{frequency:'daily',until:'2000-01-01'}]) {
    assert.equal((await rpc('crew_schedule_new',{...args,recurrence})).result.isError,true)
  }
  const flags = ['new','--at',at,'--agent','developer','--model','sonnet','--prompt','fixture','--repeat','weekly','--until',until,'--only-if-board-changed']
  const make = list => execFileSync(process.execPath,[cli,'schedule',...list],{cwd:p.workspace,env:cleanEnv(),encoding:'utf8',stdio:'pipe'})
  const job = JSON.parse(make(flags))
  assert.equal(job.onlyIfBoardChanged,true)
  assert.deepEqual(job.recurrence,args.recurrence)
  assert.throws(() => make(flags.slice(0,-3)), /inclusive YYYY-MM-DD/)
  assert.equal(JSON.parse(make(['cancel',job.id])).status,'cancelled')
})

test('an orphaned flow job cannot launch after archival and replacement', async t => {
  const p = await project()
  t.after(p.close)
  await mockDagu(t,p.state)
  const {saveFlow,startFlow} = await import('./flows.mjs')
  const {verifyReservedJob} = await import('./flow-policy.mjs')
  const options = {workspace:p.workspace,state:p.state,flow:'test-flow',task:'ETP-6769',prompt:'fixture'}
  await saveFlow({...options,mode:'create',steps:[{status:'dev',agent:'developer'}],after:[]})
  await startFlow(options)
  const [old] = await listJobs(p.state)
  await mkdir(join(p.state,'flows-archive'),{recursive:true})
  await rename(join(p.state,'flows','ETP-6769.json'),join(p.state,'flows-archive','ETP-6769.json'))
  await assert.rejects(verifyReservedJob(p.state,old),{code:'ENOENT'})
  await startFlow(options)
  const replacement = (await listJobs(p.state)).find(job => job.id !== old.id)
  assert.notEqual(replacement.nativeId,old.nativeId)
  await assert.rejects(verifyReservedJob(p.state,old),/Flow reservation changed/)
  await verifyReservedJob(p.state,replacement)
  const calls = []
  await runDue({state:p.state,now:later(),dispatch:recorder(calls)})
  assert.deepEqual(calls,[replacement.id])
  assert.deepEqual(Object.fromEntries((await listJobs(p.state)).map(job => [job.id,job.status])),{[old.id]:'failed',[replacement.id]:'dispatched'})
})

test('a CI reservation resumes the same Claude session with a fresh launch and receipt boundaries', async t => {
  const p = await project()
  const dagu = await mockDagu(t,p.state)
  const {advanceCiWaits,advanceFlows,flowViews,saveFlow,startFlow} = await import('./flows.mjs')
  const {verifyReservedJob} = await import('./flow-policy.mjs')
  const task = 'ci-resume-42'
  const request = {repo:'team/tool',pr:42,sha:'a'.repeat(40),check:'Tests',minutes:30}
  const options = {...p,task,flow:'test-flow',prompt:'fixture'}
  const bin = join(p.root,'bin')
  const fake = join(bin,'claude'), gate = join(p.root,'gate'), calls = join(p.root,'calls.jsonl')
  const oldPath = process.env.PATH
  t.after(async () => {
    process.env.PATH = oldPath
    await writeFile(gate,'')
    await waitForLaunchCleanup(p.state)
    await p.close()
  })
  await mkdir(bin)
  await writeFile(join(bin,'gh'), `#!${process.execPath}
if (process.argv[2] === 'api') { console.log('{"total_count":0,"check_runs":[]}'); process.exit(0) }
const args = process.argv.slice(2);
if (args.slice(0,5).join(' ') !== 'pr view 42 --repo team/tool') process.exit(1);
console.log(JSON.stringify(${JSON.stringify({state:'OPEN',headRefOid:request.sha,statusCheckRollup:[{name:'Tests',status:'COMPLETED',conclusion:'SUCCESS'}]})}));
`, {mode:0o755})
  await writeFile(fake, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
process.stdin.resume().on('end', async () => {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
  if (!args.includes('--resume')) {
    console.log('évidence\\nCREW_WAIT_CI: ' + JSON.stringify(${JSON.stringify(request)}) + '\\nCREW_RESULT: WAIT_CI');
    return;
  }
  while (!fs.existsSync(${JSON.stringify(gate)})) await new Promise(done => setTimeout(done, 20));
  console.log('CREW_RESULT: OK');
});
`, {mode:0o755})
  process.env.PATH = bin + ':' + oldPath
  const env = cleanEnv({CREW_CLAUDE_BIN:fake,CLAUDE_CONFIG_DIR:join(p.root,'claude-config')})
  let overrideCalls = 0
  const dispatch = createDispatcher({...p,env,kinds:{'claude-session':() => { overrideCalls++ }}})
  const tick = () => runDue({state:p.state,dispatch,now:() => Date.now()+1000})
  const view = async () => (await flowViews(p.state))[0]
  const launches = async () => (await readFile(calls,'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  await saveFlow({...options,mode:'create',steps:[{status:'dev',agent:'developer'}],after:[]})
  await startFlow(options)
  const [original] = await listJobs(p.state)
  await tick()
  await until(launches)
  await waitForLaunchCleanup(p.state)
  const originalLaunch = await readLaunchRecord(p.state,task,original.nativeId)
  const liveLog = join(p.state,'live.log')
  const outputLog = join(p.state,'operator-chat',task+'-'+original.nativeId+'.log')
  const outputOffset = (await stat(outputLog)).size
  const liveLogOffset = (await stat(liveLog)).size

  await advanceFlows(p.state)
  assert.equal((await view()).status,'waiting-ci')
  assert.equal(dagu.mutations.length,0)
  await advanceCiWaits(p.state,{now:Date.now})
  const resume = (await listJobs(p.state)).find(job => job.id !== original.id)
  assert.ok(resume)
  assert.equal(resume.nativeId,original.nativeId)
  assert.deepEqual(resume.ciResume,{sessionId:original.nativeId,previousJobId:original.id})
  assert.equal(resume.target.kind,'claude-session')
  assert.equal(resume.target.sessionId,original.nativeId)
  await assert.rejects(newJob(p,{session:task,ciResume:resume.ciResume}),/Only a reserved stage/)
  await assert.rejects(launchProjectSession({...p,adapters:createAdapterRegistry(),session:task,sessionId:resume.nativeId,
    agent:'developer',model:'sonnet',env,chatIds:[],resume:true,prompt:'independent resume'}),/requiere una ejecución de flujo/)
  await assert.rejects(dispatch(resume),/matching scheduler claim/)
  await assert.rejects(verifyReservedJob(p.state,{...resume,completion:true},{checkpoint:false}),/Invalid reserved CI continuation/)
  await assert.rejects(verifyReservedJob(p.state,{...resume,onlyIfBoardChanged:true},{checkpoint:false}),/Invalid reserved CI continuation/)
  await assert.rejects(verifyReservedJob(p.state,{...resume,ciResume:{...resume.ciResume,previousJobId:uuid}},{checkpoint:false}),/Invalid reserved CI continuation/)
  await assert.rejects(verifyReservedJob(p.state,{...resume,target:{...resume.target,agent:'reviewer'}},{checkpoint:false}),/Flow reservation changed/)
  await tick()
  const resumedArgs = await until(async () => (await launches())[1])
  const [originalArgs] = await launches()
  assert.equal(originalArgs[originalArgs.indexOf('--session-id')+1],original.nativeId)
  assert.equal(resumedArgs[resumedArgs.indexOf('--resume')+1],original.nativeId)
  assert.equal(resumedArgs.includes('--session-id'),false)
  const tools = args => args.slice(args.indexOf('--allowedTools')+1,args.indexOf('--append-system-prompt'))
  assert.deepEqual(tools(resumedArgs),tools(originalArgs))
  assert.equal(overrideCalls,0)
  assert.deepEqual(await readFlowLaunchRecord(p.state,task,original.id),originalLaunch)
  const current = await readLaunchRecord(p.state,task,resume.nativeId)
  assert.equal(current.flowJobId,resume.id)
  assert.deepEqual([current.outputOffset,current.liveLogOffset],[outputOffset,liveLogOffset])
  await tick()
  assert.equal((await view()).status,'running')
  assert.equal(dagu.mutations.length,0)
  await writeFile(gate,'')
  await waitForLaunchCleanup(p.state)
  await tick()
  assert.equal((await view()).status,'completed')
  assert.equal(dagu.mutations.length,1)
})

const schedulerModule = new URL('./scheduler.mjs', import.meta.url).href
const childScript = `
  import {scheduleNew} from ${JSON.stringify(schedulerModule)}
  const [workspace,state] = process.argv.slice(1)
  const now = Date.parse('2030-01-01T00:00Z')
  const make = options => scheduleNew({
    workspace,state,now,at:'2030-01-02T12:00Z',model:'sonnet',agent:'developer',prompt:'admission fixture',...options,
  })
`

test('concurrent processes share the cap for one-shots, series, and recovered completion jobs', async t => {
  const p = await project()
  t.after(p.close)
  const workload = childScript + `
    const results = await Promise.allSettled(Array.from({length:15},(_,i) =>
      make(i % 2 ? {recurrence:{frequency:'daily',until:'2030-01-05'}} : {})))
    console.log(JSON.stringify(results.map(result => result.status === 'fulfilled' ? 'created' : result.reason.code)))
  `
  const execute = promisify(execFile)
  const processes = await Promise.all(Array.from({length:4}, () => execute(process.execPath,
    ['--input-type=module','-e',workload,p.workspace,p.state],{env:cleanEnv()})))
  const outcomes = processes.flatMap(({stdout}) => JSON.parse(stdout))
  assert.equal(outcomes.filter(value => value === 'created').length,maxPendingJobs)
  assert.equal(outcomes.filter(value => value === 'queue-full').length,60-maxPendingJobs)
  const jobs = await listJobs(p.state)
  assert.equal(jobs.filter(job => job.status === 'pending').length,maxPendingJobs)
  const series = jobs.find(job => job.recurrence)
  assert.ok(series && jobs.some(job => !job.recurrence))

  const prepared = join(p.state,'scheduler','prepared')
  await mkdir(prepared)
  await writeFile(join(prepared,uuid + '.json'),JSON.stringify({...jobs[0],id:uuid,completion:true}))
  await assert.rejects(publishCompletion(p.state,uuid),{code:'queue-full'})
  assert.equal((await cancelJob(p.state,series.id)).status,'cancelled')
  await publishCompletion(p.state,uuid)
  assert.equal((await listJobs(p.state)).filter(job => job.status === 'pending').length,maxPendingJobs)
  await assert.rejects(newJob(p),{code:'queue-full'})
})

test('the queue recovers a process that exits after taking the admission lock', async t => {
  const p = await project()
  t.after(p.close)
  const workload = childScript + `
    await make({beforeQueue:async () => {
      process.stdout.write('held')
      await new Promise(resolve => setTimeout(resolve,60000))
    }})
  `
  const child = spawn(process.execPath,['--input-type=module','-e',workload,p.workspace,p.state],{stdio:['ignore','pipe','pipe'],env:cleanEnv()})
  const closed = once(child,'close')
  let diagnostics = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk })
  try {
    const visible = await Promise.race([once(child.stdout,'data').then(([chunk]) => String(chunk)),closed.then(() => diagnostics)])
    assert.equal(visible,'held')
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await closed
  }
  assert.deepEqual(await listJobs(p.state),[])
  assert.equal((await newJob(p)).target.kind,'new-session')
  assert.deepEqual(await readdir(join(p.state,'scheduler','admission')),['held'])
  assert.deepEqual(await readdir(join(p.state,'scheduler','admission','held')),[])
})
