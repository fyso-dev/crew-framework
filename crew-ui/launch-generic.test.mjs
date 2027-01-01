// Generic project sessions through the real MCP stdio server, the real core `crew run` and a fake Claude binary.
// Etendo (bin/crew adapter + ticket worktree) is exercised in the same server to prove its routes and safeguards are unchanged.
import assert from 'node:assert/strict'
import { waitForLaunchCleanup } from '../tests/fixtures/launch-drain.mjs'
import { execFileSync, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createHash } from 'node:crypto'
import { startGlobalUi } from './server.mjs'
import { createAdapterRegistry, etendoAdapter, genericAdapter, loadAdapters } from './launch-adapters.mjs'
import { createHandler } from './mcp-crew.mjs'
import { agentRoles, readLaunchRecord, readRegistry, workspaceId, writeLaunchRecord, writeUiState } from './operator.mjs'
import { boardScheduleGate, refreshBoardReport } from './board-operations.mjs'
import { createDispatcher, listJobs, runDue, scheduleNew } from './scheduler.mjs'
import { launchProjectSession } from './launch.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const mcpScript = join(repo, 'crew-ui', 'mcp-crew.mjs')
const sitesAdapter = join(repo, 'tests', 'fixtures', 'launch-adapter-sites.mjs')
const escapeAdapter = join(repo, 'tests', 'fixtures', 'launch-adapter-escape.mjs')
const envAdapter = join(repo, 'tests', 'fixtures', 'launch-adapter-env.mjs')
const wait = ms => new Promise(done => setTimeout(done, ms))
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {cwd, stdio:'pipe'})
async function until(read, ms = 10000) {
  for (let waited = 0; waited < ms; waited += 50) { const value = await read(); if (value?.length ?? value) return value; await wait(50) }
  throw Error('timed out')
}

// bin/crew of an Etendo project: logs, then execs the REAL crew.mjs inside the ticket worktree.
const etendoAdapterScript = `#!/usr/bin/env bash
set -euo pipefail
ticket="$1"; shift
workspace="$(cd "$(dirname "$0")/.." && pwd -P)"
printf '%s %s\\n' "$ticket" "$*" >> "$FAKE_ADAPTER_LOG"
action="\${1:-help}"; (($#)) && shift
task="$workspace/worktrees/$ticket"
[[ -d "$task" ]] || { echo 'crew: missing ticket worktree' >&2; exit 2; }
export CREW_SESSION="$ticket" CREW_AGENT="\${CREW_AGENT:-EtendoAgent}" CREW_MODEL="\${CREW_MODEL:-unknown}"
case "$action" in
  status) echo "adapter $ticket status" ;;
  run) cd "$task"; exec node "$CREW_REPO/crew.mjs" run --state-root "$workspace" --cwd "$task" "$@" ;;
  *) echo "unsupported $action" >&2; exit 2 ;;
esac
`

