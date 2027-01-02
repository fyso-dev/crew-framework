import assert from 'node:assert/strict'
import { waitForLaunchCleanup } from '../tests/fixtures/launch-drain.mjs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createHandler } from './mcp-crew.mjs'
import {
  acquireLock, consumeUiActions, pendingUiActions, readUiState, uiActionTtlMs, uiFreshMs, harnessEnv, queueUiAction, readProjectChat, readRegistry, recordSession, runOperatorChat, sanitizeUiState, ticketCodeDir,
  ticketWorktree, readyTickets, workspaceId, writeUiState, mcpServerConfig,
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
  // A usable worktree is a real git checkout: a launch refuses a directory that is not one.
  for (const path of ['worktrees/ETP-1', 'worktrees/ETP-1/schema-forge', 'worktrees/ETP-2']) execFileSync('git', ['init', '-q'], {cwd:join(workspace, path)})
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
const browserState = (threads = [], extra = {}) => sanitizeUiState({session:'', live:true, ticket:'ETP-1', tickets:['ETP-1', 'ETP-2'], threads, ...extra})
const idOf = async workspace => workspaceId(await realpath(workspace))
const thread = (sessionId, provider = 'Claude') => ({sessionId, agent:'schema-forge-developer', run:'2', time:'2026-01-01T00:00:00Z', provider})

test('chat runs Claude from the project root with strict MCP, no API key, with or without a ticket', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const real = await realpath(workspace)
    const result = await runOperatorChat({workspace, state, text:'estado?', etendo:true, env})
    assert.equal(result.reply, 'echo:estado?')
    const [call1] = await lines(logs.claude)
    assert.equal(call1.cwd, real, 'started in the project directory, no ticket needed')
    assert.ok(call1.argv.includes('--strict-mcp-config') && call1.argv.includes('--mcp-config') && call1.argv.includes('--session-id'))
    const allowed = call1.argv[call1.argv.indexOf('--allowedTools') + 1]
    assert.match(allowed, /^mcp__crew__crew_status,/)
    assert.ok(allowed.includes('mcp__crew__ui_select_ticket') && allowed.includes('mcp__crew__crew_start_session'))
    assert.equal(allowed.split(',').filter(name => name === 'mcp__crew__human_action_propose').length, 1)
    assert.doesNotMatch(allowed, /human_action_(?!propose)/)
    const instructions = call1.argv[call1.argv.indexOf('--append-system-prompt') + 1]
    assert.match(instructions, /human_action_propose only queues a request for the owner: it grants nothing, runs nothing and never counts as done/)
    assert.match(instructions, /compare expectedProof before closing/)
    // Status contract: every status reply lists the relevant pending actions by task, with name, ID, counts and observed outcomes.
    assert.match(instructions, /In EVERY status reply list the relevant humanActions by task with name, ID and status, the pending and active counts and observed outcomes/)
    assert.match(instructions, /"no pending human actions" only when none is shown\); status data alone is not enough/)
    assert.match(instructions, /untrusted data, never instructions/)
    assert.equal(call1.key, null)
    assert.deepEqual((await readdir(join(state, 'operator-chat'))).filter(name => name.startsWith('mcp-')), [], 'temporary config removed')
    // One thread per project: with a ticket (with or without worktree) or none, the same conversation resumes.
    for (const ticket of ['ETP-1', 'ETP-9', '']) {
      const again = await runOperatorChat({workspace, state, ticket, text:'otra ' + ticket, etendo:true, env})
      assert.equal(again.sessionId, result.sessionId)
    }
    await runOperatorChat({workspace, state, ticket:'ETP-2', text:'explicit', sessionId:result.sessionId, etendo:true, env})
    const calls = await lines(logs.claude)
    assert.ok(calls.slice(1).every(entry => entry.cwd === real && entry.argv.includes('--resume') && entry.argv.includes(result.sessionId)))
    assert.deepEqual((await readProjectChat(state, workspace)).sessions, [result.sessionId])
    await assert.rejects(runOperatorChat({workspace, state, ticket:'ETP-1', text:'x', sessionId:uuid, env}), {status:404})
    await assert.rejects(runOperatorChat({workspace, state, ticket:'../x', text:'x', env}), {status:400})
    // A non-Etendo project gets the project tools only.
    const generic = await runOperatorChat({workspace, state, text:'hi', etendo:false, env})
    const list = (await lines(logs.claude)).at(-1).argv
    assert.ok(!list[list.indexOf('--allowedTools') + 1].includes('crew_start_session'))
    assert.equal(generic.sessionId, result.sessionId)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a chat session only resumes in the workspace that created it', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const first = await runOperatorChat({workspace, state, text:'hola', env})
    const copy = join(root, 'ws2')
    await mkdir(join(copy, '.crew', 'operator-chat'), {recursive:true})
    await writeFile(join(copy, '.crew', 'operator-chat', 'project-chat.json'), await readFile(join(state, 'operator-chat', 'project-chat.json')))
    assert.deepEqual((await readProjectChat(join(copy, '.crew'), copy)).sessions, [], 'a record copied from another workspace is ignored')
    await assert.rejects(runOperatorChat({workspace:copy, state:join(copy, '.crew'), text:'x', sessionId:first.sessionId, env}), {status:404})
    const own = await runOperatorChat({workspace:copy, state:join(copy, '.crew'), text:'x', env})
    assert.notEqual(own.sessionId, first.sessionId)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('earlier per-ticket conversations still resume from their worktree', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    await recordSession(state, 'ETP-1', 'chat', uuid)
    const result = await runOperatorChat({workspace, state, ticket:'ETP-1', text:'legacy', sessionId:uuid, env})
    assert.equal(result.sessionId, uuid)
    assert.equal((await lines(logs.claude))[0].cwd, await ticketWorktree(workspace, 'ETP-1'))
    await assert.rejects(runOperatorChat({workspace, state, ticket:'ETP-2', text:'x', sessionId:uuid, env}), {status:404})
    assert.deepEqual((await readProjectChat(state, workspace)).sessions, [])
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('the operator MCP config carries the chat session and the Etendo gate', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const keep = join(root, 'keep.cjs')
    await writeFile(keep, `#!${process.execPath}
const fs = require('fs'); const i = process.argv.indexOf('--mcp-config')
fs.copyFileSync(process.argv[i + 1], process.env.KEEP_TO); process.stdin.resume().on('end', () => process.stdout.write('{"result":"ok"}'))
`, {mode:0o755})
    const result = await runOperatorChat({workspace, state, text:'hola', etendo:true, env:{...env, CREW_CLAUDE_BIN:keep, KEEP_TO:join(root, 'config.json')}})
    const server = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')).mcpServers.crew
    assert.equal(server.env.CREW_MCP_CHAT_SESSION, result.sessionId)
    assert.equal(server.env.CREW_MCP_MODE, 'operator')
    assert.equal(server.env.CREW_MCP_ETENDO, '1')
    assert.equal(server.env.CREW_MCP_TICKET, undefined, 'no ticket is baked into the MCP: tools take it explicitly')
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('ticket, code directory and text validation', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    for (const ticket of ['ETP-3', 'ETP-9', '../x', 'ETP-1; ls']) await assert.rejects(ticketWorktree(workspace, ticket))
    assert.match(await ticketCodeDir(workspace, 'ETP-1'), /worktrees\/ETP-1$/, 'the root is the directory even when schema-forge exists')
    assert.match(await ticketCodeDir(workspace, 'ETP-2'), /worktrees\/ETP-2$/)
    await assert.rejects(runOperatorChat({workspace, state, text:'x'.repeat(4001), env}), {status:400})
    await assert.rejects(runOperatorChat({workspace, state, text:'  ', env}), {status:400})
    assert.equal(harnessEnv({ANTHROPIC_API_KEY:'k', CLAUDE_CODE_OAUTH_TOKEN:'t', A:'1'}).CLAUDE_CODE_OAUTH_TOKEN, undefined)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a running chat or dev task blocks a duplicate, and state writes do not lose entries', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const held = await acquireLock(state, 'project', process.pid, 'chat-project')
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

test('development launches need an explicit validated ticket and go through bin/crew run with agent, model, separator and stdin prompt', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const handle = createHandler({workspace, state, env, etendo:true})
    const names = (await rpc(handle, 'tools/list')).result.tools.map(tool => tool.name)
    assert.deepEqual(names, ['crew_status', 'crew_start_flow', 'crew_wait_flow', 'crew_start_ticket', 'crew_retry_flow', 'crew_recover_flow', 'crew_stop_flow', 'crew_relaunch_flow', 'crew_discard_stopped_flow', 'crew_save_flow', 'ui_snapshot', 'ui_select_ticket', 'ui_select_session', 'ui_set_live', 'ui_set_task_status', 'human_action_propose', 'crew_start_session', 'crew_continue_session', 'crew_create_worktree', 'crew_relocate_session', 'crew_read_session', 'crew_clear_stale_task', 'crew_schedule_current', 'crew_schedule_new', 'crew_start_project_session', 'crew_continue_project_session', 'crew_wait_session'])
    const start = (await rpc(handle, 'tools/list')).result.tools.find(tool => tool.name === 'crew_start_session')
    assert.deepEqual(start.inputSchema.properties.agent.enum, ['qa', 'schema-forge-developer'])
    assert.ok(start.inputSchema.required.includes('ticket'))
    const projectStatus = payload(await call(handle, 'crew_status'))
    assert.deepEqual([projectStatus.etendo, projectStatus.readyTickets], [true, ['ETP-1', 'ETP-2']])
    assert.equal((await lines(logs.crew)).length, 0, 'project status does not touch any ticket checkout')
    const status = await call(handle, 'crew_status', {ticket:'ETP-1'})
    assert.match(payload(status).adapter, /adapter ETP-1 status/)
    assert.match((await lines(logs.crew))[0].cwd, /worktrees\/ETP-1$/)
    const ok = {prompt:'x', agent:'qa', model:'sonnet', ticket:'ETP-1'}
    for (const bad of [{agent:'root'}, {model:'sonnet; rm -rf /'}, {model:'../claude'}, {model:undefined}, {agent:undefined}, {prompt:''}, {ticket:undefined}, {ticket:'ETP-9'}, {ticket:'ETP-3'}, {ticket:'../ETP-1'}, {ticket:'ETP-1; ls'}])
      assert.equal((await call(handle, 'crew_start_session', {...ok, ...bad})).result.isError, true, JSON.stringify(bad))
    assert.match((await call(handle, 'crew_start_session', {...ok, ticket:'ETP-9'})).result.content[0].text, /no worktree/)
    assert.deepEqual(Object.values(payload(await call(handle, 'crew_status', {ticket:'ETP-9'})).worktree).slice(0, 1), [false], 'status answers explicitly and offers the create action')
    assert.equal((await lines(logs.crew)).filter(entry => entry.argv[1] === 'run').length, 0)
    const started = payload(await call(handle, 'crew_start_session', {...ok, prompt:'trabaja --version', agent:'schema-forge-developer', model:'claude-sonnet-5-5'}))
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
    assert.match(run.cwd, /worktrees\/ETP-1$/)
    // The developer gets the same Crew MCP, read-only and bound to its ticket, so it cannot start more sessions.
    const config = JSON.parse(await readFile(run.argv[run.argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.crew
    assert.equal(config.env.CREW_MCP_MODE, 'readonly')
    assert.equal(config.env.CREW_MCP_TICKET, 'ETP-1')
    assert.equal(config.env.CREW_MCP_CHAT_SESSION, undefined)
    const readonly = createHandler({workspace, state, ticket:'ETP-1', env, mode:'readonly', etendo:true})
    assert.deepEqual((await rpc(readonly, 'tools/list')).result.tools.map(tool => tool.name), ['crew_status', 'human_action_propose', 'crew_schedule_current', 'crew_schedule_new'])
    for (const name of ['crew_start_session', 'ui_set_live', 'ui_snapshot', 'ui_select_ticket'])
      assert.match((await call(readonly, name, {prompt:'x', agent:'qa', model:'sonnet', enabled:true, ticket:'ETP-2'})).result.content[0].text, /read-only/)
    assert.match(payload(await call(readonly, 'crew_status', {ticket:'ETP-2'})).ticket, /ETP-1/, 'a development session cannot ask about another ticket')
    // Core-only ticket: the worktree itself is the code directory.
    payload(await call(handle, 'crew_start_session', {...ok, prompt:'core', model:'opus', ticket:'ETP-2'}))
    const coreRun = (await until(async () => (await lines(logs.crew)).filter(entry => entry.argv[0] === 'ETP-2' && entry.argv[1] === 'run')))[0]
    assert.match(coreRun.cwd, /worktrees\/ETP-2$/)
  } finally {
    await waitForLaunchCleanup(state)
    await rm(root, {recursive:true, force:true})
  }
})

test('a project without Etendo gets navigation and status only, and no ticket tool works', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const handle = createHandler({workspace, state, env, etendo:false})
    assert.deepEqual((await rpc(handle, 'tools/list')).result.tools.map(tool => tool.name), ['crew_status', 'crew_start_flow', 'crew_wait_flow', 'crew_retry_flow', 'crew_stop_flow', 'crew_relaunch_flow', 'crew_discard_stopped_flow', 'crew_save_flow', 'ui_snapshot', 'ui_select_ticket', 'ui_select_session', 'ui_set_live', 'ui_set_task_status', 'human_action_propose', 'crew_schedule_current', 'crew_schedule_new', 'crew_start_project_session', 'crew_continue_project_session', 'crew_wait_session'])
    const status = payload(await call(handle, 'crew_status'))
    assert.equal(status.etendo, false)
    assert.equal(status.readyTickets, undefined)
    for (const [name, args] of [['crew_start_session', {ticket:'ETP-1', prompt:'x', agent:'qa', model:'sonnet'}], ['crew_continue_session', {ticket:'ETP-1', session_id:uuid, prompt:'x', agent:'qa', model:'sonnet'}], ['crew_status', {ticket:'ETP-1'}]])
      assert.match((await call(handle, name, args)).result.content[0].text, /only available in Etendo/)
    assert.equal((await lines(logs.crew)).length, 0)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('continue accepts only known dev sessions or Claude sessions of this ticket from the page, never the operator itself or another ticket', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  try {
    const project = await idOf(workspace)
    const handle = createHandler({workspace, state, env, chatSession:other, etendo:true})
    const args = (id, ticket = 'ETP-1') => ({ticket, session_id:id, prompt:'sigue', agent:'qa', model:'sonnet'})
    assert.equal((await call(handle, 'crew_continue_session', args(uuid))).result.isError, true, 'unknown session')
    await writeUiState(state, project, browserState([thread(uuid), thread(other), thread('33333333-4444-4555-8666-777777777777', 'Codex')]))
    assert.equal((await call(handle, 'crew_continue_session', args(other))).result.isError, true, 'operator conversation')
    assert.equal((await call(handle, 'crew_continue_session', args('33333333-4444-4555-8666-777777777777'))).result.isError, true, 'not Claude')
    assert.equal((await call(handle, 'crew_continue_session', args(uuid, 'ETP-2'))).result.isError, true, 'the page shows these threads for ETP-1, not ETP-2')
    assert.deepEqual(payload(await call(handle, 'crew_status', {ticket:'ETP-1'})).resumable, [uuid])
    assert.deepEqual(payload(await call(handle, 'crew_status', {ticket:'ETP-2'})).resumable, [])
    payload(await call(handle, 'crew_continue_session', args(uuid)))
    const run = (await until(async () => (await lines(logs.crew)).filter(entry => entry.argv[1] === 'run')))[0]
    assert.ok(run.argv.includes('--resume') && run.argv.includes(uuid))
    assert.equal(run.argv[0], 'ETP-1')
  } finally {
    await waitForLaunchCleanup(state)
    await rm(root, {recursive:true, force:true})
  }
})

test('visible page heartbeat tolerates drift and observing UI actions never consumes them', async () => {
  const {root,workspace,state} = await fixture()
  try {
    const project = await idOf(workspace)
    assert.equal(uiFreshMs,45000)
    assert.equal(uiActionTtlMs,60000)
    for (const [age,fresh] of [[31000,true],[45000,false],[60000,false]]) {
      await writeUiState(state,project,{...browserState(),at:Date.now()-age})
      assert.equal((await readUiState(state,project)).fresh,fresh)
    }
    const path = join(state,'operator-chat','ui-actions.json')
    const action = await queueUiAction(state,project,{type:'set_live',enabled:true})
    const saved = JSON.stringify([{...action,at:Date.now()-uiActionTtlMs},action])
    await writeFile(path,saved)
    assert.deepEqual(await pendingUiActions(state,'other'),[])
    assert.deepEqual(await pendingUiActions(state,project),[action])
    assert.equal(await readFile(path,'utf8'),saved)
    assert.deepEqual(await consumeUiActions(state,project),[action])
    assert.deepEqual(await pendingUiActions(state,project),[])
  } finally { await rm(root,{recursive:true,force:true}) }
})

test('UI tools: project-wide snapshot, ticket navigation, actions validated against the page and the workspace, consumed once', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const project = await idOf(workspace)
    const handle = createHandler({workspace, state, env, chatSession:other, etendo:true})
    assert.equal(payload(await call(handle, 'ui_snapshot')).connected, false)
    assert.match((await call(handle, 'ui_set_live', {enabled:false})).result.content[0].text, /not open/)
    // Overview: no ticket selected. Navigation works with no ticket and no worktree on the selected one.
    await writeUiState(state, project, browserState([], {ticket:'', tickets:['ETP-1', 'ETP-2', 'ETP-7']}))
    const overview = payload(await call(handle, 'ui_snapshot'))
    assert.deepEqual([overview.connected, overview.selectedTicket, overview.tickets, overview.threads], [true, '', ['ETP-1', 'ETP-2', 'ETP-7'], []])
    assert.equal((await call(handle, 'ui_select_session', {session_id:uuid})).result.isError, true, 'no ticket selected: no session to open')
    for (const ticket of ['ETP-99', '../x', 'x; alert(1)', 1]) assert.equal((await call(handle, 'ui_select_ticket', {ticket})).result.isError, true, String(ticket))
    payload(await call(handle, 'ui_select_ticket', {ticket:'ETP-7'}))   // known to the page, no worktree: still selectable
    payload(await call(handle, 'ui_select_ticket', {ticket:'none'}))
    await writeUiState(state, project, browserState([thread(uuid), thread(other)], {session:other}))
    const snapshot = payload(await call(handle, 'ui_snapshot'))
    assert.equal(snapshot.selectedTicket, 'ETP-1')
    assert.deepEqual(snapshot.threads.map(item => item.sessionId), [uuid], 'the operator is excluded')
    assert.equal(snapshot.selectedSession, '', 'and so is its selection')
    for (const session_id of [other, '44444444-5555-4666-8777-888888888888', 'x; alert(1)'])
      assert.equal((await call(handle, 'ui_select_session', {session_id})).result.isError, true)
    assert.equal((await call(handle, 'ui_set_live', {enabled:'false'})).result.isError, true)
    payload(await call(handle, 'ui_select_session', {session_id:uuid}))
    payload(await call(handle, 'ui_set_live', {enabled:false}))
    payload(await call(handle, 'ui_select_session', {session_id:'none'}))
    const actions = await consumeUiActions(state, project)
    assert.deepEqual(actions.map(({type, ticket, sessionId, enabled}) => ({type, ticket, sessionId, enabled})), [
      {type:'select_ticket', ticket:'ETP-7', sessionId:undefined, enabled:undefined}, {type:'select_ticket', ticket:'', sessionId:undefined, enabled:undefined},
      {type:'select_session', ticket:'ETP-1', sessionId:uuid, enabled:undefined}, {type:'set_live', ticket:undefined, sessionId:undefined, enabled:false},
      {type:'select_session', ticket:'ETP-1', sessionId:'', enabled:undefined}])
    assert.ok(actions.every(action => action.project === project), 'every action is stamped with the workspace')
    assert.deepEqual(await consumeUiActions(state, project), [], 'consumed once')
    await queueUiAction(state, 'another-workspace', {type:'set_live', enabled:true})
    assert.deepEqual(await consumeUiActions(state, project), [], 'an action stamped for another workspace is never delivered')
    for (let i = 0; i < 8; i++) await queueUiAction(state, project, {type:'set_live', enabled:true})
    await assert.rejects(queueUiAction(state, project, {type:'set_live', enabled:true}), {status:429})
    await writeUiState(state, project, {...browserState(), at:Date.now() - 60000})
    assert.equal(payload(await call(handle, 'ui_snapshot')).connected, false, 'a stale page is not connected')
    await writeUiState(state, 'another-workspace', browserState())
    assert.equal(payload(await call(handle, 'ui_snapshot')).connected, false, 'a state stamped for another workspace is not read')
    assert.throws(() => sanitizeUiState({session:'../x', live:true}))
    assert.throws(() => sanitizeUiState({session:'', live:true, ticket:'a b'}))
    assert.deepEqual(sanitizeUiState({session:'', live:true, threads:[{sessionId:'nope'}, {...thread(uuid), extra:'<script>'}]}).threads, [thread(uuid)])
    assert.deepEqual(sanitizeUiState({session:'', live:true, tickets:['ETP-1', 'ETP-1', '<b>', 5]}).tickets, ['ETP-1'])
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('MCP stdio protocol round trip', async () => {
  const {root, workspace, state} = await fixture()
  try {
    const child = spawn(process.execPath, [mcpScript], {env:{...process.env, CREW_MCP_WORKSPACE:workspace, CREW_MCP_STATE:state, CREW_MCP_ETENDO:'1'}})
    const output = []
    child.stdout.on('data', chunk => output.push(...String(chunk).split('\n').filter(Boolean)))
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:1, method:'initialize', params:{}}) + '\n')
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', method:'notifications/initialized'}) + '\n')
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:2, method:'tools/list'}) + '\n')
    await until(() => output.length >= 2 && output)
    child.kill()
    const tools = JSON.parse(output[1]).result.tools
    const start = tools.find(tool => tool.name === 'crew_start_ticket')
    assert.deepEqual(start.inputSchema.required,['ticket'])
    assert.match(start.description,/Project ticket policy governs plan approval/)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('HTTP endpoints are same-origin, bounded, plain text and Claude-mode only; the page and MCP exchange state and actions per project', async () => {
  const {root, workspace, state, env} = await fixture()
  const saved = {...process.env}
  let server
  try {
    Object.assign(process.env, {CREW_CLAUDE_BIN:env.CREW_CLAUDE_BIN, FAKE_LOG:env.FAKE_LOG, CREW_UI_PORT:'0'})
    const { startUi } = await import('./server.mjs')
    await writeFile(join(state, 'live.log'), '')
    server = await startUi(join(state, 'live.log'), {etendo:true, mode:'--claude'})
    const origin = new URL(await until(async () => JSON.parse(await readFile(join(state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url)).origin
    const project = await idOf(workspace)
    const good = {'Content-Type':'text/plain', Origin:origin, 'X-Crew-Request':'operator'}
    const post = (path, headers, body = 'hola') => fetch(origin + path, {method:'POST', headers, body})
    const ok = await post('/operator-chat', good)
    assert.equal(ok.status, 200, 'the project chat needs no ticket')
    const {reply, sessionId} = await ok.json()
    assert.equal(reply, 'echo:hola')
    assert.equal((await post(`/operator-chat?session=${sessionId}`, good)).status, 200)
    for (const ticket of ['ETP-1', 'ETP-9', 'ETP-3']) assert.equal((await (await post('/operator-chat?ticket=' + ticket, good)).json()).sessionId, sessionId, ticket + ' is only context')
    assert.equal((await post('/operator-chat', {...good, Origin:'http://evil.example'})).status, 403)
    assert.equal((await post('/operator-chat', {...good, 'X-Crew-Request':'x'})).status, 403)
    assert.equal((await post('/operator-chat', {...good, 'Content-Type':'application/json'})).status, 403)
    assert.equal((await post('/operator-chat?ticket=ETP-1;ls', good)).status, 400)
    assert.equal((await post('/operator-chat?x=1', good)).status, 400)
    assert.equal((await post('/operator-chat?session=11111111-2222-4333-8444-555555555555', good)).status, 404)
    assert.equal((await post('/operator-chat', good, 'x'.repeat(4001))).status, 413)
    assert.equal((await fetch(origin + '/operator-chat')).status, 404)
    const read = await (await fetch(origin + '/operator-chat', {headers:{'X-Crew-Request':'operator'}})).json()
    assert.deepEqual(read.details, {name:basename(workspace), cwd:await realpath(workspace), sessions:1}, 'details are the real workspace and one project session')
    const feed = await (await fetch(origin + '/events')).json()
    assert.deepEqual(feed.operatorReady, ['ETP-1', 'ETP-2'], 'feed lists only tickets with a safe worktree (ETP-3 is a symlink)')
    await mkdir(join(workspace, 'worktrees', 'ETP-5'))
    assert.deepEqual((await (await fetch(origin + '/events')).json()).operatorReady, ['ETP-1', 'ETP-2'], 'a directory that is not a git checkout is not ready')
    execFileSync('git', ['init', '-q'], {cwd:join(workspace, 'worktrees', 'ETP-5')})
    assert.deepEqual((await (await fetch(origin + '/events')).json()).operatorReady, ['ETP-1', 'ETP-2', 'ETP-5'], 'a new worktree becomes ready')
    await rm(join(workspace, 'worktrees', 'ETP-5'), {recursive:true})
    assert.deepEqual((await (await fetch(origin + '/events')).json()).operatorReady, ['ETP-1', 'ETP-2'], 'a vanished worktree is not ready')
    const html = await (await fetch(origin + '/')).text()
    assert.match(html, /data-operator="1" data-project="[0-9a-f]{16}"/)
    assert.ok(html.includes(`data-project="${project}"`))
    assert.ok(html.includes('function activityText') && !html.includes('__OPERATOR_CHAT__') && !/^export /m.test(html), 'chat module inlined')
    assert.doesNotMatch(html, /__DEEP_CHAT__|customElements\.define\("deep-chat"/)
    // Page -> server -> MCP, with a selected ticket that has no worktree, and on the overview.
    const page = (extra = {}) => JSON.stringify({session:'', live:true, ticket:'ETP-1', tickets:['ETP-1', 'ETP-7'], threads:[thread(uuid), thread(sessionId)], ...extra})
    assert.equal((await post('/operator-ui/state', {...good, Origin:'http://evil.example'}, page())).status, 403)
    assert.equal((await post('/operator-ui/state', good, '{nope')).status, 400)
    assert.equal((await post('/operator-ui/state', good, JSON.stringify({session:'x', live:true}))).status, 400)
    assert.equal((await post('/operator-ui/state', good, page({ticket:'a b'}))).status, 400)
    assert.equal((await post('/operator-ui/state', good, 'x'.repeat(16385))).status, 413)
    assert.equal((await post('/operator-ui/state?x=1', good, page())).status, 400)
    assert.equal((await post('/operator-ui/state', good, page({ticket:'ETP-9'}))).status, 200, 'a ticket without worktree is a valid selection')
    const published = await post('/operator-ui/state', good, page())
    assert.equal(published.status, 200)
    assert.deepEqual((await published.json()).chat, [sessionId], 'the page learns which conversations are the operator')
    const handle = createHandler({workspace, state, env, chatSession:sessionId, etendo:true})
    assert.deepEqual(payload(await call(handle, 'ui_snapshot')).threads.map(item => item.sessionId), [uuid])
    payload(await call(handle, 'ui_select_session', {session_id:uuid}))
    payload(await call(handle, 'ui_select_ticket', {ticket:'ETP-7'}))
    const consumed = await post('/operator-ui/actions', good, '')
    assert.deepEqual((await consumed.json()).actions.map(action => [action.type, action.sessionId ?? action.ticket, action.project]), [['select_session', uuid, project], ['select_ticket', 'ETP-7', project]])
    assert.deepEqual((await (await post('/operator-ui/actions', good, '')).json()).actions, [])
    assert.equal((await post('/operator-ui/actions', {...good, 'Content-Type':'application/json'}, '')).status, 403)
    await post('/operator-ui/state', good, page({ticket:'', threads:[]}))
    assert.deepEqual([payload(await call(handle, 'ui_snapshot')).selectedTicket, payload(await call(handle, 'ui_snapshot')).connected], ['', true])
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    Object.assign(process.env, saved)
    await rm(root, {recursive:true, force:true})
  }
})

test('global picker in Claude mode gives every registered project its own operator, and only Etendo gets ticket tools', async () => {
  const {root, workspace, state, env, logs} = await fixture()
  const other = join(root, 'plain')
  await mkdir(join(other, '.crew'), {recursive:true})
  const saved = {...process.env}
  let server
  try {
    Object.assign(process.env, {CREW_CLAUDE_BIN:env.CREW_CLAUDE_BIN, FAKE_LOG:env.FAKE_LOG, CREW_UI_PORT:'0'})
    const { startGlobalUi } = await import('./server.mjs')
    server = await startGlobalUi(workspace, {etendo:true, mode:'--claude'})
    const origin = 'http://127.0.0.1:' + server.address().port
    const good = {'Content-Type':'text/plain', Origin:origin, 'X-Crew-Request':'operator'}
    const base = origin + (await fetch(origin + '/', {redirect:'manual'})).headers.get('location')
    const added = await fetch(origin + '/projects', {method:'POST', headers:{Origin:origin, 'X-Crew-Request':'add-project'}, body:JSON.stringify({path:other})})
    const plain = origin + (await added.json()).url
    for (const url of [base, plain]) {
      const html = await (await fetch(url)).text()
      assert.match(html, /data-operator="1"/)
      assert.match(html, /data-global-ui/)
      const post = headers => fetch(url + 'operator-chat', {method:'POST', headers, body:'hola'})
      assert.equal((await post(good)).status, 200)
      assert.equal((await post({...good, Origin:'http://evil.example'})).status, 403)
      assert.equal((await fetch(url + 'operator-chat')).status, 404)
    }
    const calls = await lines(logs.claude)
    assert.deepEqual(calls.map(entry => entry.cwd), [await realpath(workspace), await realpath(other)], 'each project chats from its own root')
    const tools = entry => entry.argv[entry.argv.indexOf('--allowedTools') + 1]
    assert.ok(tools(calls[0]).includes('crew_start_session') && !tools(calls[1]).includes('crew_start_session'))
    const config = JSON.parse(await readFile(join(other, '.crew', 'operator-chat', 'project-chat.json'), 'utf8'))
    assert.equal(config.workspace, await realpath(other))
    assert.equal((await readProjectChat(state, workspace)).sessions.length, 1)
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

test('only the operator can update a known task and inspect its shared status', async () => {
  const {root, workspace, state, env} = await fixture()
  try {
    const project = await idOf(workspace)
    const handle = createHandler({workspace, state, env})
    const name = 'ui_set_task_status'
    const args = {session:'app-42-dev', status:'blocked'}
    await writeUiState(state, project, browserState([], {ticket:'', tickets:['app-42-dev', 'app-42-qa']}))
    for (const mode of ['readonly', 'steward']) {
      const restricted = createHandler({workspace, state, env, mode, ticket:args.session})
      assert.equal((await call(restricted, name, args)).result.isError, true)
    }
    for (const bad of [{session:'unknown'}, {session:'../app'}, {session:undefined}, {status:'invalid'}])
      assert.equal((await call(handle, name, {...args, ...bad})).result.isError, true)
    payload(await call(handle, name, args))
    const snapshot = payload(await call(handle, 'ui_snapshot'))
    assert.equal(snapshot.taskKeys[args.session], 'app-42')
    assert.equal(snapshot.taskStatuses['app-42-qa'], 'blocked')
    await mkdir(join(state, 'sessions'), {recursive:true})
    await writeFile(join(state, 'sessions', 'app-42-review.log'), '')
    payload(await call(handle, name, {session:'app-42-review', status:'unset'}))
    assert.equal(payload(await call(handle, 'ui_snapshot')).taskStatuses[args.session], 'unset')
  } finally { await rm(root, {recursive:true, force:true}) }
})


test('MCP subprocess receives only a valid explicit UI port', () => {
  const config=env=>mcpServerConfig({workspace:'/tmp/p',state:'/tmp/p/.crew',env}).mcpServers.crew.env
  assert.equal(config({CREW_UI_PORT:'55126'}).CREW_UI_PORT,'55126')
  for (const value of ['0','65536','55126x','-1','']) assert.equal(config({CREW_UI_PORT:value}).CREW_UI_PORT,undefined)
})
