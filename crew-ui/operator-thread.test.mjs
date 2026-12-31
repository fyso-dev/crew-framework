import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { boundMessages, maxThreadMessages, readProjectChat, readThread, runOperatorChat } from './operator.mjs'

const wait = ms => new Promise(done => setTimeout(done, ms))
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))

// Simulated Claude: logs argv, answers "echo:<input>"; FAKE_FAIL (a file) makes it exit 1; FAKE_SLEEP delays; FAKE_SESSION (a file) names the reported session.
async function fixture(name = 'ws') {
  const root = await mkdtemp(join(tmpdir(), 'thread-'))
  const workspace = join(root, name)
  await mkdir(join(workspace, '.crew'), {recursive:true})
  const fake = join(root, 'claude')
  await writeFile(fake, `#!${process.execPath}
const fs = require('fs')
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({argv:process.argv.slice(2), cwd:process.cwd()}) + '\\n')
let input=''; process.stdin.on('data', c => input += c).on('end', () => {
  const sleep = Number(process.env.FAKE_SLEEP_MS || 0)
  setTimeout(() => {
    if (process.env.FAKE_FAIL && fs.existsSync(process.env.FAKE_FAIL)) { process.stderr.write('No conversation found'); process.exit(1) }
    const reported = process.env.FAKE_SESSION && fs.existsSync(process.env.FAKE_SESSION) ? fs.readFileSync(process.env.FAKE_SESSION, 'utf8').trim() : undefined
    process.stdout.write(JSON.stringify({result:'echo:' + input, session_id:reported}))
  }, sleep)
})
`)
  await chmod(fake, 0o755)
  const logs = join(root, 'claude.log')
  const env = {...process.env, CREW_CLAUDE_BIN:fake, FAKE_LOG:logs, FAKE_FAIL:join(root, 'fail'), FAKE_SESSION:join(root, 'session'), CLAUDE_CONFIG_DIR:join(root, 'claude-home')}
  return {root, workspace, state:join(workspace, '.crew'), env, logs}
}

test('the project thread persists server-side and every turn resumes the same Claude session', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    assert.deepEqual(await readThread(state, workspace, env), {session:'', messages:[], rev:0, pending:null}, 'an empty project reads without starting Claude')
    assert.deepEqual(await lines(logs), [])
    const first = await runOperatorChat({workspace, state, text:'uno', env})
    // Reload, new tab and a restarted UI are all the same read of the same record.
    for (let i = 0; i < 3; i++) {
      const thread = await readThread(state, workspace, env)
      assert.equal(thread.session, first.sessionId)
      assert.deepEqual(thread.messages.map(item => [item.role, item.text]), [['user', 'uno'], ['operator', 'echo:uno']])
    }
    const second = await runOperatorChat({workspace, state, text:'dos', env})
    // A page-supplied id never forks: an unrelated known id is not honored, the stored one is.
    const third = await runOperatorChat({workspace, state, text:'tres', sessionId:first.sessionId, env})
    assert.equal(second.sessionId, first.sessionId)
    assert.equal(third.sessionId, first.sessionId)
    const calls = await lines(logs)
    assert.ok(calls[0].argv.includes('--session-id') && calls.slice(1).every(call => call.argv.includes('--resume') && call.argv.includes(first.sessionId)))
    const thread = await readThread(state, workspace, env)
    assert.deepEqual(thread.messages.map(item => item.text), ['uno', 'echo:uno', 'dos', 'echo:dos', 'tres', 'echo:tres'])
    assert.deepEqual((await readProjectChat(state, workspace)).sessions, [first.sessionId])
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a reload during the first turn cannot import its still-running transcript as legacy history', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  const running = runOperatorChat({workspace, state, text:'uno', env:{...env, FAKE_SLEEP_MS:'900'}})
  try {
    for (let i = 0; i < 100 && !(await lines(logs)).length; i++) await wait(20)
    const {current:id} = await readProjectChat(state, workspace)
    assert.ok(id)
    const dir = join(env.CLAUDE_CONFIG_DIR, 'projects', (await realpath(workspace)).replace(/[^a-zA-Z0-9]/g, '-'))
    await mkdir(dir, {recursive:true})
    await writeFile(join(dir, id + '.jsonl'), [
      {type:'user', sessionId:id, message:{content:'uno'}},
      {type:'assistant', sessionId:id, message:{content:[{type:'text', text:'echo:uno'}]}},
    ].map(row => JSON.stringify(row)).join('\n'))
    const pending = await readThread(state, workspace, env)
    await running
    assert.deepEqual((await readThread(state, workspace, env)).messages.map(m => m.text), ['uno', 'echo:uno'])
    assert.equal(pending.pending?.text, 'uno')
    assert.deepEqual(pending.messages, [])
    assert.equal((await lines(logs)).length, 1)
  } finally {
    await running.catch(() => {})
    await rm(root, {recursive:true, force:true})
  }
})