async function project({etendo = false, adapters = '', boardReview = false, audit = false, source, compactWindow} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'launch-generic-')))
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  execFileSync(process.execPath, [join(repo, 'crew.mjs'), 'init'], {cwd:workspace, stdio:'pipe'})
  for (const role of ['token-saver', 'reviewer']) await writeFile(join(workspace, '.crew', 'agents', role + '.md'), '# role\n')
  await mkdir(join(workspace, 'sites', '2'), {recursive:true})
  if (etendo) {
    await mkdir(join(workspace, 'bin'))
    await writeFile(join(workspace, 'bin', 'crew'), etendoAdapterScript, {mode:0o755})
    await mkdir(join(workspace, 'worktrees', 'ETP-1', 'schema-forge'), {recursive:true})
    git(join(workspace, 'worktrees', 'ETP-1'), 'init', '-q')
  }
  const fake = join(root, 'claude-bin')
  await writeFile(fake, `#!${process.execPath}
const fs = require('fs')
const log = process.env.FAKE_CLAUDE_LOG

async function review(configPath, file) {
  const {spawn} = require('node:child_process')
  const {createInterface} = require('node:readline')
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.crew
  const mcp = spawn(config.command,config.args,{env:{...process.env,...config.env},stdio:['pipe','pipe','inherit']})
  const responses = createInterface({input:mcp.stdout})[Symbol.asyncIterator]()
  let id = 0
  const rpc = async (method,params) => {
    mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params}) + '\\n')
    return JSON.parse((await responses.next()).value).result
  }
  const call = (name,args) => rpc('tools/call',{name,arguments:args})
  try {
    const tools = (await rpc('tools/list')).tools.map(tool => tool.name)
    if (configPath.endsWith('mcp-steward.json')) {
      for (let i=0;i<30;i++) {
        const status = JSON.parse((await call('crew_status',{})).content[0].text)
        if (status.audit) return fs.writeFileSync(file,JSON.stringify({tools,audit:status.audit}))
        await new Promise(done => setTimeout(done,50))
      }
      throw Error('No verified Steward audit')
    }
    fs.writeFileSync(file+'.listed','')
    const preview = await call('crew_board_snapshot',{})
    const snapshot = JSON.parse(preview.content[0].text)
    const payload = {revision:snapshot.revision, summary:'Review of live board evidence',
      changes:[{id:'PVTI_review',reason:'New open project item.'}],
      decisions:[{id:'PVTI_review',reason:'Operator should verify delivery.'}], unverified:[]}
    const denied = []
    denied.push((await call('crew_schedule_new',{})).isError)
    denied.push((await call('crew_authorize_flow_retry',{})).isError)
    denied.push((await call('crew_board_snapshot',{refresh:true})).isError)
    denied.push((await call('crew_board_snapshot',{reviewOnly:false})).isError)
    denied.push((await call('crew_board_snapshot',{sinceRevision:'e'.repeat(64)})).isError)
    denied.push((await call('crew_board_submit_review',{...payload,sessionId:config.env.CREW_MCP_REVIEW_SESSION})).isError)
    denied.push((await call('crew_board_submit_review',{...payload,revision:'f'.repeat(64)})).isError)
    const saved = await call('crew_board_submit_review',payload)
    const repeated = await call('crew_board_submit_review',payload)
    fs.writeFileSync(file, JSON.stringify({tools,snapshot,denied,saved,repeated}))
  } catch (error) {
    fs.writeFileSync(file,JSON.stringify({error:String(error)}))
  } finally { mcp.stdin.end() }
}

let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', async () => {
  fs.appendFileSync(log, JSON.stringify({argv:process.argv.slice(2), cwd:fs.realpathSync(process.cwd()), stdin:input, session:process.env.CREW_SESSION, agent:process.env.CREW_AGENT, model:process.env.CREW_MODEL,
    within:process.env.CREW_REQUIRE_CWD_WITHIN ?? null, task:process.env.CREW_TASK ?? null, stage:process.env.CREW_STAGE ?? null, compactWindow:process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? null, key:process.env.ANTHROPIC_API_KEY ?? null}) + '\\n')
  const configPath = process.argv[process.argv.indexOf('--mcp-config') + 1]
  if (process.env.FAKE_AUDIT_LOG && configPath?.endsWith('mcp-steward.json'))
    await review(configPath,process.env.FAKE_AUDIT_LOG)
  if (process.env.FAKE_BOARD_REVIEW_LOG && configPath?.includes('mcp-board-review-'))
    await review(configPath,process.env.FAKE_BOARD_REVIEW_LOG)
  while (process.env.FAKE_GATE && !fs.existsSync(process.env.FAKE_GATE + '.shutdown') && !fs.existsSync(process.env.FAKE_GATE + '.' + process.env.CREW_SESSION + '.' + (process.argv.includes('--resume') ? 'resume' : 'start'))) await new Promise(done => setTimeout(done, 25))
})
`, {mode:0o755})
  await chmod(fake, 0o755)
  const logs = {claude:join(root, 'claude.log'), adapter:join(root, 'adapter.log'), gate:join(root, 'gate'),
    ...(audit ? {audit:join(root,'audit.json')} : {}), ...(boardReview ? {review:join(root,'board-review.json')} : {})}
  const env = {...process.env, CREW_MCP_WORKSPACE:workspace, CREW_MCP_STATE:join(workspace, '.crew'), ...(etendo ? {CREW_MCP_ETENDO:'1'} : {}),
    ...(adapters ? {CREW_LAUNCH_ADAPTERS:adapters} : {}), CREW_CLAUDE_BIN:fake, CREW_REPO:repo, FAKE_CLAUDE_LOG:logs.claude, FAKE_ADAPTER_LOG:logs.adapter, FAKE_GATE:logs.gate,
    CLAUDE_CONFIG_DIR:join(root, 'claude-config'), ANTHROPIC_API_KEY:'secret',
    ...(audit ? {FAKE_AUDIT_LOG:logs.audit} : {}), ...(boardReview ? {FAKE_BOARD_REVIEW_LOG:logs.review} : {})}
  delete env.CREW_MCP_MODE
  delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  if (compactWindow) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = compactWindow
  const child = spawn(process.execPath, [mcpScript], {env,cwd:source, stdio:['pipe', 'pipe', 'inherit']})
  const pending = new Map()
  let buffer = '', next = 1
  child.stdout.on('data', chunk => {
    buffer += chunk
    for (let end; (end = buffer.indexOf('\n')) >= 0;) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); if (line) { const message = JSON.parse(line); pending.get(message.id)?.(message) } }
  })
  const rpc = (method, params = {}) => new Promise(resolveCall => { const id = next++; pending.set(id, resolveCall); child.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n') })
  await rpc('initialize', {protocolVersion:'2024-11-05'})
  const call = async (name, args = {}) => { const {result} = await rpc('tools/call', {name, arguments:args}); const body = result.content[0].text; return {error:result.isError === true, body, data:result.isError ? null : JSON.parse(body)} }
  const release = (which, session = 'crew-optimization') => writeFile(logs.gate + '.' + session + '.' + which, '')
  const stopped = new Promise(resolve => child.once('close', resolve))
  const close = async () => {
    try {
      // Release every fake worker even when an assertion interrupts the test.
      await writeFile(logs.gate + '.shutdown', '')
      await waitForLaunchCleanup(join(workspace, '.crew'))
    } finally {
      child.kill()
      await stopped
      await rm(root, {recursive:true, force:true})
    }
  }
  return {root, workspace, state:join(workspace, '.crew'), env, logs, rpc, call, release, claude:() => lines(logs.claude), close}
}

const start = (p, args) => p.call('crew_start_project_session', {session:'crew-optimization', agent:'token-saver', model:'sonnet', prompt:'optimize the tokens', ...args})
const lockPath = (p, name) => join(p.state, 'operator-chat', name + '.lock')

test('the tool maker stays discoverable without an editing session on either launch route', async () => {
  const p = await project({etendo:true})
  try {
    const profile = join(p.state, 'agents', 'tool-maker.md')
    if (!existsSync(profile)) await writeFile(profile, '# Tool maker\n')
    assert.ok((await agentRoles(p.workspace)).includes('tool-maker'))
    const tools = (await p.rpc('tools/list')).result.tools
    for (const [suffix, target] of [['project_session', {session:'crew-optimization'}], ['session', {ticket:'ETP-1'}]]) {
      for (const action of ['start', 'continue']) {
        const name = 'crew_' + action + '_' + suffix
        const roles = tools.find(tool => tool.name === name).inputSchema.properties.agent.enum
        assert.deepEqual(roles, ['reviewer', 'token-saver'])
        const args = {...target, agent:'tool-maker', model:'sonnet', prompt:'design a local filter'}
        if (action === 'continue') args.session_id = '11111111-2222-4333-8444-555555555555'
        const result = await p.call(name, args)
        assert.ok(result.error)
        assert.match(result.body, /development role/)
      }
    }
    assert.deepEqual(await p.claude(), [])
    assert.equal(existsSync(p.logs.adapter), false)
  } finally { await p.close() }
})

test('a non-Etendo project starts and continues a named session from the project root through the core crew run', async () => {
  const p = await project()
  try {
    const tools = (await p.rpc('tools/list')).result.tools
    assert.deepEqual(tools.map(tool => tool.name).slice(-3), ['crew_start_project_session', 'crew_continue_project_session', 'crew_wait_session'])
    assert.deepEqual(tools.find(tool => tool.name === 'crew_start_project_session').inputSchema.properties.agent.enum, ['reviewer', 'token-saver'])
    assert.equal(tools.some(tool => tool.name === 'crew_start_session'), false, 'ticket tools stay Etendo only')

    const started = await start(p)
    assert.equal(started.error, false, started.body)
    const {sessionId, pid} = started.data
    assert.deepEqual([started.data.cwd, started.data.adapter, started.data.session, started.data.agent], [p.workspace, 'generic', 'crew-optimization', 'token-saver'])
    const [call] = await until(p.claude)
    assert.equal(call.cwd, p.workspace, 'the session runs in the project root, no worktree')
    assert.deepEqual([call.session, call.agent, call.model, call.stdin, call.key], ['crew-optimization', 'token-saver', 'sonnet', 'optimize the tokens', null], 'subscription harness: no API key, prompt on stdin')
    assert.deepEqual(call.argv.slice(0, 5), ['-p', '--model', 'sonnet', '--permission-mode', 'acceptEdits'])
    assert.equal(call.argv[call.argv.indexOf('--session-id') + 1], sessionId)
    assert.equal(call.argv[call.argv.indexOf('--allowedTools') + 1], 'mcp__crew__crew_status')

    // Process tracking: core crew run evidence, a lock owned by this launch, the launch record and the registry.
    const evidence = await until(async () => (await lines(join(p.state, 'sessions', 'run-cwd.jsonl'))).filter(row => row.session === 'crew-optimization'))
    assert.deepEqual([evidence[0].cwd, evidence[0].requiredRoot, evidence[0].label, evidence[0].agent], [p.workspace, p.workspace, 'claude-' + sessionId.slice(0, 8), 'token-saver'])
    assert.match(await readFile(join(p.state, 'live.log'), 'utf8'), /START/)
    assert.ok(existsSync(lockPath(p, 'session-crew-optimization')), 'the generic lock has its own namespace')
    assert.equal(existsSync(lockPath(p, 'crew-optimization')), false)
    const record = await readLaunchRecord(p.state, 'crew-optimization', sessionId)
    assert.deepEqual([record.cwd, record.root, record.adapter, record.pid], [p.workspace, p.workspace, 'generic', pid])
    assert.deepEqual((await readRegistry(p.state))['crew-optimization'].dev, [sessionId])
    const status = (await p.call('crew_status', {session:'crew-optimization'})).data
    assert.deepEqual([status.running, status.task.sessionId, status.task.agent, status.resumable, status.sessions[0].placement.state], [true, sessionId, 'token-saver', [sessionId], 'inside'])

    // Ownership: a second start while it runs is refused; other names are independent.
    assert.match((await start(p)).body, /already running for this session/)
    await p.release('start')
    await until(async () => !existsSync(lockPath(p, 'session-crew-optimization')))
    assert.equal((await p.call('crew_status', {session:'crew-optimization'})).data.running, false)

    // Continue: only a session Crew started under this very name, resumed from the same root.
    const cont = (args = {}) => p.call('crew_continue_project_session', {session:'crew-optimization', agent:'token-saver', model:'sonnet', session_id:sessionId, prompt:'keep going', ...args})
    for (const bad of [{session_id:'11111111-2222-4333-8444-555555555555'}, {session_id:'not-a-uuid'}, {session:'CREW-IMPROVE'}])
      assert.equal((await cont(bad)).error, true, JSON.stringify(bad))
    assert.equal((await p.claude()).length, 1, 'refused continuations launched nothing')
    const resumed = await cont()
    assert.equal(resumed.error, false, resumed.body)
    assert.equal(resumed.data.sessionId, sessionId)
    const second = (await until(async () => { const all = await p.claude(); return all.length > 1 && all })).at(-1)
    assert.deepEqual([second.cwd, second.stdin, second.argv[second.argv.indexOf('--resume') + 1], second.argv.includes('--session-id')], [p.workspace, 'keep going', sessionId, false])
    await p.release('resume')
  } finally { await p.close() }
})

test('a session declares its task and stage: agent environment, inheritance, status, snapshot, page selection and refusals', async () => {
  const p = await project()
  const inherited = {CREW_TASK:process.env.CREW_TASK, CREW_STAGE:process.env.CREW_STAGE}
  try {
    const tools = (await p.rpc('tools/list')).result.tools
    for (const name of ['crew_start_project_session', 'crew_continue_project_session'])
      assert.deepEqual(Object.keys(tools.find(tool => tool.name === name).inputSchema.properties).slice(-2), ['task', 'stage'])
    assert.ok(tools.find(tool => tool.name === 'crew_status').inputSchema.properties.task)

    const task = 'acme/widgets#54'
    const planned = await start(p, {session:'planner', task, stage:'plan'})
    assert.equal(planned.error, false, planned.body)
    const [first] = await until(p.claude)
    assert.deepEqual([first.task, first.stage], [task, 'plan'])
    const record = await readLaunchRecord(p.state, 'planner', planned.data.sessionId)
    assert.deepEqual([record.task, record.stage], [task, 'plan'])
    await p.release('start', 'planner')
    await until(async () => !existsSync(lockPath(p, 'session-planner')))
    const coder = await start(p, {session:'coder', task, stage:'dev'})
    assert.equal(coder.error, false, coder.body)
    await until(async () => (await p.claude()).filter(item => item.session === 'coder'))

    const status = (await p.call('crew_status', {task})).data
    assert.deepEqual([status.taskRef, status.taskKey], [task, 'widgets-54'])
    assert.deepEqual(status.sessions.map(item => [item.session, item.stage, item.running, item.resumable]),
      [['planner', 'plan', false, [planned.data.sessionId]], ['coder', 'dev', true, [coder.data.sessionId]]])
    assert.deepEqual((await p.call('crew_status', {task:'widgets-54'})).data.taskRef, task)
    for (const bad of [{task:'a/nothing#1'}, {task:'other/widgets#54'}, {task, session:'coder'}])
      assert.equal((await p.call('crew_status', bad)).error, true, JSON.stringify(bad))

    const snapshot = (await p.call('ui_snapshot')).data
    assert.deepEqual(snapshot.taskRefs, {'widgets-54':task})
    assert.deepEqual(snapshot.taskStages, {planner:'plan', coder:'dev'})
    assert.deepEqual(snapshot.sessionGroups['widgets-54'], ['planner', 'coder'])
    await writeUiState(p.state, workspaceId(p.workspace), {ticket:'', tickets:['widgets-54'], session:'', live:false, at:Date.now()})
    const selected = await p.call('ui_select_ticket', {ticket:task})
    assert.equal(selected.error, false, selected.body)
    assert.equal(selected.data.queued.ticket, 'widgets-54')
    assert.equal((await p.call('ui_select_ticket', {ticket:'other/widgets#54'})).error, true)

    // Continuing without naming them inherits what was recorded; a conflict starts no process.
    const calls = (await p.claude()).length
    const conflict = await start(p, {session:'planner', task:'acme/widgets#55'})
    assert.match(conflict.body, /already belongs to task/)
    assert.equal((await p.claude()).length, calls)
    const resumed = await p.call('crew_continue_project_session', {session:'planner', agent:'token-saver', model:'sonnet', session_id:planned.data.sessionId, prompt:'go on'})
    assert.equal(resumed.error, false, resumed.body)
    const again = await until(async () => (await p.claude()).filter(item => item.session === 'planner' && item.argv.includes('--resume')))
    assert.deepEqual([again[0].task, again[0].stage], [task, 'plan'])
    await p.release('resume', 'planner')
    await p.release('start', 'coder')
  } finally {
    for (const [name, value] of Object.entries(inherited)) if (value === undefined) delete process.env[name]
    await p.close()
  }
})

test('a session without a task does not inherit the parent\'s, and Etendo projects take none', async () => {
  const saved = {CREW_TASK:process.env.CREW_TASK, CREW_STAGE:process.env.CREW_STAGE}
  Object.assign(process.env, {CREW_TASK:'a/parent#1', CREW_STAGE:'review'})
  const plain = await project()
  const etendo = await project({etendo:true})
  try {
    assert.equal((await start(plain)).error, false)
    const [call] = await until(plain.claude)
    assert.deepEqual([call.task, call.stage], [null, null])
    await plain.release('start')

    const tools = (await etendo.rpc('tools/list')).result.tools
    for (const name of ['crew_status', 'crew_start_project_session', 'crew_continue_project_session'])
      assert.equal(Object.hasOwn(tools.find(tool => tool.name === name).inputSchema.properties, 'task'), false, name)
    const refused = await start(etendo, {task:'a/app#1'})
    assert.match(refused.body, /do not accept task/)
    assert.equal((await etendo.call('crew_status', {task:'a/app#1'})).error, true)
    assert.deepEqual(await etendo.claude(), [])
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await plain.close()
    await etendo.close()
  }
})

test('an effort reaches the CLI and the launch record on start and resume', async () => {
  const p = await project()
  try {
    const {workspace,state,env} = p
    const adapters = createAdapterRegistry({etendo:false, adapters:[]})
    const launchAs = args => launchProjectSession({adapters, workspace, state, env, session:'app-3', agent:'token-saver', model:'sonnet', prompt:'x', chatIds:[], effort:'high', ...args})
    const {sessionId} = await launchAs({})
    const [first] = await until(p.claude)
    assert.deepEqual(first.argv.slice(0, 6), ['-p', '--model', 'sonnet', '--effort', 'high', '--permission-mode'])
    const record = await readLaunchRecord(state, 'app-3', sessionId)
    assert.deepEqual([record.provider, record.effort], ['claude', 'high'])
    await p.release('start','app-3')
    await until(async () => !existsSync(lockPath(p,'session-app-3')))
    await launchAs({resume:true, sessionId})
    const resumed = await until(async () => (await p.claude()).find(call => call.argv.includes('--resume')))
    assert.equal(resumed.argv[resumed.argv.indexOf('--effort') + 1], 'high')
    await p.release('resume','app-3')
    await assert.rejects(launchAs({effort:'max'}), /Invalid effort/)
  } finally { await p.close() }
})

test('one call waits for a session to end, without stopping it or holding back other calls, and only for its own name', async () => {
  const p = await project()
  try {
    const {sessionId} = (await start(p)).data
    await until(p.claude)
    const waitFor = (args = {}) => p.call('crew_wait_session', {session:'crew-optimization', session_id:sessionId, ...args})

    const expired = (await waitFor({timeout_s:1})).data
    assert.deepEqual([expired.state, expired.timedOut, expired.lastMessage], ['running', true, null])
    assert.equal((await p.call('crew_status', {session:'crew-optimization'})).data.running, true, 'the wait left it running')

    for (const bad of [{session:'CREW-IMPROVE'}, {session_id:'11111111-2222-4333-8444-555555555555'}, {session_id:'x'}, {session:undefined}, {ticket:'ETP-1'}, {session:undefined, ticket:'ETP-1'}, {timeout_s:0}, {timeout_s:601}, {timeout_s:'5'}])
      assert.equal((await waitFor(bad)).error, true, JSON.stringify(bad))

    const folder = join(p.root, 'claude-config', 'projects', p.workspace.replace(/[^a-zA-Z0-9]/g, '-'))
    await mkdir(folder, {recursive:true})
    await writeFile(join(folder, sessionId + '.jsonl'), JSON.stringify({type:'assistant', sessionId, cwd:p.workspace, timestamp:new Date().toISOString(),
      message:{id:'m1', content:[{type:'text', text:'all done'}]}}) + '\n')

    let settled = false
    const pending = waitFor({timeout_s:60}).then(result => { settled = true; return result })
    assert.equal((await p.call('crew_status', {session:'crew-optimization'})).data.running, true)
    assert.equal(settled, false, 'status answered while the wait was still pending')
    await p.release('start')
    const done = (await pending).data
    assert.deepEqual([done.state, done.timedOut, done.exitCode, done.lastMessage.text], ['completed', false, 0, 'all done'])

    // A transcript recorded in a sibling project lands in a folder that matches by prefix: its text stays private.
    const sibling = `${folder}-other`
    await mkdir(sibling, {recursive:true})
    await rm(join(folder, sessionId + '.jsonl'))
    await writeFile(join(sibling, sessionId + '.jsonl'), JSON.stringify({type:'assistant', sessionId, cwd:p.workspace + '-other', timestamp:new Date().toISOString(),
      message:{id:'m2', content:[{type:'text', text:'foreign text'}]}}) + '\n')
    const foreign = (await waitFor()).data
    assert.deepEqual([foreign.state, foreign.lastMessage], ['completed', null])
    assert.match(foreign.withheld, /inside this workspace/)

    // A newer launch that died before logging its run, right after the previous END, is not that run's success.
    const record = await readLaunchRecord(p.state, 'crew-optimization', sessionId)
    const now = new Date().toISOString()
    await writeLaunchRecord(p.state, {...record, spawnedAt:now, at:now})
    const lost = (await waitFor()).data
    assert.deepEqual([lost.state, lost.exitCode, lost.timedOut], ['failed', null, false], JSON.stringify(lost))
  } finally { await p.close() }
})

test('a wait reports a failed run, refuses a ticket of another session, and an Etendo ticket goes through its own authorization', async () => {
  const p = await project({etendo:true})
  try {
    const ticket = await p.call('crew_start_session', {ticket:'ETP-1', agent:'token-saver', model:'sonnet', prompt:'ticket work'})
    const generic = await start(p)
    await until(async () => (await p.claude()).length > 1)
    const refused = [
      await p.call('crew_wait_session', {ticket:'ETP-1', session_id:generic.data.sessionId}),
      await p.call('crew_wait_session', {session:'crew-optimization', session_id:ticket.data.sessionId}),
      await p.call('crew_wait_session', {ticket:'crew-optimization', session_id:generic.data.sessionId}),
    ]
    assert.deepEqual(refused.map(item => item.error), [true, true, true])

    const waiting = (await p.call('crew_wait_session', {ticket:'ETP-1', session_id:ticket.data.sessionId, timeout_s:1})).data
    assert.deepEqual([waiting.ticket, waiting.state, waiting.timedOut], ['ETP-1', 'running', true])

    // A launch whose process is gone without an END row is over, not running.
    const record = await readLaunchRecord(p.state, 'crew-optimization', generic.data.sessionId)
    process.kill(-record.pid, 'SIGKILL')
    const killed = (await p.call('crew_wait_session', {session:'crew-optimization', session_id:generic.data.sessionId, timeout_s:60})).data
    assert.deepEqual([killed.timedOut, ['failed', 'interrupted'].includes(killed.state)], [false, true], JSON.stringify(killed))

    await p.release('start', 'ETP-1')
    const done = (await p.call('crew_wait_session', {ticket:'ETP-1', session_id:ticket.data.sessionId, timeout_s:60})).data
    assert.deepEqual([done.state, done.timedOut, done.lastMessage], ['completed', false, null])
  } finally { await p.close() }
})

test('valid session names that match Object properties keep their own registration and lock', async () => {
  const p = await project()
  const session = 'constructor'
  try {
    const empty = await p.call('crew_status', {session})
    assert.equal(empty.error, false, empty.body)
    assert.deepEqual(empty.data.resumable, [])
    const started = await start(p, {session})
    assert.equal(started.error, false, started.body)
    await until(p.claude)
    const active = (await p.call('crew_status', {session})).data
    assert.equal(active.running, true)
    assert.deepEqual(active.resumable, [started.data.sessionId])
    assert.deepEqual((await p.call('crew_status', {session:'toString'})).data.resumable, [])
    assert.match((await start(p, {session})).body, /already running for this session/)
    assert.equal((await p.claude()).length, 1)
    await p.release('start', session)
    await until(async () => !existsSync(lockPath(p, 'session-' + session)))
    const finished = (await p.call('crew_status', {session})).data
    assert.equal(finished.running, false)
    assert.deepEqual(finished.resumable, [started.data.sessionId])
  } finally { await p.close() }
})

test('inputs are validated before anything starts: roles, names, models, and nothing from the caller changes the directory or executable', async () => {
  const p = await project()
  try {
    for (const bad of [{agent:'root'}, {agent:'../token-saver'}, {session:'../escape'}, {session:'a/b'}, {session:''}, {session:'x'.repeat(81)}, {model:'sonnet; rm -rf /'}, {prompt:''}, {prompt:'x'.repeat(4001)}])
      assert.equal((await start(p, bad)).error, true, JSON.stringify(bad))
    // Unknown arguments (a cwd, an executable, an adapter module) are never read.
    const ok = await start(p, {session:'CREW-IMPROVE', cwd:'/', program:'/bin/echo', adapter:escapeAdapter, root:'/', CREW_LAUNCH_ADAPTERS:escapeAdapter})
    assert.equal(ok.error, false, ok.body)
    const [call] = await until(p.claude)
    assert.deepEqual([call.cwd, call.session], [p.workspace, 'CREW-IMPROVE'])
    await p.release('start', 'CREW-IMPROVE')
    assert.equal((await start(p, {session:'ESC-1'})).error, false, 'without the trusted adapter installed the name is just a generic session')
    assert.equal((await p.claude()).length >= 1, true)
  } finally { await p.close() }
})

test('Etendo keeps its ticket routes and safeguards while the same server also starts a generic session from the root', async () => {
  const p = await project({etendo:true})
  try {
    const names = (await p.rpc('tools/list')).result.tools.map(tool => tool.name)
    for (const name of ['crew_start_session', 'crew_continue_session', 'crew_create_worktree', 'crew_start_project_session']) assert.ok(names.includes(name), name)
    assert.deepEqual((await p.call('crew_status')).data.launchAdapters, ['etendo', 'generic'])

    // Generic name in an Etendo project: project root through the core crew, never bin/crew and never a worktree.
    const generic = await start(p, {session:'CREW-IMPROVE'})
    assert.equal(generic.error, false, generic.body)
    const [first] = await until(p.claude)
    assert.deepEqual([first.cwd, first.session], [p.workspace, 'CREW-IMPROVE'])
    assert.deepEqual(await lines(p.logs.adapter), [], 'bin/crew was not used for a generic session')
    await p.release('start', 'CREW-IMPROVE')

    // Explicit ticket: bin/crew, ticket worktree root, ticket lock name, same safeguards.
    const ticket = await p.call('crew_start_session', {ticket:'ETP-1', agent:'token-saver', model:'sonnet', prompt:'ticket work'})
    assert.equal(ticket.error, false, ticket.body)
    const second = (await until(async () => { const all = await p.claude(); return all.length > 1 && all })).at(-1)
    assert.deepEqual([second.cwd, second.session, second.stdin], [join(p.workspace, 'worktrees', 'ETP-1'), 'ETP-1', 'ticket work'])
    assert.match((await lines(p.logs.adapter).catch(() => []))[0] ?? (await readFile(p.logs.adapter, 'utf8')), /ETP-1 run -- claude-/)
    assert.ok(existsSync(lockPath(p, 'ETP-1')))
    assert.match((await p.call('crew_start_session', {ticket:'ETP-1', agent:'token-saver', model:'sonnet', prompt:'again'})).body, /already running for this ticket/)
    const noWorktree = await p.call('crew_start_session', {ticket:'ETP-9', agent:'token-saver', model:'sonnet', prompt:'x'})
    assert.match(noWorktree.body, /ETP-9 has no worktree.*nothing was launched/s)
    // The ticket name through the generic tool goes through the Etendo adapter, so the worktree safeguard still applies.
    assert.match((await start(p, {session:'ETP-9'})).body, /no worktree|ETP-9/)
    assert.equal(existsSync(join(p.workspace, 'worktrees', 'ETP-9')), false)
    await p.release('start', 'ETP-1')
    await until(async () => !existsSync(lockPath(p, 'ETP-1')))

    // Continued-session validation is per scope: a ticket session is not resumable under a generic name, nor the reverse.
    const ticketSession = ticket.data.sessionId, genericSession = generic.data.sessionId
    const bad = [
      await p.call('crew_continue_session', {ticket:'ETP-1', agent:'token-saver', model:'sonnet', session_id:genericSession, prompt:'x'}),
      await p.call('crew_continue_project_session', {session:'CREW-IMPROVE', agent:'token-saver', model:'sonnet', session_id:ticketSession, prompt:'x'}),
      await p.call('crew_continue_project_session', {session:'ETP-1', agent:'token-saver', model:'sonnet', session_id:genericSession, prompt:'x'}),
    ]
    assert.deepEqual(bad.map(item => item.error), [true, true, true])
    assert.match(bad[0].body, /Unknown Claude session for this ticket/)
    const ok = await p.call('crew_continue_session', {ticket:'ETP-1', agent:'token-saver', model:'sonnet', session_id:ticketSession, prompt:'resume ticket'})
    assert.equal(ok.error, false, ok.body)
    const resumed = (await until(async () => { const all = await p.claude(); return all.length > 2 && all })).at(-1)
    assert.deepEqual([resumed.cwd, resumed.argv.includes('--resume')], [join(p.workspace, 'worktrees', 'ETP-1'), true])
    await p.release('resume', 'ETP-1')
  } finally { await p.close() }
})

test('a second trusted adapter plugs in through CREW_LAUNCH_ADAPTERS; adapters stay isolated and cannot leave the project', async () => {
  const p = await project({adapters:[sitesAdapter, escapeAdapter].join(':')})
  try {
    assert.deepEqual((await p.call('crew_status')).data.launchAdapters, ['sites', 'escape', 'generic'])
    const site = await start(p, {session:'SITE-2'})
    assert.equal(site.error, false, site.body)
    assert.equal(site.data.adapter, 'sites')
    const [call] = await until(p.claude)
    assert.deepEqual([call.cwd, call.session], [join(p.workspace, 'sites', '2'), 'SITE-2'])
    const siteRun = await until(async () => (await lines(join(p.state, 'sessions', 'run-cwd.jsonl'))).filter(row => row.session === 'SITE-2'))
    assert.equal(siteRun[0].requiredRoot, join(p.workspace, 'sites', '2'), 'the core guard is set to the adapter root')
    assert.ok(existsSync(lockPath(p, 'session-SITE-2')))
    assert.equal((await readLaunchRecord(p.state, 'SITE-2', site.data.sessionId)).adapter, 'sites')
    // The site adapter's validation applies to its names only; a missing site directory is refused before any process.
    const missing = await start(p, {session:'SITE-7'})
    assert.equal(missing.error, true)
    assert.equal(existsSync(lockPath(p, 'session-SITE-7')), false)
    // Other names are untouched by the extension and keep running from the root.
    const other = await start(p, {session:'crew-optimization'})
    assert.equal(other.error, false, other.body)
    const rows = await until(async () => { const all = await p.claude(); return all.length > 1 && all })
    assert.equal(rows.find(row => row.session === 'crew-optimization').cwd, p.workspace)
    // An adapter that points outside the project is refused by the core, whatever it claims.
    const escaped = await start(p, {session:'ESC-1'})
    assert.equal(escaped.error, true)
    assert.match(escaped.body, /outside the project workspace/)
    assert.equal(existsSync(lockPath(p, 'session-ESC-1')), false)
    assert.equal((await p.claude()).length, 2)
    await p.release('start', 'SITE-2'); await p.release('start')
  } finally { await p.close() }
})

test('adapter registry: reserved ids, malformed adapters, ambiguous claims, failing claims and untrusted paths are rejected', async () => {
  const good = {id:'one', claims: scope => scope === 'X-1', target: async () => ({}), resume: async () => ({}), prepare: async () => ({}), invocation: () => ({})}
  assert.equal(createAdapterRegistry({adapters:[good]}).resolve('X-1').id, 'one')
  assert.equal(createAdapterRegistry({adapters:[good]}).resolve('other').id, 'generic')
  assert.equal(createAdapterRegistry({etendo:true, adapters:[good]}).resolve('ETP-3').id, 'etendo')
  assert.equal(createAdapterRegistry({etendo:false}).resolve('ETP-3'), genericAdapter, 'without Etendo an ETP-n name is just a session name')
  assert.throws(() => createAdapterRegistry({adapters:[{...good, id:'etendo'}]}), /reserved/)
  assert.throws(() => createAdapterRegistry({adapters:[{...good, id:'generic'}]}), /reserved/)
  assert.throws(() => createAdapterRegistry({adapters:[{...good, invocation:undefined}]}), /missing invocation/)
  assert.throws(() => createAdapterRegistry({adapters:[good, good]}), /Duplicate/)
  assert.throws(() => createAdapterRegistry({adapters:[good, {...good, id:'two'}]}).resolve('X-1'), /claimed by several/)
  assert.throws(() => createAdapterRegistry({etendo:true, adapters:[{...good, id:'greedy', claims: () => true}]}).resolve('ETP-1'), /claimed by several/, 'an extension cannot silently take over Etendo tickets')
  const broken = createAdapterRegistry({adapters:[{...good, id:'broken', claims: scope => { if (scope === 'BAD') throw Error('boom'); return false }}, good]})
  assert.throws(() => broken.resolve('BAD'), /failed while checking BAD/)
  assert.equal(broken.resolve('X-1').id, 'one', 'a failing claim only affects its own scope')
  await assert.rejects(loadAdapters('relative/adapter.mjs'), /must be absolute/)
  await assert.rejects(loadAdapters('/definitely/not/here.mjs'))
  assert.deepEqual((await loadAdapters(sitesAdapter)).map(adapter => adapter.id), ['sites'])
  assert.equal(etendoAdapter.id, 'etendo')
})

test('generic and custom continuation is authorized only by Crew records for the exact scope, never by browser UI state', async () => {
  const p = await project({adapters:sitesAdapter})
  try {
    const a = await start(p, {session:'crew-optimization'})
    const b = await start(p, {session:'CREW-IMPROVE'})
    const site = await start(p, {session:'SITE-2'})
    await until(async () => { const all = await p.claude(); return all.length > 2 && all })
    for (const [name, gated] of [['crew-optimization', a], ['CREW-IMPROVE', b], ['SITE-2', site]]) await p.release('start', name)
    await until(async () => !existsSync(lockPath(p, 'session-crew-optimization')) && !existsSync(lockPath(p, 'session-CREW-IMPROVE')) && !existsSync(lockPath(p, 'session-SITE-2')))
    const fabricated = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
    // A fresh page state that claims sessions for the wrong scope: another scope's id and an id Crew never created.
    const page = (ticket, ids) => writeUiState(p.state, workspaceId(p.workspace), {ticket, tickets:[ticket], session:'', live:false, at:Date.now(),
      threads:ids.map(sessionId => ({sessionId, agent:'x', run:'1', time:'', provider:'claude'})), acks:[]})
    await page('crew-optimization', [fabricated, b.data.sessionId])
    const cont = (session, session_id) => p.call('crew_continue_project_session', {session, agent:'token-saver', model:'sonnet', session_id, prompt:'x'})
    for (const [session, id] of [['crew-optimization', fabricated], ['crew-optimization', b.data.sessionId], ['CREW-IMPROVE', a.data.sessionId], ['SITE-2', a.data.sessionId], ['crew-optimization', site.data.sessionId]]) {
      const refused = await cont(session, id)
      assert.deepEqual([refused.error, /Unknown Claude session/.test(refused.body)], [true, true], `${session} ${id}`)
    }
    assert.equal((await p.claude()).length, 3, 'nothing was launched for a wrong scope')
    // Records are required, not only the registry: a registry entry without a matching launch record is refused too.
    await rm(join(p.state, 'operator-chat', 'launches', `crew-optimization-${a.data.sessionId}.json`))
    assert.equal((await cont('crew-optimization', a.data.sessionId)).error, true)
    // The same session under its own scope still resumes, and so does the custom adapter's.
    assert.equal((await cont('CREW-IMPROVE', b.data.sessionId)).error, false)
    assert.equal((await cont('SITE-2', site.data.sessionId)).error, false)
    const resumed = await until(async () => { const all = await p.claude(); return all.length > 4 && all })
    assert.deepEqual(resumed.slice(3).map(row => row.cwd).sort(), [p.workspace, join(p.workspace, 'sites', '2')].sort())
    await p.release('resume', 'CREW-IMPROVE'); await p.release('resume', 'SITE-2')
  } finally { await p.close() }
})

test('a generic project session named like an Etendo ticket reports generic status, also from its read-only server', async () => {
  const p = await project()
  try {
    const started = await start(p, {session:'ETP-123'})
    assert.equal(started.error, false, started.body)
    assert.equal(started.data.adapter, 'generic')
    const [call] = await until(p.claude)
    assert.equal(call.cwd, p.workspace)
    assert.ok(existsSync(lockPath(p, 'session-ETP-123')) && !existsSync(lockPath(p, 'ETP-123')))
    const config = JSON.parse(await readFile(join(p.state, 'operator-chat', 'mcp-readonly-ETP-123.json'), 'utf8')).mcpServers.crew.env
    assert.deepEqual([config.CREW_MCP_MODE, config.CREW_MCP_ETENDO, config.CREW_MCP_TICKET], ['readonly', undefined, 'ETP-123'])
    // The read-only server of the launched session, configured exactly like that.
    const readonly = createHandler({workspace:p.workspace, state:p.state, ticket:'ETP-123', mode:'readonly', etendo:false, env:{...process.env, CLAUDE_CONFIG_DIR:join(p.root, 'claude-config')}})
    const status = JSON.parse((await readonly({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'crew_status', arguments:{}}})).result.content[0].text)
    assert.deepEqual([status.session, status.adapter, status.root, status.liveness, status.running, status.worktree], ['ETP-123', 'generic', p.workspace, 'alive', true, undefined])
    assert.deepEqual(status.resumable, [started.data.sessionId])
    // Etendo configured read-only servers keep the ticket status.
    const etendoStatus = await createHandler({workspace:p.workspace, state:p.state, ticket:'ETP-123', mode:'readonly', etendo:true, env:process.env})({jsonrpc:'2.0', id:2, method:'tools/call', params:{name:'crew_status', arguments:{}}})
    assert.match(etendoStatus.result.content[0].text, /worktree/)
    // And ticket tools stay closed in this non-Etendo project.
    assert.match((await p.call('crew_status', {ticket:'ETP-123'})).body, /only available in Etendo/)
    await p.release('start', 'ETP-123')
  } finally { await p.close() }
})

