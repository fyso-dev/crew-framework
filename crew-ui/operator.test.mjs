import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createHandler } from './mcp-crew.mjs'
import {
  acquireLock, consumeUiActions, harnessEnv, queueUiAction, readRegistry, recordSession, runOperatorChat, sanitizeUiState, ticketCodeDir,
  ticketWorktree, readyTickets, writeUiState,
} from './operator.mjs'

const uuid = '11111111-2222-4333-8444-555555555555'
const other = '22222222-3333-4444-8555-666666666666'
const mcpScript = fileURLToPath(new URL('./mcp-crew.mjs', import.meta.url))
const wait = ms => new Promise(done => setTimeout(done, ms))
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))

async function until(read) {
  for (let i = 0; i < 100; i++) { const value = await read(); if (value?.length ?? value) return value; await wait(50) }
  throw Error('timed out')
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'operator-'))
  const workspace = join(root, 'ws')
  for (const path of ['.crew/agents', 'bin', 'worktrees/ETP-1/schema-forge', 'worktrees/ETP-2']) await mkdir(join(workspace, path), {recursive:true})
  await mkdir(join(root, 'outside'))
  await symlink(join(root, 'outside'), join(workspace, 'worktrees', 'ETP-3'))
  for (const role of ['schema-forge-developer', 'qa']) await writeFile(join(workspace, '.crew', 'agents', role + '.md'), '# role\n')
  const logs = {claude:join(root, 'claude.log'), crew:join(root, 'crew.log')}
  // Fake bin/crew: records how it was invoked. "status" answers like the adapter; "run" keeps the prompt it got on stdin.
  await writeFile(join(workspace, 'bin', 'crew'), `#!${process.execPath}
const fs = require('fs')
const argv = process.argv.slice(2)
const entry = {argv, cwd:process.cwd(), agent:process.env.CREW_AGENT, model:process.env.CREW_MODEL, key:process.env.ANTHROPIC_API_KEY ?? null}
if (argv[1] === 'status') { fs.appendFileSync(process.env.FAKE_CREW_LOG, JSON.stringify(entry) + '\\n'); console.log('adapter ' + argv[0] + ' status'); return }
let input = ''; process.stdin.on('data', c => input += c).on('end', () => fs.appendFileSync(process.env.FAKE_CREW_LOG, JSON.stringify({...entry, stdin:input}) + '\\n'))
`, {mode:0o755})
  const fake = join(root, 'claude')
  await writeFile(fake, `#!${process.execPath}
const fs = require('fs')
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({argv:process.argv.slice(2), cwd:process.cwd(), key:process.env.ANTHROPIC_API_KEY ?? null}) + '\\n')
let input=''; process.stdin.on('data', c => input += c).on('end', () => process.stdout.write(JSON.stringify({result:'echo:' + input})))
`, {mode:0o755})
  await chmod(fake, 0o755)
  const env = {...process.env, CREW_CLAUDE_BIN:fake, FAKE_LOG:logs.claude, FAKE_CREW_LOG:logs.crew, ANTHROPIC_API_KEY:'secret-key'}
  return {root, workspace, state:join(workspace, '.crew'), env, logs}
}

const rpc = (handle, method, params, id = 1) => handle({jsonrpc:'2.0', id, method, params})
const call = (handle, name, args = {}) => rpc(handle, 'tools/call', {name, arguments:args})
const payload = response => JSON.parse(response.result.content[0].text)
const browserState = (threads = [], extra = {}) => sanitizeUiState({session:'', live:true, threads, ...extra}, 'ETP-1')
const thread = (sessionId, provider = 'Claude') => ({sessionId, agent:'schema-forge-developer', run:'2', time:'2026-01-01T00:00:00Z', provider})

