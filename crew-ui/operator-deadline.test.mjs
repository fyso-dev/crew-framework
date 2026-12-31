import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'

import { operatorLimits, runOperatorChat } from './operator.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const fakeSource = fileURLToPath(new URL('../tests/fixtures/fake-claude-stream.mjs', import.meta.url))
const sid = '11111111-2222-4333-8444-555555555555'
const wait = ms => new Promise(done => setTimeout(done, ms))

// Short injected limits, with wide margins between them so process start-up time cannot flip a result.
const limits = {idleMs:900, toolMs:2500, maxMs:15000, graceMs:300}
const use = (id, name = 'Bash', extra = {}) => ({type:'assistant', ...extra, message:{content:[{type:'tool_use', id, name, input:{}}]}})
const done = (id, extra = {}) => ({type:'user', ...extra, message:{content:[{type:'tool_result', tool_use_id:id, content:'ok'}]}})
const delta = {type:'stream_event', event:{type:'content_block_delta', delta:{type:'text_delta', text:'a'}}}
const result = (text = 'listo', extra = {}) => ({type:'result', subtype:'success', is_error:false, result:text, session_id:sid, ...extra})
const task = (subtype, extra = {}) => ({type:'system', subtype, task_id:'bg1', ...extra})

// One executable for the whole file, run once up front: macOS delays the first launch of a new one by longer than these limits.
let bin, fake
before(async () => {
  bin = await mkdtemp(join(tmpdir(), 'deadline-bin-'))
  fake = join(bin, 'claude')
  await writeFile(fake, await readFile(fakeSource, 'utf8')); await chmod(fake, 0o755)
  spawnSync(fake, [], {input:'', env:{...process.env, FAKE_LOG:join(bin, 'log')}})
})
after(() => rm(bin, {recursive:true, force:true}))

async function run(script, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'deadline-'))
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.crew'), {recursive:true})
  const env = {...process.env, CREW_CLAUDE_BIN:fake, FAKE_LOG:join(root, 'claude.log'), FAKE_SCRIPT:join(root, 'script.json'), CLAUDE_CONFIG_DIR:join(root, 'claude-home')}
  await writeFile(env.FAKE_SCRIPT, JSON.stringify(script))
  const started = Date.now()
  try {
    const value = await runOperatorChat({workspace, state:join(workspace, '.crew'), text:'hola', env, limits, ...options}).then(ok => ({ok}), error => ({error}))
    const calls = (await readFile(env.FAKE_LOG, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
    return {...value, calls, elapsed:Date.now() - started}
  } finally { await rm(root, {recursive:true, force:true}) }
}
const every = (ms, count, out) => Array.from({length:count}, () => ({after:ms, out}))

test('a productive turn runs past the inactivity limit on tool activity, without a resend or changed permissions', async () => {
  const script = Array.from({length:6}, (_, n) => [{after:250, out:use('t' + n)}, {after:250, out:done('t' + n)}]).flat()
  const {ok, error, calls, elapsed} = await run([...script, {out:result()}])
  assert.equal(error, undefined)
  assert.equal(ok.reply, 'listo'); assert.equal(ok.sessionId, sid)
  assert.ok(elapsed > 2 * limits.idleMs)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].argv.includes('--dangerously-skip-permissions') && calls[0].argv.includes('--include-partial-messages'))
})

test('streamed text and subagent activity are progress', async () => {
  const sub = {parent_tool_use_id:'a'}
  assert.equal((await run([...every(250, 10, delta), {out:result()}])).ok?.reply, 'listo')
  const agent = [{out:use('a', 'Agent')}, ...Array.from({length:6}, (_, n) => [{after:300, out:use('s' + n, 'Bash', sub)}, {after:300, out:done('s' + n, sub)}]).flat(), {out:done('a')}, {out:result()}]
  const long = await run(agent)
  assert.equal(long.ok?.reply, 'listo'); assert.ok(long.elapsed > limits.toolMs)
})

test('a pending tool gets the tool budget, not the inactivity limit', async () => {
  const {ok} = await run([{out:use('t')}, {after:1500, out:done('t')}, {out:result()}])
  assert.equal(ok?.reply, 'listo')
})

test('a stalled turn times out even while it prints output that is not progress', async () => {
  const noise = [{type:'system', subtype:'status', status:'requesting'}, {type:'stream_event', event:{type:'ping'}}, {type:'rate_limit_event'}, {type:'tool_progress'}, 'texto suelto']
  const {error, elapsed, calls} = await run(Array.from({length:40}, (_, n) => ({after:200, out:noise[n % noise.length]})))
  assert.equal(error?.status, 504)
  assert.match(error.message, /^Claude timed out: no progress for 0\.9 s/)
  assert.ok(elapsed < 5000); assert.equal(calls.length, 1)
})