test('a failing resume neither forks nor resets: same id, same transcript, pending cleared', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const first = await runOperatorChat({workspace, state, text:'uno', env})
    await writeFile(env.FAKE_FAIL, '')
    await assert.rejects(runOperatorChat({workspace, state, text:'falla', env}), {status:502})
    const after = await readThread(state, workspace, env)
    assert.equal(after.session, first.sessionId)
    assert.equal(after.pending, null)
    assert.deepEqual(after.messages.map(item => item.text), ['uno', 'echo:uno'], 'a failed turn leaves no half message')
    await rm(env.FAKE_FAIL)
    const retry = await runOperatorChat({workspace, state, text:'otra vez', env})
    assert.equal(retry.sessionId, first.sessionId)
    const calls = await lines(logs)
    assert.ok(calls.every(call => !call.argv.includes('--session-id') || call === calls[0]), 'no new session was ever created after the first')
    assert.equal(calls.length, 3)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a failed first turn reserves its id, so the retry uses the same session', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    await writeFile(env.FAKE_FAIL, '')
    await assert.rejects(runOperatorChat({workspace, state, text:'uno', env}), {status:502})
    const reserved = (await readProjectChat(state, workspace)).current
    assert.ok(reserved)
    await rm(env.FAKE_FAIL)
    const retry = await runOperatorChat({workspace, state, text:'uno', env})
    assert.equal(retry.sessionId, reserved)
    const calls = await lines(logs)
    assert.ok(calls.every(call => call.argv.includes('--session-id') && call.argv.includes(reserved)), 'never started, so still created with its reserved id')
    assert.deepEqual((await readThread(state, workspace, env)).messages.map(item => item.text), ['uno', 'echo:uno'])
    const next = await runOperatorChat({workspace, state, text:'dos', env})
    assert.ok((await lines(logs)).at(-1).argv.includes('--resume') && next.sessionId === reserved)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a session the CLI reports for a turn becomes the current one', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const first = await runOperatorChat({workspace, state, text:'uno', env})
    const reported = '99999999-8888-4777-8666-555555555555'
    await writeFile(env.FAKE_SESSION, reported)
    assert.equal((await runOperatorChat({workspace, state, text:'dos', env})).sessionId, reported)
    assert.deepEqual((await readProjectChat(state, workspace)).sessions, [first.sessionId, reported])
    assert.equal((await readThread(state, workspace, env)).session, reported)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('existing recorded project sessions recover their visible messages from the Claude transcript, once', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const real = await realpath(workspace)
    const id = '11111111-2222-4333-8444-555555555555'
    await mkdir(join(state, 'operator-chat'), {recursive:true})
    // The record format before transcripts were stored: no messages field.
    await writeFile(join(state, 'operator-chat', 'project-chat.json'), JSON.stringify({workspace:real, sessions:[id], current:id}))
    const dir = join(env.CLAUDE_CONFIG_DIR, 'projects', real.replace(/[^a-zA-Z0-9]/g, '-'))
    await mkdir(dir, {recursive:true})
    const row = (type, content, extra = {}) => JSON.stringify({type, sessionId:id, timestamp:'2026-12-15T10:00:00Z', message:{role:type, content}, ...extra})
    await writeFile(join(dir, id + '.jsonl'), [
      row('user', 'hola'),
      row('assistant', [{type:'text', text:'voy a mirar'}, {type:'tool_use', id:'t1', name:'x', input:{}}]),
      row('user', [{type:'tool_result', tool_use_id:'t1', content:'ok'}], {toolUseResult:{}}),
      row('assistant', [{type:'text', text:'listo: todo bien'}]),
      row('user', [{type:'text', text:'segunda'}]),
      row('assistant', [{type:'text', text:'respuesta dos'}]),
      row('user', 'sin respuesta aún'),
      row('user', 'meta', {isMeta:true}), row('assistant', [{type:'text', text:'lateral'}], {isSidechain:true}),
    ].join('\n') + '\n')
    const thread = await readThread(state, workspace, env)
    assert.equal(thread.session, id)
    assert.deepEqual(thread.messages.map(item => [item.role, item.text]), [['user', 'hola'], ['operator', 'listo: todo bien'], ['user', 'segunda'], ['operator', 'respuesta dos']])
    assert.equal((await readProjectChat(state, workspace)).messages.length, 4, 'stored after the first read')
    await rm(join(dir, id + '.jsonl'))
    assert.equal((await readThread(state, workspace, env)).messages.length, 4, 'no need for the transcript afterwards')
    const next = await runOperatorChat({workspace, state, text:'seguimos', env})
    assert.equal(next.sessionId, id)
    assert.deepEqual((await readThread(state, workspace, env)).messages.slice(-2).map(item => item.text), ['seguimos', 'echo:seguimos'])
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a record without a transcript yields an empty thread but keeps its session', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const id = '11111111-2222-4333-8444-555555555555'
    await mkdir(join(state, 'operator-chat'), {recursive:true})
    await writeFile(join(state, 'operator-chat', 'project-chat.json'), JSON.stringify({workspace:await realpath(workspace), sessions:[id], current:id}))
    const thread = await readThread(state, workspace, env)
    assert.deepEqual([thread.session, thread.messages], [id, []])
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('concurrent tabs: one turn runs, the other is refused, nothing is lost or duplicated, and the running turn is visible', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    await runOperatorChat({workspace, state, text:'base', env})
    const slow = {...env, FAKE_SLEEP_MS:'600'}
    const running = runOperatorChat({workspace, state, text:'lento', env:slow})
    await wait(250)
    const midway = await readThread(state, workspace, env)
    assert.equal(midway.pending?.text, 'lento', 'a reload or new tab sees the turn in flight')
    assert.deepEqual(midway.messages.map(item => item.text), ['base', 'echo:base'])
    await assert.rejects(runOperatorChat({workspace, state, text:'choca', env}), {status:409})
    await running
    const done = await readThread(state, workspace, env)
    assert.equal(done.pending, null)
    assert.deepEqual(done.messages.map(item => item.text), ['base', 'echo:base', 'lento', 'echo:lento'])
    assert.equal(new Set(done.messages.map(item => item.id)).size, 4)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a stale pending marker from a dead server is not reported', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const first = await runOperatorChat({workspace, state, text:'uno', env})
    const path = join(state, 'operator-chat', 'project-chat.json')
    const record = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify({...record, pending:{text:'colgado', at:1}}))
    assert.equal((await readThread(state, workspace, env)).pending, null)
    assert.equal((await runOperatorChat({workspace, state, text:'dos', env})).sessionId, first.sessionId)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('the stored transcript is bounded by count and size', async () => {
  const many = Array.from({length:maxThreadMessages + 30}, (_, i) => ({id:String(i), role:i % 2 ? 'operator' : 'user', text:'m' + i, at:''}))
  const kept = boundMessages(many)
  assert.equal(kept.length, maxThreadMessages)
  assert.equal(kept.at(-1).text, 'm' + (maxThreadMessages + 29))
  const big = boundMessages(Array.from({length:60}, (_, i) => ({id:String(i), role:'user', text:'x'.repeat(20000), at:''})))
  assert.ok(big.reduce((sum, item) => sum + item.text.length, 0) <= 400000 && big.length >= 1)
})

test('projects keep separate threads and sessions, and a record from another workspace is ignored', async () => {
  const a = await fixture('alpha')
  const b = await fixture('beta')
  try {
    const one = await runOperatorChat({workspace:a.workspace, state:a.state, text:'solo alpha', env:a.env})
    const two = await runOperatorChat({workspace:b.workspace, state:b.state, text:'solo beta', env:b.env})
    assert.notEqual(one.sessionId, two.sessionId)
    assert.deepEqual((await readThread(a.state, a.workspace, a.env)).messages.map(item => item.text), ['solo alpha', 'echo:solo alpha'])
    assert.deepEqual((await readThread(b.state, b.workspace, b.env)).messages.map(item => item.text), ['solo beta', 'echo:solo beta'])
    // The same file read under the other workspace is not trusted.
    assert.deepEqual(await readThread(b.state, a.workspace, a.env), {session:'', messages:[], rev:0, pending:null})
    await rm(join(b.state, 'operator-chat', 'project-chat.json'))
    await mkdir(join(b.state, 'operator-chat'), {recursive:true})
    await writeFile(join(b.state, 'operator-chat', 'project-chat.json'), await readFile(join(a.state, 'operator-chat', 'project-chat.json')))
    assert.equal((await readThread(b.state, b.workspace, b.env)).session, '')
  } finally { await rm(a.root, {recursive:true, force:true}); await rm(b.root, {recursive:true, force:true}) }
})

test('GET /operator-chat serves the stored thread with the same guards and never starts Claude', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  const saved = {...process.env}
  let server
  try {
    Object.assign(process.env, {CREW_CLAUDE_BIN:env.CREW_CLAUDE_BIN, FAKE_LOG:env.FAKE_LOG, CREW_UI_PORT:'0', CLAUDE_CONFIG_DIR:env.CLAUDE_CONFIG_DIR})
    const { startUi } = await import('./server.mjs')
    await writeFile(join(state, 'live.log'), '')
    server = await startUi(join(state, 'live.log'), {etendo:true, mode:'--claude'})
    let origin = ''
    for (let i = 0; i < 100 && !origin; i++) { origin = JSON.parse(await readFile(join(state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url ?? ''; if (!origin) await wait(50) }
    origin = new URL(origin).origin
    const good = {'Content-Type':'text/plain', Origin:origin, 'X-Crew-Request':'operator'}
    const post = text => fetch(origin + '/operator-chat', {method:'POST', headers:good, body:text})
    const get = (headers = {'X-Crew-Request':'operator'}, path = '/operator-chat') => fetch(origin + path, {headers})
    { const {details, ...empty} = await (await get()).json(); assert.deepEqual(empty, {session:'', messages:[], rev:0, pending:null, jobs:[]}); assert.equal(details.sessions, 0) }
    assert.deepEqual(await lines(logs), [], 'reading never runs Claude')
    const turn = await (await post('hola')).json()
    for (let tab = 0; tab < 2; tab++) {
      const thread = await (await get()).json()
      assert.equal(thread.session, turn.sessionId)
      assert.deepEqual(thread.messages.map(item => item.text), ['hola', 'echo:hola'])
    }
    assert.equal((await lines(logs)).length, 1, 'two page reads, still one Claude run')
    assert.equal((await get({})).status, 404, 'no marker header: not an operator request')
    assert.equal((await get({'X-Crew-Request':'operator', Origin:'http://evil.example'})).status, 403)
    assert.equal((await get({'X-Crew-Request':'operator', 'Sec-Fetch-Site':'cross-site'})).status, 403)
    assert.equal((await get({'X-Crew-Request':'operator'}, '/operator-chat?x=1')).status, 404)
    assert.equal((await fetch(origin + '/operator-chat', {method:'PUT', headers:good, body:'x'})).status, 403)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    Object.assign(process.env, saved)
    await rm(root, {recursive:true, force:true})
  }
})