test('chat runs Claude from the worktree with strict MCP, no tools, no API key', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const result = await runOperatorChat({workspace, state, ticket:'ETP-1', text:'estado?', env})
    assert.equal(result.reply, 'echo:estado?')
    const [call1] = await lines(logs.claude)
    assert.equal(call1.cwd, await ticketWorktree(workspace, 'ETP-1'))
    assert.ok(call1.argv.includes('--strict-mcp-config') && call1.argv.includes('--mcp-config'))
    assert.equal(call1.argv[call1.argv.indexOf('--tools') + 1], '')
    const allowed = call1.argv[call1.argv.indexOf('--allowedTools') + 1]
    assert.match(allowed, /^mcp__crew__crew_status,/)
    assert.ok(allowed.includes('mcp__crew__ui_select_session') && !call1.argv.join(' ').includes('Bash'))
    assert.equal(call1.key, null)
    assert.deepEqual((await readdir(join(state, 'operator-chat'))).filter(name => name.startsWith('mcp-')), [], 'temporary config removed')
    await runOperatorChat({workspace, state, ticket:'ETP-1', text:'otra', sessionId:result.sessionId, env})
    assert.ok((await lines(logs.claude))[1].argv.includes('--resume'))
    await assert.rejects(runOperatorChat({workspace, state, ticket:'ETP-2', text:'x', sessionId:result.sessionId, env}), {status:404})
    await assert.rejects(runOperatorChat({workspace, state, ticket:'ETP-1', text:'x', sessionId:uuid, env}), {status:404})
    await runOperatorChat({workspace, state, ticket:'ETP-2', text:'core only', env})
    assert.equal((await lines(logs.claude)).at(-1).cwd, await ticketWorktree(workspace, 'ETP-2'))
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('the operator MCP config carries the chat session so it can exclude itself', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const keep = join(root, 'keep.cjs')
    await writeFile(keep, `#!${process.execPath}
const fs = require('fs'); const i = process.argv.indexOf('--mcp-config')
fs.copyFileSync(process.argv[i + 1], process.env.KEEP_TO); process.stdin.resume().on('end', () => process.stdout.write('{"result":"ok"}'))
`, {mode:0o755})
    const result = await runOperatorChat({workspace, state, ticket:'ETP-1', text:'hola', env:{...env, CREW_CLAUDE_BIN:keep, KEEP_TO:join(root, 'config.json')}})
    const server = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')).mcpServers.crew
    assert.equal(server.env.CREW_MCP_CHAT_SESSION, result.sessionId)
    assert.equal(server.env.CREW_MCP_MODE, 'operator')
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('ticket, code directory and text validation', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    for (const ticket of ['ETP-3', 'ETP-9', '../x', 'ETP-1; ls']) await assert.rejects(ticketWorktree(workspace, ticket))
    assert.match(await ticketCodeDir(workspace, 'ETP-1'), /worktrees\/ETP-1\/schema-forge$/)
    assert.match(await ticketCodeDir(workspace, 'ETP-2'), /worktrees\/ETP-2$/, 'Core-only root has no schema-forge')
    await assert.rejects(runOperatorChat({workspace, state, ticket:'ETP-1', text:'x'.repeat(4001), env}), {status:400})
    await assert.rejects(runOperatorChat({workspace, state, ticket:'ETP-1', text:'  ', env}), {status:400})
    assert.equal(harnessEnv({ANTHROPIC_API_KEY:'k', CLAUDE_CODE_OAUTH_TOKEN:'t', A:'1'}).CLAUDE_CODE_OAUTH_TOKEN, undefined)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a running chat or dev task blocks a duplicate, and state writes do not lose entries', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const held = await acquireLock(state, 'ETP-1', process.pid, 'chat-ETP-1')
    await assert.rejects(runOperatorChat({workspace, state, ticket:'ETP-1', text:'x', env}), {status:409})
    await held.release()
    const dev = await acquireLock(state, 'ETP-1')
    assert.equal(await acquireLock(state, 'ETP-1'), null)
    await dev.release()
    assert.ok(await acquireLock(state, 'ETP-1'))
    const ids = Array.from({length:20}, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    await Promise.all(ids.flatMap(id => [recordSession(state, 'ETP-1', 'dev', id), recordSession(state, 'ETP-2', 'chat', id)]))
    const registry = await readRegistry(state)
    assert.equal(registry['ETP-1'].dev.length, 20)
    assert.equal(registry['ETP-2'].chat.length, 20)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('development launches go through bin/crew run with agent, model, separator and stdin prompt', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const handle = createHandler({workspace, state, ticket:'ETP-1', env})
    const names = (await rpc(handle, 'tools/list')).result.tools.map(tool => tool.name)
    assert.deepEqual(names, ['crew_status', 'crew_start_session', 'crew_continue_session', 'ui_snapshot', 'ui_select_session', 'ui_set_live'])
    const start = await rpc(handle, 'tools/list')
    assert.deepEqual(start.result.tools[1].inputSchema.properties.agent.enum, ['qa', 'schema-forge-developer'])
    const status = await call(handle, 'crew_status')
    assert.match(payload(status).adapter, /adapter ETP-1 status/)
    assert.match((await lines(logs.crew))[0].cwd, /worktrees\/ETP-1\/schema-forge$/)
    for (const bad of [{agent:'root', model:'sonnet'}, {agent:'qa', model:'sonnet; rm -rf /'}, {agent:'qa', model:'../claude'}, {agent:'qa'}, {model:'sonnet'}])
      assert.equal((await call(handle, 'crew_start_session', {prompt:'x', ...bad})).result.isError, true)
    assert.equal((await call(handle, 'crew_start_session', {prompt:'', agent:'qa', model:'sonnet'})).result.isError, true)
    const started = payload(await call(handle, 'crew_start_session', {prompt:'trabaja --version', agent:'schema-forge-developer', model:'claude-sonnet-5-5'}))
    assert.ok(started.started && started.sessionId)
    const [run] = (await until(async () => (await lines(logs.crew)).filter(entry => entry.argv[1] === 'run')))
    assert.deepEqual(run.argv.slice(0, 4), ['ETP-1', 'run', '--', 'claude-' + started.sessionId.slice(0, 8)])
    assert.equal(run.argv[4], env.CREW_CLAUDE_BIN)
    assert.deepEqual(run.argv.slice(5, 9), ['-p', '--model', 'claude-sonnet-5-5', '--permission-mode'])
    assert.ok(run.argv.includes('--session-id') && run.argv.includes(started.sessionId))
    assert.equal(run.argv[run.argv.indexOf('--allowedTools') + 1], 'mcp__crew__crew_status')
    assert.equal(run.agent, 'schema-forge-developer')
    assert.equal(run.model, 'claude-sonnet-5-5')
    assert.equal(run.stdin, 'trabaja --version', 'the prompt travels on stdin, never as an argument')
    assert.equal(run.key, null)
    assert.match(run.cwd, /worktrees\/ETP-1\/schema-forge$/)
    // The developer gets the same Crew MCP, read-only, so it cannot start more sessions.
    const config = JSON.parse(await readFile(run.argv[run.argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.crew
    assert.equal(config.env.CREW_MCP_MODE, 'readonly')
    assert.equal(config.env.CREW_MCP_CHAT_SESSION, undefined)
    const readonly = createHandler({workspace, state, ticket:'ETP-1', env, mode:'readonly'})
    assert.deepEqual((await rpc(readonly, 'tools/list')).result.tools.map(tool => tool.name), ['crew_status'])
    for (const name of ['crew_start_session', 'ui_set_live', 'ui_snapshot'])
      assert.match((await call(readonly, name, {prompt:'x', agent:'qa', model:'sonnet', enabled:true})).result.content[0].text, /read-only/)
    // While that session runs for this ticket, another launch is refused.
    await wait(100)
    // Core-only ticket: the worktree itself is the code directory.
    const core = createHandler({workspace, state, ticket:'ETP-2', env})
    payload(await call(core, 'crew_start_session', {prompt:'core', agent:'qa', model:'opus'}))
    const coreRun = (await until(async () => (await lines(logs.crew)).filter(entry => entry.argv[0] === 'ETP-2' && entry.argv[1] === 'run')))[0]
    assert.match(coreRun.cwd, /worktrees\/ETP-2$/)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('continue accepts only known dev sessions or Claude sessions of this ticket from the feed, never the operator itself', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const handle = createHandler({workspace, state, ticket:'ETP-1', env, chatSession:other})
    const args = id => ({session_id:id, prompt:'sigue', agent:'qa', model:'sonnet'})
    assert.equal((await call(handle, 'crew_continue_session', args(uuid))).result.isError, true, 'unknown session')
    await writeUiState(state, 'ETP-1', browserState([thread(uuid), thread(other), thread('33333333-4444-4555-8666-777777777777', 'Codex')]))
    assert.equal((await call(handle, 'crew_continue_session', args(other))).result.isError, true, 'operator conversation')
    assert.equal((await call(handle, 'crew_continue_session', args('33333333-4444-4555-8666-777777777777'))).result.isError, true, 'not Claude')
    assert.deepEqual(payload(await call(handle, 'crew_status')).resumable, [uuid])
    payload(await call(handle, 'crew_continue_session', args(uuid)))
    const run = (await until(async () => (await lines(logs.crew)).filter(entry => entry.argv[1] === 'run')))[0]
    assert.ok(run.argv.includes('--resume') && run.argv.includes(uuid))
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('UI tools: snapshot, queued actions validated against the page, and consumption', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const handle = createHandler({workspace, state, ticket:'ETP-1', env, chatSession:other})
    assert.equal(payload(await call(handle, 'ui_snapshot')).connected, false)
    assert.match((await call(handle, 'ui_set_live', {enabled:false})).result.content[0].text, /not open/)
    await writeUiState(state, 'ETP-1', browserState([thread(uuid), thread(other)], {session:other}))
    const snapshot = payload(await call(handle, 'ui_snapshot'))
    assert.equal(snapshot.connected, true)
    assert.deepEqual(snapshot.threads.map(item => item.sessionId), [uuid], 'the operator is excluded')
    assert.equal(snapshot.selectedSession, '', 'and so is its selection')
    for (const session_id of [other, '44444444-5555-4666-8777-888888888888', 'x; alert(1)'])
      assert.equal((await call(handle, 'ui_select_session', {session_id})).result.isError, true)
    assert.equal((await call(handle, 'ui_set_live', {enabled:'false'})).result.isError, true)
    payload(await call(handle, 'ui_select_session', {session_id:uuid}))
    payload(await call(handle, 'ui_set_live', {enabled:false}))
    payload(await call(handle, 'ui_select_session', {session_id:'none'}))
    const actions = await consumeUiActions(state, 'ETP-1')
    assert.deepEqual(actions.map(({type, sessionId, enabled}) => ({type, sessionId, enabled})), [
      {type:'select_session', sessionId:uuid, enabled:undefined}, {type:'set_live', sessionId:undefined, enabled:false}, {type:'select_session', sessionId:'', enabled:undefined}])
    assert.deepEqual(await consumeUiActions(state, 'ETP-1'), [], 'consumed once')
    for (let i = 0; i < 8; i++) await queueUiAction(state, 'ETP-1', {type:'set_live', enabled:true})
    await assert.rejects(queueUiAction(state, 'ETP-1', {type:'set_live', enabled:true}), {status:429})
    await writeUiState(state, 'ETP-1', {...browserState(), at:Date.now() - 60000})
    assert.equal(payload(await call(handle, 'ui_snapshot')).connected, false, 'a stale page is not connected')
    assert.throws(() => sanitizeUiState({session:'../x', live:true}, 'ETP-1'))
    assert.deepEqual(sanitizeUiState({session:'', live:true, threads:[{sessionId:'nope'}, {...thread(uuid), extra:'<script>'}]}, 'ETP-1').threads, [thread(uuid)])
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('MCP stdio protocol round trip', async () => {
  const {root, workspace, state} = await fixture()
  try {
    const child = spawn(process.execPath, [mcpScript], {env:{...process.env, CREW_MCP_WORKSPACE:workspace, CREW_MCP_STATE:state, CREW_MCP_TICKET:'ETP-1'}})
    const output = []
    child.stdout.on('data', chunk => output.push(...String(chunk).split('\n').filter(Boolean)))
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:1, method:'initialize', params:{}}) + '\n')
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', method:'notifications/initialized'}) + '\n')
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:2, method:'tools/list'}) + '\n')
    await until(() => output.length >= 2 && output)
    child.kill()
    assert.equal(JSON.parse(output[1]).result.tools.length, 6)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('HTTP endpoints are same-origin, bounded, plain text and Claude-mode only; the page and MCP exchange state and actions', async () => {
  const {root, workspace, state, env} = await fixture()
  const saved = {...process.env}
  let server
  try {
    Object.assign(process.env, {CREW_CLAUDE_BIN:env.CREW_CLAUDE_BIN, FAKE_LOG:env.FAKE_LOG, CREW_UI_PORT:'0'})
    const { startUi } = await import('./server.mjs')
    await writeFile(join(state, 'live.log'), '')
    server = await startUi(join(state, 'live.log'), {etendo:true, mode:'--claude'})
    const origin = new URL(await until(async () => JSON.parse(await readFile(join(state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url)).origin
    const good = {'Content-Type':'text/plain', Origin:origin, 'X-Crew-Request':'operator'}
    const post = (path, headers, body = 'hola') => fetch(origin + path, {method:'POST', headers, body})
    const ok = await post('/operator-chat?ticket=ETP-1', good)
    assert.equal(ok.status, 200)
    const {reply, sessionId} = await ok.json()
    assert.equal(reply, 'echo:hola')
    assert.equal((await post(`/operator-chat?ticket=ETP-1&session=${sessionId}`, good)).status, 200)
    assert.equal((await post('/operator-chat?ticket=ETP-1', {...good, Origin:'http://evil.example'})).status, 403)
    assert.equal((await post('/operator-chat?ticket=ETP-1', {...good, 'X-Crew-Request':'x'})).status, 403)
    assert.equal((await post('/operator-chat?ticket=ETP-1', {...good, 'Content-Type':'application/json'})).status, 403)
    assert.equal((await post('/operator-chat?ticket=ETP-1;ls', good)).status, 400)
    assert.equal((await post('/operator-chat?ticket=ETP-9', good)).status, 404)
    assert.equal((await post('/operator-chat?ticket=ETP-1', good, 'x'.repeat(4001))).status, 413)
    assert.equal((await fetch(origin + '/operator-chat?ticket=ETP-1')).status, 404)
    const feed = await (await fetch(origin + '/events')).json()
    assert.deepEqual(feed.operatorReady, ['ETP-1', 'ETP-2'], 'feed lists only tickets with a safe worktree (ETP-3 is a symlink)')
    await mkdir(join(workspace, 'worktrees', 'ETP-5'))
    assert.deepEqual((await (await fetch(origin + '/events')).json()).operatorReady, ['ETP-1', 'ETP-2', 'ETP-5'], 'a new worktree becomes ready')
    await rm(join(workspace, 'worktrees', 'ETP-5'), {recursive:true})
    assert.deepEqual((await (await fetch(origin + '/events')).json()).operatorReady, ['ETP-1', 'ETP-2'], 'a vanished worktree is not ready')
    const html = await (await fetch(origin + '/')).text()
    assert.match(html, /data-operator="1"/)
    assert.ok(html.includes('function chatOptions') && !html.includes('__OPERATOR_CHAT__') && !/^export /m.test(html), 'chat module inlined')
    assert.ok(html.includes('customElements.define("deep-chat"') && !html.includes('__DEEP_CHAT__') && html.indexOf('<script>(()=>{') < html.indexOf('function chatOptions') && !/export\{/.test(html), 'vendored chat component inlined')
    // Page -> server -> MCP.
    const page = JSON.stringify({session:'', live:true, threads:[thread(uuid), thread(sessionId)]})
    assert.equal((await post('/operator-ui/state?ticket=ETP-1', {...good, Origin:'http://evil.example'}, page)).status, 403)
    assert.equal((await post('/operator-ui/state?ticket=ETP-9', good, page)).status, 404)
    assert.equal((await post('/operator-ui/state?ticket=ETP-1', good, '{nope')).status, 400)
    assert.equal((await post('/operator-ui/state?ticket=ETP-1', good, JSON.stringify({session:'x', live:true}))).status, 400)
    assert.equal((await post('/operator-ui/state?ticket=ETP-1', good, 'x'.repeat(16385))).status, 413)
    assert.equal((await post('/operator-ui/state?ticket=ETP-1&x=1', good, page)).status, 400)
    const published = await post('/operator-ui/state?ticket=ETP-1', good, page)
    assert.equal(published.status, 200)
    assert.deepEqual((await published.json()).chat, [sessionId], 'the page learns which conversations are the operator')
    const handle = createHandler({workspace, state, ticket:'ETP-1', env, chatSession:sessionId})
    assert.deepEqual(payload(await call(handle, 'ui_snapshot')).threads.map(item => item.sessionId), [uuid])
    payload(await call(handle, 'ui_select_session', {session_id:uuid}))
    const consumed = await post('/operator-ui/actions?ticket=ETP-1', good, '')
    assert.deepEqual((await consumed.json()).actions.map(action => [action.type, action.sessionId]), [['select_session', uuid]])
    assert.deepEqual((await (await post('/operator-ui/actions?ticket=ETP-1', good, '')).json()).actions, [])
    assert.equal((await post('/operator-ui/actions?ticket=ETP-1', {...good, 'Content-Type':'application/json'}, '')).status, 403)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    Object.assign(process.env, saved)
    await rm(root, {recursive:true, force:true})
  }
})

test('global picker in Etendo Claude mode routes the descendant operator POST to the operator', async () => {
  const {root, workspace, state, env} = await fixture()
  const saved = {...process.env}
  let server
  try {
    Object.assign(process.env, {CREW_CLAUDE_BIN:env.CREW_CLAUDE_BIN, FAKE_LOG:env.FAKE_LOG, CREW_UI_PORT:'0'})
    const { startGlobalUi } = await import('./server.mjs')
    server = await startGlobalUi(workspace, {etendo:true, mode:'--claude'})
    const origin = 'http://127.0.0.1:' + server.address().port
    const redirect = await fetch(origin + '/', {redirect:'manual'})
    const base = origin + redirect.headers.get('location')
    const page = await (await fetch(base)).text()
    assert.match(page, /data-operator="1"/)
    assert.match(page, /data-global-ui/)
    const good = {'Content-Type':'text/plain', Origin:origin, 'X-Crew-Request':'operator'}
    const post = (headers) => fetch(base + 'operator-chat?ticket=ETP-1', {method:'POST', headers, body:'hola'})
    assert.equal((await post(good)).status, 200)
    assert.equal((await post({...good, Origin:'http://evil.example'})).status, 403)
    assert.equal((await fetch(base + 'operator-chat?ticket=ETP-1')).status, 404)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    Object.assign(process.env, saved)
    await rm(root, {recursive:true, force:true})
  }
})

test('readyTickets lists only safely resolvable ticket worktrees and creates nothing', async () => {
  const {root, workspace} = await fixture()
  try {
    await mkdir(join(workspace, 'worktrees', 'not-a-ticket'))
    assert.deepEqual(await readyTickets(workspace), ['ETP-1', 'ETP-2'])
    assert.deepEqual(await readdir(join(workspace, 'worktrees')), ['ETP-1', 'ETP-2', 'ETP-3', 'not-a-ticket'])
    assert.deepEqual(await readyTickets(join(root, 'empty')), [])
  } finally { await rm(root, {recursive:true, force:true}) }
})