test('an extension cannot override the core guard, role, model or credential variables through its invocation env', async () => {
  const p = await project({adapters:envAdapter})
  try {
    const started = await start(p, {session:'ENV-1'})
    assert.equal(started.error, false, started.body)
    const [call] = await until(p.claude)
    assert.deepEqual([call.cwd, call.agent, call.model, call.key, call.session], [join(p.workspace, 'sites', '2'), 'token-saver', 'sonnet', null, 'ENV-1'])
    const [row] = await until(async () => (await lines(join(p.state, 'sessions', 'run-cwd.jsonl'))).filter(item => item.session === 'ENV-1'))
    assert.deepEqual([row.requiredRoot, row.agent, row.cwd], [join(p.workspace, 'sites', '2'), 'token-saver', join(p.workspace, 'sites', '2')])
    await p.release('start', 'ENV-1')
  } finally { await p.close() }
})

// Crew process sessions (steward-sessions.mjs): the allow list, its wider MCP and its read-only command permissions.
const stewardTools = {
  etendo:['crew_status', 'human_action_propose', 'crew_continue_session', 'crew_relocate_session', 'crew_read_session', 'crew_clear_stale_task', 'crew_schedule_current', 'crew_schedule_new', 'crew_start_project_session', 'crew_continue_project_session', 'crew_wait_session'],
  plain:['crew_status', 'human_action_propose', 'crew_schedule_current', 'crew_schedule_new', 'crew_start_project_session', 'crew_continue_project_session', 'crew_wait_session'],
}
const argAfter = (argv, flag) => argv.slice(argv.indexOf(flag) + 1)
const allowedTools = argv => argAfter(argv, '--allowedTools').slice(0, argAfter(argv, '--allowedTools').findIndex(item => item.startsWith('--')))
const setStewardNames = async (p, names) => {
  const file = join(p.state, 'config.json')
  await writeFile(file, JSON.stringify({...JSON.parse(await readFile(file, 'utf8')), stewardSessions:names}))
}