test('a hung tool times out on its budget, named, and heartbeats do not extend it', async () => {
  const {error, elapsed} = await run([{out:use('t')}, ...every(250, 40, {type:'tool_progress'})])
  assert.equal(error?.status, 504)
  assert.match(error.message, /no progress for 2\.5 s while waiting on Bash/)
  assert.ok(elapsed >= limits.toolMs && elapsed < 7000)
})

test('continuous activity still stops at the absolute cap', async () => {
  const {error} = await run(every(200, 40, delta), {limits:{...limits, maxMs:2000}})
  assert.equal(error?.status, 504)
  assert.match(error.message, /reached the 2 s turn limit/)
})

test('a CLI that stays alive after its result is stopped and the reply is delivered', async () => {
  const {ok, elapsed} = await run([{out:result()}, {after:10000}])
  assert.equal(ok?.reply, 'listo'); assert.ok(elapsed < 4000)
})

test('a background task keeps the CLI alive after a result, and the follow-up reply is used', async () => {
  const script = [{out:task('task_started')}, {out:result('lanzado')}, {after:1500, out:task('task_notification', {status:'completed'})},
    {out:{type:'system', subtype:'init'}}, {out:delta}, {out:result('terminado')}]
  assert.equal((await run(script)).ok?.reply, 'terminado')
})

test('a background task that never ends does not discard the reply already produced', async () => {
  const {ok, elapsed} = await run([{out:task('task_started')}, {out:result('lanzado')}, {after:20000}])
  assert.equal(ok?.reply, 'lanzado'); assert.ok(elapsed >= limits.toolMs && elapsed < 7000)
})

test('an error result followed by a hang is still a failure', async () => {
  const {error} = await run([{out:result('', {is_error:true, subtype:'error_during_execution'})}, {after:10000}])
  assert.equal(error?.status, 502)
})

test('a process left holding stdout does not keep a finished CLI open', async () => {
  const {ok, elapsed} = await run([{out:result()}, {orphan:8000}], {limits:{...limits, graceMs:500}})
  assert.equal(ok?.reply, 'listo'); assert.ok(elapsed < 4000)
})

test('limits are configurable from the environment within bounds', () => {
  assert.deepEqual(operatorLimits({}), {idleMs:180000, toolMs:660000, maxMs:1800000, graceMs:10000})
  assert.deepEqual(operatorLimits({CREW_OPERATOR_IDLE_MS:'60000', CREW_OPERATOR_TOOL_MS:'900000', CREW_OPERATOR_MAX_MS:'3600000'}), {idleMs:60000, toolMs:900000, maxMs:3600000, graceMs:10000})
  assert.deepEqual(operatorLimits({CREW_OPERATOR_IDLE_MS:'abc', CREW_OPERATOR_TOOL_MS:'-5', CREW_OPERATOR_MAX_MS:'999999999'}), {idleMs:180000, toolMs:660000, maxMs:3600000, graceMs:10000})
  assert.equal(operatorLimits({CREW_OPERATOR_IDLE_MS:'5'}).idleMs, 1000)
})

test('a long turn sends response headers early, so the browser does not give up and invite a resend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deadline-ui-'))
  const state = join(root, 'ws', '.crew')
  await mkdir(state, {recursive:true})
  const script = join(root, 'script.json')
  const saved = {...process.env}
  let server
  try {
    Object.assign(process.env, {CREW_CLAUDE_BIN:fake, FAKE_LOG:join(root, 'log'), FAKE_SCRIPT:script, CREW_UI_PORT:'0', CLAUDE_CONFIG_DIR:join(root, 'claude-home'), CREW_OPERATOR_IDLE_MS:'1000'})
    const { startUi } = await import('./server.mjs')
    await writeFile(join(state, 'live.log'), '')
    server = await startUi(join(state, 'live.log'), {etendo:true, mode:'--claude', operatorHeartbeatMs:100})
    let origin = ''
    for (let i = 0; i < 100 && !origin; i++) { origin = JSON.parse(await readFile(join(state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url ?? ''; if (!origin) await wait(50) }
    origin = new URL(origin).origin
    const post = () => fetch(origin + '/operator-chat', {method:'POST', headers:{'Content-Type':'text/plain', Origin:origin, 'X-Crew-Request':'operator'}, body:'hola'})
    await writeFile(script, JSON.stringify([{after:600, out:result()}]))
    assert.equal((await (await post()).json()).reply, 'listo')
    await writeFile(script, JSON.stringify([{after:5000}]))
    const slow = await post()
    assert.equal(slow.status, 200, 'headers left before the outcome was known')
    assert.match((await slow.json()).error, /^Claude timed out/)
    const page = dashboardSource
    // The page no longer holds a request open for a whole turn: it queues a job and follows it through operator-updates.
    assert.match(page, /fetch\('operator-job',\{method:'POST',cache:'no-store',signal:AbortSignal\.timeout\(15000\)/, 'the page only waits for the job to be accepted')
    assert.match(page, /!response\.ok \|\| !result\.job\?\.id/)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await rm(root, {recursive:true, force:true})
  }
})