test('an allow-listed session in an Etendo project runs from the root with management tools and read-only commands, whatever the case', async () => {
  const p = await project({etendo:true})
  try {
    for (const session of ['crew-steward', 'CREW-IMPROVE']) {
      const started = await start(p, {session})
      assert.equal(started.error, false, started.body)
      assert.deepEqual([started.data.cwd, started.data.adapter, started.data.session], [p.workspace, 'generic', session])
      assert.equal(existsSync(join(p.workspace, 'worktrees', session)), false, 'no worktree')
      assert.ok(existsSync(lockPath(p, 'session-' + session)) && !existsSync(lockPath(p, session)))
    }
    const calls = await until(async () => { const all = await p.claude(); return all.length > 1 && all })
    assert.deepEqual(await lines(p.logs.adapter), [], 'bin/crew was not used')
    for (const call of calls) {
      assert.equal(call.cwd, p.workspace)
      assert.deepEqual(argAfter(call.argv, '--permission-mode')[0], 'acceptEdits')
      assert.equal(call.argv.includes('--dangerously-skip-permissions'), false)
      assert.deepEqual(allowedTools(call.argv).map(name => name.slice('mcp__crew__'.length)).sort(), [...stewardTools.etendo].sort())
      for (const forbidden of ['crew_create_worktree', 'crew_start_session', 'ui_snapshot', 'ui_select_ticket', 'ui_select_session', 'ui_set_live'])
        assert.equal(allowedTools(call.argv).includes('mcp__crew__' + forbidden), false, forbidden)
      const settings = JSON.parse(argAfter(call.argv, '--settings')[0])
      const allow = settings.permissions.allow
      for (const rule of ['git status', 'git log', 'git diff', 'git show', 'git fetch', 'git rev-list', 'git stash list', 'git ls-remote', 'git worktree list', 'gh pr view', 'gh pr diff', 'gh pr checks',
        'gh pr list', 'gh issue view', 'jira issue view', 'rtk recall', 'ls', 'cat', 'head', 'tail', 'grep', 'find']) assert.ok(allow.includes(`Bash(${rule}:*)`), rule)
      assert.equal(allow.length, 22)
      assert.equal(allow.some(rule => /git push|git reset|git -C|gh pr merge|git commit|git checkout/.test(rule)), false, 'nothing that mutates')
      assert.ok(allow.every(rule => /^Bash\([a-z -]+:\*\)$/.test(rule)))
    }
    // The MCP of the session: steward mode, ticket-aware in an Etendo project, no ticket default.
    const env = JSON.parse(await readFile(join(p.state, 'operator-chat', 'mcp-steward.json'), 'utf8')).mcpServers.crew.env
    assert.deepEqual([env.CREW_MCP_MODE, env.CREW_MCP_ETENDO, env.CREW_MCP_TICKET], ['steward', '1', undefined])
    const steward = createHandler({workspace:p.workspace, state:p.state, mode:'steward', etendo:true, env:process.env})
    const listed = (await steward({jsonrpc:'2.0', id:1, method:'tools/list'})).result.tools.map(tool => tool.name)
    assert.deepEqual([...listed].sort(), [...stewardTools.etendo].sort())
    for (const name of ['crew_create_worktree', 'crew_start_session', 'ui_set_live']) {
      const refused = await steward({jsonrpc:'2.0', id:2, method:'tools/call', params:{name, arguments:{ticket:'ETP-1', enabled:true}}})
      assert.deepEqual([refused.result.isError, refused.result.content[0].text], [true, 'Not available in steward mode'], name)
    }
    const ticketStatus = await steward({jsonrpc:'2.0', id:3, method:'tools/call', params:{name:'crew_status', arguments:{ticket:'ETP-1'}}})
    assert.equal(ticketStatus.result.isError, undefined)
    assert.match(ticketStatus.result.content[0].text, /worktree/)
    await p.release('start', 'crew-steward'); await p.release('start', 'CREW-IMPROVE')
  } finally { await p.close() }
})

test('outside Etendo a steward gets the project session tools only and its MCP does not offer ticket tools', async () => {
  const p = await project({audit:true})
  try {
    git(p.workspace,'init','-q')
    git(p.workspace,'add','.')
    git(p.workspace,'commit','-qm','Fixture')
    const sha = git(p.workspace,'rev-parse','HEAD').toString().trim()
    const started = await start(p, {session:'crew-steward'})
    assert.equal(started.error, false, started.body)
    const [call] = await until(p.claude)
    assert.deepEqual(allowedTools(call.argv).map(name => name.slice('mcp__crew__'.length)).sort(), [...stewardTools.plain].sort())
    assert.equal(JSON.parse(await readFile(join(p.state, 'operator-chat', 'mcp-steward.json'), 'utf8')).mcpServers.crew.env.CREW_MCP_ETENDO, undefined)
    const steward = createHandler({workspace:p.workspace, state:p.state, mode:'steward', etendo:false, env:process.env})
    assert.deepEqual((await steward({jsonrpc:'2.0', id:1, method:'tools/list'})).result.tools.map(tool => tool.name).sort(), [...stewardTools.plain].sort())
    const response = (await steward({id:2,method:'tools/call',params:{name:'crew_status',arguments:{}}})).result
    assert.equal(JSON.parse(response.content[0].text).audit,undefined,'an unverified requester cannot claim Steward mode')
    const {audit,tools} = JSON.parse(await until(() => readFile(p.logs.audit,'utf8').catch(() => '')))
    assert.deepEqual(tools.sort(),[...stewardTools.plain].sort())
    assert.equal(audit.lastAttempt.state,'clean')
    assert.deepEqual(audit.snapshot,{clean:true,sha})
    assert.equal(audit.rows.length,9)
    assert.deepEqual(audit.proposals,[])
    assert.equal(git(p.workspace,'status','--porcelain').toString(),'')
    await p.release('start', 'crew-steward')
  } finally { await p.close() }
})

test('the Steward launcher checks a pinned external checkout without changing the agent root or grants', async t => {
  const source = await realpath(await mkdtemp(join(tmpdir(),'audit-launch-')))
  t.after(() => rm(source, {recursive:true,force:true}))
  git(source,'init','-q')
  const guide = join(source,'AGENTS.md')
  await writeFile(guide,'Use a local fixture.')
  git(source,'add','.')
  git(source,'commit','-qm','Source')
  const sha = git(source,'rev-parse','HEAD').toString().trim()
  const p = await project({audit:true,source})
  t.after(() => p.close())
  const path = join(p.state,'config.json')
  const config = JSON.parse(await readFile(path,'utf8'))
  const digest = value => createHash('sha256').update(value).digest('hex')
  config.audit = {binding:{workspace:digest(source),state:digest(p.workspace),sha}}
  await writeFile(path,JSON.stringify(config))
  const inspect = async session => {
    const result = await start(p,{session})
    assert.equal(result.error,false,result.body)
    assert.equal(result.data.cwd,p.workspace)
    const {audit,tools,error} = JSON.parse(await until(() => readFile(p.logs.audit,'utf8').catch(() => '')))
    assert.equal(error,undefined,error)
    assert.deepEqual(tools.sort(),[...stewardTools.plain].sort())
    const call = (await p.claude()).find(c => c.session === session)
    assert.equal(call.cwd,p.workspace)
    assert.equal(call.key,null)
    assert.deepEqual(allowedTools(call.argv).map(name => name.slice('mcp__crew__'.length)).sort(),tools)
    await p.release('start',session)
    await until(() => !existsSync(lockPath(p,'session-'+session)))
    await rm(p.logs.audit)
    return audit
  }
  const clean = await inspect('crew-steward')
  assert.equal(clean.layout,'separate')
  assert.equal(clean.lastAttempt.state,'clean')
  assert.equal(clean.rows.length,9)
  assert.deepEqual(clean.snapshot,{clean:true,sha})
  assert.deepEqual(clean.proposals,[])
  const history = join(p.state,'optimization','steward-audit.json')
  const prior = await readFile(history)
  await writeFile(guide,'DO_NOT_PUBLISH')
  const dirty = await inspect('crew-improve')
  assert.equal(dirty.lastAttempt.state,'dirty')
  assert.equal(dirty.lastAttempt.sha,sha)
  assert.equal(dirty.checkedAt,clean.checkedAt)
  assert.equal(dirty.localChanges,'unchecked')
  assert.deepEqual(await readFile(history),prior)
  assert.equal(await readFile(path,'utf8'),JSON.stringify(config))
  assert.equal(existsSync(join(source,'.crew')),false)
  assert.equal(await readFile(guide,'utf8'),'DO_NOT_PUBLISH')
  assert.doesNotMatch(JSON.stringify(dirty),/DO_NOT_PUBLISH|audit-launch-|launch-generic-/)
})

test('a launch in a private Crew home without a source pin saves only a bounded diagnostic', async t => {
  const p = await project({audit:true})
  t.after(() => p.close())
  const path = join(p.state,'config.json')
  const before = await readFile(path)
  const started = await start(p,{session:'crew-steward'})
  assert.equal(started.error,false,started.body)
  const {audit,tools,error} = JSON.parse(await until(() => readFile(p.logs.audit,'utf8').catch(() => '')))
  assert.equal(error,undefined,error)
  assert.deepEqual(tools.sort(),[...stewardTools.plain].sort())
  assert.equal(audit.layout,'unbound')
  assert.equal(audit.lastAttempt.state,'unsupported')
  assert.equal(audit.lastAttempt.reason,'binding-required')
  assert.equal(audit.lastAttempt.sha,null)
  assert.equal(audit.proposals,undefined)
  assert.equal(audit.snapshot,undefined)
  assert.equal(existsSync(join(p.state,'optimization','steward-audit.json')),false)
  const attempt = await readFile(join(p.state,'optimization','steward-audit-attempt.json'),'utf8')
  assert.ok(attempt.length < 1024 && !attempt.includes(p.root))
  assert.deepEqual(await readFile(path),before)
  await p.release('start','crew-steward')
})

test('a session that is not allow-listed keeps only the status, proposal (human_action_propose) and schedule tools, the read-only MCP and no extra settings', async () => {
  const p = await project({etendo:true})
  try {
    const generic = await start(p, {session:'crew-optimization'})
    assert.equal(generic.error, false, generic.body)
    const ticket = await p.call('crew_start_session', {ticket:'ETP-1', agent:'token-saver', model:'sonnet', prompt:'ticket work'})
    assert.equal(ticket.error, false, ticket.body)
    const calls = await until(async () => { const all = await p.claude(); return all.length > 1 && all })
    for (const call of calls) {
      assert.deepEqual(allowedTools(call.argv), ['mcp__crew__crew_status', 'mcp__crew__human_action_propose', 'mcp__crew__crew_schedule_current', 'mcp__crew__crew_schedule_new'])
      assert.equal(call.argv.includes('--settings'), false)
      assert.match(argAfter(call.argv, '--append-system-prompt')[0], /human_action_propose only queues a request for the project owner\. It grants nothing, runs nothing and never counts as done/)
    }
    assert.equal(JSON.parse(await readFile(join(p.state, 'operator-chat', 'mcp-readonly-crew-optimization.json'), 'utf8')).mcpServers.crew.env.CREW_MCP_MODE, 'readonly')
    assert.equal(existsSync(join(p.state, 'operator-chat', 'mcp-steward.json')), false)
    // Etendo ticket launches still go through bin/crew and the worktree.
    assert.deepEqual(calls.find(call => call.session === 'ETP-1').cwd, join(p.workspace, 'worktrees', 'ETP-1'))
    await p.release('start', 'crew-optimization'); await p.release('start', 'ETP-1')
  } finally { await p.close() }
})

test('stewardSessions in .crew/config.json replaces the default list, wins over an adapter that claims the name, and ignores unusable entries', async () => {
  const p = await project({adapters:sitesAdapter})
  try {
    // SITE-2 is claimed by the sites adapter (runs from sites/2) until it is allow-listed.
    const before = await start(p, {session:'SITE-2'})
    assert.equal(before.data.adapter, 'sites')
    await p.release('start', 'SITE-2')
    await until(async () => !existsSync(lockPath(p, 'session-SITE-2')))
    await setStewardNames(p, ['site-2', 'ops-steward', 'bad name', 'ETP-5', 7, null])
    const named = await start(p, {session:'SITE-2'})
    assert.equal(named.error, false, named.body)
    assert.equal(named.data.adapter, 'generic')
    assert.equal(named.data.cwd, p.workspace, 'the allow list wins over a claiming adapter, case-insensitively')
    const extra = await start(p, {session:'ops-steward'})
    assert.equal(extra.error, false, extra.body)
    // The default names are gone once the list is replaced.
    const dropped = await start(p, {session:'crew-steward'})
    assert.equal(dropped.error, false, dropped.body)
    const calls = await until(async () => { const all = await p.claude(); return all.length > 3 && all })
    const settingsOf = session => calls.filter(call => call.session === session).map(call => call.argv.includes('--settings'))
    assert.deepEqual([settingsOf('SITE-2'), settingsOf('ops-steward'), settingsOf('crew-steward')], [[false, true], [true], [false]])
    for (const session of ['SITE-2', 'ops-steward', 'crew-steward']) await p.release('start', session)
    // An empty list switches the exception off.
    await until(async () => !existsSync(lockPath(p, 'session-ops-steward')))
    await setStewardNames(p, [])
    assert.equal((await start(p, {session:'ops-steward'})).error, false)
    const last = (await until(async () => { const all = await p.claude(); return all.length > 4 && all })).at(-1)
    assert.equal(last.argv.includes('--settings'), false)
    await p.release('start', 'ops-steward')
  } finally { await p.close() }
})

test('a board-gated review gets the previous dispatched revision across intervening manual refreshes', async () => {
  const p = await project()
  try {
    const {workspace,state,env} = p
    const start = Date.parse('2030-03-12T08:00:00Z')
    const day = 24 * 60 * 60 * 1000
    const session = 'board-review'
    const prompt = 'Report the board progress.'
    const config = {owner:'example', number:3, assignee:'owner'}
    await writeFile(join(state,'board-monitor.json'),JSON.stringify(config))
    await p.release('start',session)
    const dispatch = createDispatcher({workspace,state,env})
    const job = await scheduleNew({workspace,state,session,agent:'reviewer',model:'sonnet',prompt,
      at:new Date(start).toISOString(),now:start-60_000,
      recurrence:{frequency:'daily',until:new Date(start+3*day).toISOString().slice(0,10)},onlyIfBoardChanged:true})
    const row = (id,title) => ({id,title,type:'Issue',state:'OPEN',status:'Open',repo:'example/repo',assignees:['owner']})
    let items = [row('PVTI_first','First issue')]
    let now = start
    const fetchItems = async () => items
    const gate = args => boardScheduleGate({...args,fetchItems,now})
    const run = () => runDue({workspace,state,dispatch,boardGate:gate,now:() => now})
    const pending = async () => (await listJobs(state)).find(entry => entry.id === job.id && entry.status === 'pending')

    await run()
    const [initial] = await until(p.claude)
    const initialPrompt = argAfter(initial.argv,'--append-system-prompt')[0]
    assert.match(initialPrompt,/Read the current scope from cache with crew_board_snapshot/)
    assert.ok(initialPrompt.includes(JSON.stringify({reviewOnly:true})))
    assert.doesNotMatch(initialPrompt,/sinceRevision/)
    assert.equal(initial.stdin,prompt)
    const firstRevision = (await pending()).boardRevision
    assert.match(firstRevision,/^[a-f0-9]{64}$/)
    assert.ok(initialPrompt.includes('equals ' + firstRevision))
    await waitForLaunchCleanup(state)

    items = [row('PVTI_first','UNTRUSTED ISSUE TITLE')]
    await refreshBoardReport({workspace,state,fetchItems,now:start+120_000})
    items = [...items,row('PVTI_second','Second issue')]
    const latest = await refreshBoardReport({workspace,state,fetchItems,now:start+240_000})
    now += day
    await run()
    const calls = await until(async () => { const all = await p.claude(); return all.length === 2 && all })
    const second = calls[1]
    const instructions = argAfter(second.argv,'--append-system-prompt')[0]
    assert.ok(instructions.includes(JSON.stringify({changesOnly:true,sinceRevision:firstRevision,reviewOnly:true})))
    assert.ok(instructions.includes('Follow nextCursor'))
    assert.ok(instructions.includes('equals ' + latest.revision))
    assert.ok(instructions.includes('On a mismatch, report both revisions and stop the review.'))
    assert.doesNotMatch(instructions,/UNTRUSTED ISSUE TITLE/)
    assert.equal(second.stdin,prompt)
    assert.ok(allowedTools(second.argv).includes('mcp__crew__crew_board_snapshot'))
    assert.equal((await pending()).boardRevision,latest.revision)

    const noChanges = await p.call('crew_board_snapshot',{changesOnly:true})
    assert.deepEqual(noChanges.data.items,[])
    const scoped = await p.call('crew_board_snapshot',{changesOnly:true,sinceRevision:firstRevision})
    assert.equal(scoped.data.comparison,'revision')
    assert.deepEqual(scoped.data.items.map(item => [item.id,item.change]),
      [['PVTI_first','changed'],['PVTI_second','added']])

    items = [...items,row('PVTI_after','Refreshed after dispatch')]
    const moved = await refreshBoardReport({workspace,state,fetchItems,now:now+120_000})
    const afterDispatch = await p.call('crew_board_snapshot',{changesOnly:true,sinceRevision:firstRevision,reviewOnly:true})
    assert.equal(afterDispatch.data.revision,moved.revision)
    assert.notEqual(moved.revision,latest.revision)
    assert.equal(instructions.includes(moved.revision),false)
    assert.equal((await pending()).boardRevision,latest.revision)

    const regular = await p.call('crew_start_project_session',{session:'ordinary',agent:'reviewer',model:'sonnet',prompt})
    assert.equal(regular.error,false,regular.body)
    const ordinary = await until(async () => (await p.claude()).find(call => call.session === 'ordinary'))
    assert.doesNotMatch(argAfter(ordinary.argv,'--append-system-prompt')[0],/sinceRevision|Read the current scope from cache/)
    await p.release('start','ordinary')

  } finally { await p.close() }
})

test('verified scheduled board PM submits one advisory via its own MCP even when receipt arrives after startup', async () => {
  const p = await project({boardReview:true})
  let server
  const priorUiPort = process.env.CREW_UI_PORT
  try {
    const {workspace,state,env} = p
    const startAt = Date.parse('2030-03-12T08:00:00Z')
    const session = 'board-review'
    await writeFile(join(state,'agents','board-pm.md'),'# Board PM\n')
    // The isolated reviewer is not a flow stage: the project's command list never reaches it.
    await writeFile(join(state,'workflow.json'),JSON.stringify({flowPolicy:{agentCommands:['node --test']}}))
    await writeFile(join(state,'board-monitor.json'),JSON.stringify({owner:'example',number:3,assignee:'owner'}))
    const job = await scheduleNew({workspace,state,session,agent:'board-pm',model:'sonnet',prompt:'Review the board.',
      at:new Date(startAt).toISOString(),now:startAt-500,onlyIfBoardChanged:true})
    const fetchItems = async () => [{
      id:'PVTI_review',number:1,repo:'example/repo',title:'Review fixture',state:'OPEN',type:'Issue',status:'Open',
      assignees:['owner'],url:'https://github.com/example/repo/issues/1',lastActivityAt:new Date(startAt).toISOString(),prs:[],
    }]
    const actual = createDispatcher({workspace,state,env})
    await runDue({workspace,state,now:() => startAt,
      boardGate:options => boardScheduleGate({...options,fetchItems,now:startAt}), dispatch:async occurrence => {
        const launched = await actual(occurrence)
        await until(() => existsSync(p.logs.review+'.listed'))
        assert.equal(existsSync(join(state,'scheduler','done',job.id+'.json')),false)
        await wait(120)
        return launched
      }})
    const evidence = JSON.parse(await until(() => readFile(p.logs.review,'utf8').catch(() => '')))
    assert.equal(evidence.error,undefined,evidence.error)
    assert.deepEqual(evidence.tools,['crew_board_snapshot','crew_board_submit_review','human_action_propose'])
    assert.deepEqual(evidence.denied,[true,true,true,true,true,true,true])
    assert.equal(evidence.saved.isError,undefined,evidence.saved.content[0].text)
    const review = JSON.parse(evidence.saved.content[0].text)
    assert.deepEqual(JSON.parse(evidence.repeated.content[0].text),review)
    assert.equal(review.revision,evidence.snapshot.revision)
    assert.equal(evidence.snapshot.comparison,'baseline-unavailable')
    assert.equal(review.jobId,job.id)
    assert.equal(review.agent,'board-pm')
    const [claude] = await p.claude()
    assert.equal(argAfter(claude.argv,'--tools')[0],'')
    assert.equal(claude.argv.includes('--disallowedTools'),false)
    assert.equal(claude.argv.includes('--strict-mcp-config'),true)
    assert.deepEqual(allowedTools(claude.argv),['mcp__crew__crew_board_snapshot','mcp__crew__crew_board_submit_review','mcp__crew__human_action_propose'])
    assert.match(argAfter(claude.argv,'--append-system-prompt')[0],/Submit the advisory with crew_board_submit_review once/)
    assert.equal(claude.stdin,'Review the board.')

    const ordinary = await p.call('crew_board_submit_review',review)
    assert.equal(ordinary.error,true)
    const manual = await p.call('crew_start_project_session',{session:'manual-pm',agent:'board-pm',model:'sonnet',prompt:'Read board'})
    assert.equal(manual.error,false,manual.body)
    const manualClaude = await until(async () => (await p.claude()).find(call => call.session === 'manual-pm'))
    assert.equal(allowedTools(manualClaude.argv).includes('mcp__crew__crew_board_submit_review'),false)
    await p.release('start','manual-pm')
    const path = argAfter(claude.argv,'--mcp-config')[0]
    const config = JSON.parse(await readFile(path,'utf8')).mcpServers.crew
    const outside = execFileSync(config.command,config.args,{encoding:'utf8',env:{...env,...config.env},
      input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n'+
        JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'crew_board_submit_review',arguments:review}})+'\n'})
    const [hidden,refused] = outside.trim().split('\n').map(line => JSON.parse(line).result)
    assert.deepEqual(hidden.tools,[])
    assert.equal(refused.isError,true)
    assert.match(refused.content[0].text,/verified scheduled board review/)

    process.env.CREW_UI_PORT = '0'
    server = await startGlobalUi(workspace,{dev:true})
    const projectId = createHash('sha256').update(workspace).digest('hex').slice(0,16)
    const response = await fetch(`http://127.0.0.1:${server.address().port}/projects/${projectId}/board-report`)
    assert.equal(response.status,200)
    const report = await response.json()
    assert.deepEqual(report.review,review)
    assert.equal(report.items[0].decision,null)
    await p.release('start',session)
    await waitForLaunchCleanup(state)
    const resume = await p.call('crew_continue_project_session',{
      session,session_id:review.sessionId,agent:'board-pm',model:'sonnet',prompt:'Resume'
    })
    assert.equal(resume.error,true)
    assert.match(resume.body,/Schedule a new conversation/)

    const at = startAt + 60_000
    const roleChanged = await scheduleNew({workspace,state,session:'role-changed',agent:'board-pm',model:'sonnet',
      prompt:'Review the board.',at:new Date(at).toISOString(),now:at-500,onlyIfBoardChanged:true})
    await runDue({workspace,state,now:() => at,dispatch:actual, boardGate:async options => {
      const gate = await boardScheduleGate({...options,fetchItems,now:at})
      assert.equal(gate.reviewAgent,'board-pm')
      await writeFile(join(state,'board-monitor.json'),JSON.stringify({
        owner:'example',number:3,assignee:'owner',reviewAgent:'reviewer'
      }))
      return gate
    }})
    const failed = (await listJobs(state)).find(item => item.id === roleChanged.id)
    assert.equal(failed.status,'failed')
    assert.match(failed.error,/Board review role changed/)
    assert.equal(failed.boardRevision,undefined)
    assert.equal((await p.claude()).some(call => call.session === 'role-changed'),false)
  } finally {
    await server?.drain()
    if (priorUiPort === undefined) delete process.env.CREW_UI_PORT
    else process.env.CREW_UI_PORT = priorUiPort
    await p.close()
  }
})

test('token limits set the compaction window and command output size of new and resumed Claude sessions', async () => {
  const p = await project()
  try {
    const limits = value => writeFile(join(p.state,'workflow.json'),JSON.stringify({limits:value}))
    const launched = (session, resume = false) => until(async () => (await p.claude()).find(call => call.session === session && call.argv.includes('--resume') === resume))
    const settings = call => call.argv.flatMap((item,index) => item === '--settings' ? [JSON.parse(call.argv[index + 1])] : [])
    const run = async session => {
      const started = await start(p,{session})
      assert.equal(started.error,false,started.body)
      return {sessionId:started.data.sessionId, call:await launched(session)}
    }
    const before = await run('plain')
    assert.deepEqual([before.call.compactWindow,settings(before.call)],[null,[]],'no limits, no change')
    await p.release('start','plain')
    await until(async () => !existsSync(lockPath(p,'session-plain')))

    await limits({sessionInputTokens:200000,commandOutputChars:8000})
    const {call} = await run('capped')
    assert.deepEqual([call.compactWindow,settings(call)],['180000',[{bashOutputMaxChars:8000}]])
    const steward = (await run('crew-steward')).call
    assert.equal(steward.compactWindow,'180000')
    assert.equal(settings(steward).length,1)
    assert.equal(settings(steward)[0].bashOutputMaxChars,8000)
    assert.equal(settings(steward)[0].permissions.allow.length,22,'the steward keeps its permissions')

    const resumed = await p.call('crew_continue_project_session',{session:'plain',agent:'token-saver',model:'sonnet',session_id:before.sessionId,prompt:'go on'})
    assert.equal(resumed.error,false,resumed.body)
    const again = await launched('plain',true)
    assert.deepEqual([again.compactWindow,settings(again)],['180000',[{bashOutputMaxChars:8000}]])

    await limits({commandOutputChars:1})
    assert.equal((await start(p,{session:'broken'})).error,true,'an invalid limit starts nothing, like any invalid setting')
  } finally { await p.close() }
})

test('a compaction window from the environment is kept', async () => {
  const p = await project({compactWindow:'150000'})
  try {
    await writeFile(join(p.state,'workflow.json'),JSON.stringify({limits:{sessionInputTokens:800000}}))
    assert.equal((await start(p)).error,false)
    const [call] = await until(p.claude)
    assert.equal(call.compactWindow,'150000')
  } finally { await p.close() }
})

test('a session reads its own task with the declared commands, also when resumed', async () => {
  const p = await project()
  try {
    const launched = (session, resume) => until(async () => (await p.claude()).find(call => call.session === session && call.argv.includes('--resume') === resume))
    const rules = call => allowedTools(call.argv).filter(rule => rule.startsWith('Bash('))
    const run = async session => {
      const started = await start(p,{session})
      assert.equal(started.error,false,started.body)
      return {sessionId:started.data.sessionId, call:await launched(session,false)}
    }
    const before = await run('app-7')
    assert.deepEqual([rules(before.call),before.call.argv.includes('--disallowedTools')],[[],false],'no setting, no change')
    await p.release('start','app-7')
    await until(async () => !existsSync(lockPath(p,'session-app-7')))

    await writeFile(join(p.state,'workflow.json'),JSON.stringify({taskCommands:['tracker show {task}']}))
    for (const [session,key] of [['app-42','app-42'],['ABC-7-qa','ABC-7']]) {
      const {call} = await run(session)
      assert.deepEqual(rules(call),['Bash(tracker show ' + key + ':*)'])
      assert.ok(call.argv.includes('--disallowedTools'),'the file tools cannot widen the list')
      await p.release('start',session)
    }
    assert.deepEqual(rules((await run('notes')).call),[],'a name without a task key gets nothing')

    const resumed = await p.call('crew_continue_project_session',{session:'app-7',agent:'token-saver',model:'sonnet',session_id:before.sessionId,prompt:'go on'})
    assert.equal(resumed.error,false,resumed.body)
    assert.deepEqual(rules(await launched('app-7',true)),['Bash(tracker show app-7:*)'])

    await writeFile(join(p.state,'workflow.json'),JSON.stringify({taskCommands:['tracker show all']}))
    assert.equal((await start(p,{session:'app-9'})).error,true,'an invalid setting starts nothing')
  } finally { await p.close() }
})
