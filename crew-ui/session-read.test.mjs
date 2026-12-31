// crew_read_session and the lastState/lastError of crew_status: authorization, lifecycle classification, bounds, redaction.
// The server is exercised over its real stdio protocol; state and transcripts are written as Crew and Claude write them.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { mcpScript, recordSession, writeLaunchRecord } from './operator.mjs'
import { startHeartbeat } from '../tools/run-liveness.mjs'

const id = n => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`
const exec = n => `${String(n).padStart(8, '0')}-eeee-4fff-8000-111111111111`
const at = minute => `2026-03-01T10:${String(minute).padStart(2, '0')}:00.000Z`

async function fixture({worktree = true} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-read-session-')))
  const workspace = join(root, 'ws')
  const state = join(workspace, '.crew')
  const claude = join(root, 'claude'), codex = join(root,'codex')
  await mkdir(join(state, 'sessions'), {recursive:true, mode:0o700})
  await mkdir(join(claude, 'projects'), {recursive:true})
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  await writeFile(join(workspace, '.crew', 'agents', 'qa.md'), 'qa')
  if (worktree) {
    const code = join(workspace, 'worktrees', 'ETP-1', 'schema-forge')
    await mkdir(code, {recursive:true})
    execFileSync('git', ['init', '-q'], {cwd:code})
  }
  const child = spawn(process.execPath, [mcpScript], {env:{...process.env, CREW_MCP_WORKSPACE:workspace, CREW_MCP_STATE:state, CREW_MCP_ETENDO:'1', CLAUDE_CONFIG_DIR:claude, CODEX_HOME:codex}})
  const pending = new Map()
  let buffer = ''
  child.stdout.on('data', chunk => {
    buffer += chunk
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, newline))
      buffer = buffer.slice(newline + 1)
      pending.get(message.id)?.(message)
    }
  })
  let next = 1
  const rpc = (method, params = {}) => new Promise(done => { const n = next++; pending.set(n, done); child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:n, method, params}) + '\n') })
  const call = async (name, args = {}) => {
    const response = (await rpc('tools/call', {name, arguments:args})).result
    const body = response.content[0].text
    return {error:response.isError === true, raw:body, data:(() => { try { return JSON.parse(body) } catch { return null } })()}
  }
  const folder = join(claude, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-') + '-worktrees-ETP-1-schema-forge')
  return {root, workspace, state, claude, codex, folder, call, rpc, child, code:join(workspace, 'worktrees', 'ETP-1', 'schema-forge'),
    close: async () => { child.kill(); await rm(root, {recursive:true, force:true, maxRetries:10, retryDelay:100}) }}
}

const row = (type, sessionId, minute, cwd, message, extra = {}) => ({type, sessionId, timestamp:at(minute), cwd, message, ...extra})
async function transcript(f, sessionId, rows, folder = f.folder) {
  await mkdir(folder, {recursive:true})
  await writeFile(join(folder, sessionId + '.jsonl'), rows.map(item => JSON.stringify(item)).join('\n') + '\n')
}
const conversation = (f, sessionId, count = 3) => Array.from({length:count * 2}, (_, i) => i % 2 === 0
  ? row('user', sessionId, i, f.code, {role:'user', content:`question ${i / 2}`})
  : row('assistant', sessionId, i, f.code, {id:`m${i}`, model:'claude-opus-x', role:'assistant', content:[{type:'text', text:`answer ${(i - 1) / 2}`}]}))
const label = sessionId => 'claude-' + sessionId.slice(0, 8)
const logLines = (ticket, runs) => runs.flatMap(({n, sessionId, agent = 'qa', start, end, exit, run = ''}) => [
  `${at(start)}  ${ticket}  requested_by=${agent}  ${label(sessionId)}${run}  START executor=process model=opus execution=${exec(n)}`,
  ...(end === undefined ? [] : [`${at(end)}  ${ticket}  requested_by=${agent}  ${label(sessionId)}${run}  ${exit === 0 ? 'END' : 'FAIL'} exit=${exit} 1000ms executor=process model=opus execution=${exec(n)}`])]).join('\n') + '\n'
const writeLog = (f, ticket, runs) => writeFile(join(f.state, 'sessions', ticket + '.log'), logLines(ticket, runs))
const register = (f, ticket, sessionId) => recordSession(f.state, ticket, 'dev', sessionId)

async function listing(path) {
  const out = []
  for (const entry of await readdir(path, {withFileTypes:true}).catch(() => [])) {
    const full = join(path, entry.name)
    out.push(entry.isDirectory() ? await listing(full) : [full, (await stat(full)).mtimeMs, (await stat(full)).size])
  }
  return out.flat()
}

test('reads an authorized session over stdio: metadata, final messages, no tools unless asked, and mutates nothing', async () => {
  const f = await fixture()
  try {
    const s = id(1)
    await register(f, 'ETP-1', s)
    await writeLaunchRecord(f.state, {ticket:'ETP-1', sessionId:s, pid:1, started:null, cwd:f.code, worktree:join(f.workspace, 'worktrees', 'ETP-1'), agent:'qa', model:'opus', label:label(s), at:at(0)})
    await writeLog(f, 'ETP-1', [{n:1, sessionId:s, start:0, end:9, exit:0}, {n:2, sessionId:s, start:20, end:21, exit:0}])
    await transcript(f, s, [...conversation(f, s, 5),
      row('assistant', s, 7, f.code, {id:'t1', model:'claude-opus-x', role:'assistant', content:[{type:'tool_use', id:'tu1', name:'Bash', input:{command:'curl -H "Authorization: Bearer abcdefghijklmnop1234" https://x', description:'call'}}]}),
      row('user', s, 8, f.code, {role:'user', content:[{type:'tool_result', tool_use_id:'tu1', content:'password=hunter2 ok'}]}, {toolUseResult:{}})])
    const before = await listing(f.workspace)
    const plain = (await f.call('crew_read_session', {ticket:'ETP-1', session_id:s, tail:4})).data
    assert.equal(plain.agent, 'qa')
    assert.equal(plain.model, 'claude-opus-x')
    assert.equal(plain.cwd.actual, f.code)
    assert.equal(plain.cwd.placement.state, 'inside')
    assert.equal(plain.runCount, 2)
    assert.deepEqual([plain.lifecycle.state, plain.lifecycle.exitCode], ['completed', 0])
    assert.deepEqual(plain.messages.map(m => m.text), ['question 3', 'answer 3', 'question 4', 'answer 4'])
    assert.ok(plain.membership.evidence.includes('registry'))
    assert.equal('tools' in plain, false, 'tool calls are opt-in')
    const withTools = (await f.call('crew_read_session', {ticket:'ETP-1', session_id:s, tail:20, include_tools:true})).data
    assert.equal(withTools.tools.length, 1)
    const dumped = JSON.stringify(withTools)
    assert.ok(!dumped.includes('hunter2') && !dumped.includes('abcdefghijklmnop1234'), 'secrets are redacted')
    assert.deepEqual(await listing(f.workspace), before, 'reading changes no file or timestamp')
  } finally { await f.close() }
})

test('reads the verified Factory wrapper and native Codex sessions from an archived ticket flow', async () => {
  const f = await fixture()
  try {
    const ticket = 'ETP-1', taskRoot = join(f.workspace,'worktrees',ticket)
    execFileSync('git',['init','-q'],{cwd:taskRoot})
    const wrapper = id(41), job = id(42), native = id(43), foreign = id(44), stopped = id(45), stoppedJob = id(46)
    const request = 'flow-' + createHash('sha256').update(ticket).digest('hex').slice(0,8) + '-' + job
    const archive = join(f.state,'flows','discarded')
    await mkdir(archive,{recursive:true})
    await writeFile(join(archive,ticket + '-' + id(47) + '.json'),JSON.stringify({
      task:ticket,adapter:'etendo',factoryRepository:'schema-forge',steps:[{engine:'factory'}],
      timeline:[
        {step:1,jobId:job,sessionId:wrapper,event:'running'},
        {step:1,jobId:stoppedJob,sessionId:stopped,event:'blocked',reason:'Stage did not dispatch'},
      ],
    }))
    const requestFolder = join(f.code,'.git','crew-requests',request)
    const journal = join(f.code,'.git','crew-runs')
    await mkdir(requestFolder,{recursive:true})
    await mkdir(journal,{recursive:true})
    await writeFile(join(requestFolder,'state.json'),JSON.stringify({id:request,phase:'paused',reason:'check-exhausted'}))
    const cwd = join(f.root,'factory-checkout')
    await writeFile(join(journal,request + '.jsonl'),[
      {id:request,type:'attempt',attempt:2,time:at(1)},
      {id:request,type:'agent-session',sessionId:native,role:'worker',cwd,time:at(2)},
      {id:request,type:'agent-session',sessionId:foreign,role:'worker',cwd,time:at(3)},
      {id:request,type:'check-failed',checkNumber:2,exitCode:1,time:at(4)},
    ].map(JSON.stringify).join('\n') + '\n')
    const date = new Date(at(2))
    const sessions = join(f.codex,'sessions',String(date.getFullYear()),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0'))
    await mkdir(sessions,{recursive:true})
    for (const [sessionId,observedCwd,text] of [
      [native,cwd,'Changed two files. password=hunter2'],
      [foreign,join(f.root,'other-checkout'),'FOREIGN-CONTENT'],
    ]) {
      await writeFile(join(sessions,`rollout-factory-${sessionId}.jsonl`),[
        {type:'session_meta',timestamp:at(2),payload:{id:sessionId,cwd:observedCwd}},
        {type:'event_msg',timestamp:at(3),payload:{type:'agent_message',message:text}},
      ].map(JSON.stringify).join('\n') + '\n')
    }
    await register(f,ticket,wrapper)
    await writeLog(f,ticket,[{n:50,sessionId:wrapper,start:0,end:5,exit:0}])
    const before = await listing(f.workspace)
    const tool = (session_id,owner = ticket) => f.call('crew_read_session',{ticket:owner,session_id})
    const fromWrapper = await tool(wrapper)
    assert.equal(fromWrapper.error,false,fromWrapper.raw)
    assert.equal(fromWrapper.data.lifecycle.state,'completed')
    assert.match(fromWrapper.data.lifecycle.note,/Use factory/)
    assert.equal(fromWrapper.data.factory[0].status,'paused')
    assert.equal(fromWrapper.data.factory[0].reason,'check-exhausted')
    assert.equal(fromWrapper.data.factory[0].checks[0].label,'Control fallido')
    assert.equal(fromWrapper.data.transcript.provider,'codex')
    assert.equal(fromWrapper.data.messages[0].sessionId,native)
    assert.doesNotMatch(fromWrapper.raw,/hunter2|FOREIGN-CONTENT/)
    const fromNative = await tool(native)
    assert.equal(fromNative.error,false,fromNative.raw)
    assert.equal(fromNative.data.agent,'Desarrollador')
    assert.equal(fromNative.data.messages.length,1)
    const wrongCwd = await tool(foreign)
    assert.equal(wrongCwd.data.transcript.found,false)
    assert.doesNotMatch(wrongCwd.raw,/FOREIGN-CONTENT/)
    const notDispatched = await tool(stopped)
    assert.equal(notDispatched.error,false)
    assert.equal(notDispatched.data.factory[0].reason,'Stage did not dispatch')
    assert.equal(notDispatched.data.transcript.found,false)
    assert.equal((await tool(native,'ETP-2')).error,true)
    assert.deepEqual(await listing(f.workspace),before)
  } finally { await f.close() }
})

test('refuses foreign, ambiguous, unregistered, operator, abbreviated and outside-workspace sessions; ignores symlinked transcripts', async () => {
  const f = await fixture()
  try {
    const [foreign, both, loose, chat, other, outside, linked] = [id(2), id(3), id(4), id(5), id(6), id(7), id(8)]
    await register(f, 'ETP-2', foreign)
    await register(f, 'ETP-1', both); await register(f, 'ETP-2', both)
    await recordSession(f.state, 'ETP-1', 'chat', chat)
    const otherCode = join(f.workspace, 'worktrees', 'ETP-2', 'schema-forge')
    const otherFolder = join(f.claude, 'projects', f.workspace.replace(/[^a-zA-Z0-9]/g, '-') + '-worktrees-ETP-2-schema-forge')
    await transcript(f, foreign, conversation({code:otherCode}, foreign), otherFolder)
    await transcript(f, loose, conversation(f, loose))        // never registered, recorded in ETP-1's worktree: native evidence is enough...
    await transcript(f, other, conversation({code:otherCode}, other), otherFolder)
    await register(f, 'ETP-1', outside)
    await transcript(f, outside, conversation({code:join(f.root, 'elsewhere')}, outside))
    await register(f, 'ETP-1', linked)
    await mkdir(f.folder, {recursive:true})
    await writeFile(join(f.root, 'secret.jsonl'), JSON.stringify(row('user', linked, 0, f.code, {role:'user', content:'LEAKED-PRIVATE'})) + '\n')
    await symlink(join(f.root, 'secret.jsonl'), join(f.folder, linked + '.jsonl'))
    const denied = async (session_id, ticket = 'ETP-1') => { const r = await f.call('crew_read_session', {ticket, session_id}); assert.equal(r.error, true, session_id); return r.raw }
    assert.match(await denied(foreign), /not a registered session of ETP-1/)
    assert.doesNotMatch(await denied(foreign), /ETP-2/, 'a refusal does not reveal which ticket owns the session')
    assert.match(await denied(both), /more than one ticket|another ticket/)
    assert.match(await denied(chat), /not a registered session/)
    assert.match(await denied(other), /not a registered session/)
    assert.match(await denied(outside), /outside this workspace/)
    assert.match(await denied(id(99)), /not a registered session/)
    assert.match(await denied(foreign.slice(0, 8)), /full session_id/)
    assert.match(await denied(foreign.toUpperCase()), /full session_id/)
    assert.match(await denied(foreign, 'etp-1'), /explicit ticket/)
    assert.match(await denied(foreign, '../x'), /explicit ticket/)
    const viaLink = await f.call('crew_read_session', {ticket:'ETP-1', session_id:linked})
    assert.equal(viaLink.error, true)
    assert.equal(viaLink.data.error.code, 'transcript_missing')
    assert.equal(viaLink.data.transcript.found, false, 'a symlinked transcript is never followed')
    assert.ok(!viaLink.raw.includes('LEAKED-PRIVATE'))
    // The page state is not authority: a thread the page claims to show does not make a session readable.
    await mkdir(join(f.state, 'operator-chat'), {recursive:true})
    await writeFile(join(f.state, 'operator-chat', 'ui.json'), JSON.stringify({ticket:'ETP-1', session:foreign, at:Date.now(), threads:[{sessionId:foreign}]}))
    assert.match(await denied(foreign), /not a registered session/)
    // Native evidence alone is accepted when the recorded directory is this ticket's worktree.
    assert.equal((await f.call('crew_read_session', {ticket:'ETP-1', session_id:loose})).data.membership.evidence[0], 'native-cwd')
  } finally { await f.close() }
})

test('a ticket whose worktree is gone and a session without transcript still answer with their status', async () => {
  const f = await fixture({worktree:false})
  try {
    const s = id(1)
    await register(f, 'ETP-1', s)
    await writeLog(f, 'ETP-1', [{n:1, sessionId:s, start:0, end:5, exit:2}])
    const call = await f.call('crew_read_session', {ticket:'ETP-1', session_id:s})
    assert.equal(call.error, true, 'a missing transcript is an explicit error, not an empty list')
    const r = call.data
    assert.equal(r.error.code, 'transcript_missing')
    assert.equal(r.transcript.found, false)
    assert.match(r.transcript.reason, /No native Claude transcript/)
    assert.deepEqual([r.lifecycle.state, r.lifecycle.exitCode, r.runCount, r.cwd.ticketWorktree], ['failed', 2, 1, 'missing'])
    assert.ok(!('messages' in r) && !('tools' in r), 'no empty message/tool lists in the error case')
    assert.ok(call.raw.length < 6000)
    assert.equal(r.agent, 'qa')
    assert.equal(r.lastError.source, 'run_failed')
    assert.equal(r.lastError.run, exec(1))
  } finally { await f.close() }
})

test('interrupted (signal / vanished process) is kept apart from failed, completed and running', async () => {
  const f = await fixture()
  const stops = []
  try {
    const [done, bad, term, gone, live] = [id(1), id(2), id(3), id(4), id(5)]
    for (const s of [done, bad, term, gone, live]) await register(f, 'ETP-1', s)
    await writeLog(f, 'ETP-1', [{n:1, sessionId:done, start:0, end:1, exit:0}, {n:2, sessionId:bad, start:2, end:3, exit:1}, {n:3, sessionId:term, start:4, end:5, exit:143},
      {n:4, sessionId:gone, start:6}, {n:5, sessionId:live, start:7}])
    stops.push(startHeartbeat(f.state, {executionId:exec(5), time:at(7), session:'ETP-1', agent:'qa', action:label(live)}))
    const state = async s => (await f.call('crew_read_session', {ticket:'ETP-1', session_id:s})).data
    assert.equal((await state(done)).lifecycle.state, 'completed')
    const failed = await state(bad)
    assert.deepEqual([failed.lifecycle.state, failed.lifecycle.exitCode, failed.lifecycle.cause], ['failed', 1, 'exit 1'])
    const signalled = await state(term)
    assert.deepEqual([signalled.lifecycle.state, signalled.lifecycle.exitCode], ['interrupted', 143])
    assert.match(signalled.lifecycle.cause, /SIGTERM.*not record by whom/)
    const vanished = await state(gone)
    assert.equal(vanished.lifecycle.state, 'interrupted')
    assert.equal(vanished.lifecycle.exitCode, null)
    assert.match(vanished.lifecycle.cause, /no END\/FAIL/)
    assert.match(vanished.lifecycle.note, /not attributed/)
    assert.equal((await state(live)).lifecycle.state, 'running')
    const status = (await f.call('crew_status', {ticket:'ETP-1'})).data
    const by = Object.fromEntries(status.sessions.map(item => [item.sessionId, item]))
    assert.deepEqual(Object.fromEntries(Object.entries(by).map(([key, item]) => [key, item.lastState])),
      {[done]:'completed', [bad]:'failed', [term]:'interrupted', [gone]:'interrupted', [live]:'running'})
    assert.equal(by[done].lastError, null)
    assert.match(by[bad].lastError, /^failed at .*run 00000002.*exit 1$/)
    assert.ok(by[bad].lastError.length <= 300 && !by[bad].lastError.includes('\n'))
    for (const key of ['sessionId', 'placement']) assert.ok(key in by[done], 'existing session fields are preserved')
    for (const key of ['ticket', 'running', 'resumable', 'sessions', 'outsideWorktree', 'worktree', 'adapter']) assert.ok(key in status, key)
  } finally { for (const stop of stops) stop(); await f.close() }
})

test('the most recent error is reported with its run and stderr, and run errors outrank earlier transcript errors', async () => {
  const f = await fixture()
  try {
    const s = id(1)
    await register(f, 'ETP-1', s)
    await writeLog(f, 'ETP-1', [{n:1, sessionId:s, start:0, end:1, exit:1}])
    await mkdir(join(f.state, 'operator-chat'), {recursive:true})
    await writeFile(join(f.state, 'operator-chat', `ETP-1-${s}.log`), 'Error: boom\n    at run (file.js:1:1)\nAPI_TOKEN=supersecretvalue1\n')
    await transcript(f, s, [row('user', s, 0, f.code, {role:'user', content:'go'}),
      row('assistant', s, 0, f.code, {id:'e1', model:'claude-opus-x', role:'assistant', content:[{type:'text', text:'API Error: overloaded'}]}, {isApiErrorMessage:true})])
    const r = (await f.call('crew_read_session', {ticket:'ETP-1', session_id:s})).data
    assert.equal(r.lastError.source, 'run_failed')
    assert.match(r.lastError.stderr, /Error: boom[\s\S]*file\.js/)
    assert.ok(!r.lastError.stderr.includes('supersecretvalue1'))
    assert.equal(r.lastError.time, at(1))
    const status = (await f.call('crew_status', {ticket:'ETP-1'})).data
    assert.match(status.sessions[0].lastError, /failed at .*exit 1 \| .*API_TOKEN=\[oculto\]/)
  } finally { await f.close() }
})

test('output is capped: tail is clamped, long messages are cut, and the whole result stays under 30k characters', async () => {
  const f = await fixture()
  try {
    const s = id(1)
    await register(f, 'ETP-1', s)
    const big = 'x'.repeat(5000)
    await transcript(f, s, Array.from({length:300}, (_, i) => i % 2 === 0
      ? row('user', s, i % 60, f.code, {role:'user', content:`${i} ${big}`})
      : row('assistant', s, i % 60, f.code, {id:`m${i}`, model:'claude-opus-x', role:'assistant', content:[{type:'text', text:`${i} ${big}`},
        {type:'tool_use', id:`t${i}`, name:'Bash', input:{command:'echo ' + big}}]})))
    const r = await f.call('crew_read_session', {ticket:'ETP-1', session_id:s, tail:500, include_tools:true})
    assert.ok(r.raw.length <= 30000, `result is ${r.raw.length} characters`)
    assert.equal(r.data.limits.tail, 50)
    assert.equal(r.data.limits.truncated, true)
    assert.ok(r.data.messages.every(m => m.text.length <= 2200))
    assert.equal(r.data.messages.at(-1).text.slice(0, 5), '299 x')
    assert.ok(r.data.limits.omittedForSize.messages + r.data.limits.omittedForSize.tools > 0)
    const small = (await f.call('crew_read_session', {ticket:'ETP-1', session_id:s})).data
    assert.ok(small.messages.length <= 20)
  } finally { await f.close() }
})

test('crew_read_session is an operator, Etendo-only tool', async () => {
  const f = await fixture()
  try {
    assert.ok((await f.rpc('tools/list')).result.tools.some(tool => tool.name === 'crew_read_session'))
    const schema = (await f.rpc('tools/list')).result.tools.find(tool => tool.name === 'crew_read_session').inputSchema
    assert.deepEqual(schema.required, ['ticket', 'session_id'])
    assert.equal(schema.additionalProperties, false)
  } finally { await f.close() }
})

test('crew_status surfaces a known tool/permission error of a completed run in one line; unvouched or evidence-less sessions stay null', async () => {
  const f = await fixture()
  try {
    const [done, bare, fed] = [id(1), id(2), id(3)]
    for (const s of [done, bare]) await register(f, 'ETP-1', s)
    await writeLog(f, 'ETP-1', [{n:1, sessionId:done, start:0, end:1, exit:0}, {n:2, sessionId:bare, start:2, end:3, exit:0}, {n:3, sessionId:fed, start:4, end:5, exit:0}])
    await transcript(f, done, [row('user', done, 0, f.code, {role:'user', content:'go'}),
      row('assistant', done, 1, f.code, {id:'a', model:'m', role:'assistant', content:[{type:'tool_use', id:'u1', name:'Bash', input:{command:'git stash list'}}]}),
      row('user', done, 2, f.code, {role:'user', content:[{type:'tool_result', tool_use_id:'u1', is_error:true, content:'Permission denied: requires approval\nline two token=abc123456789secret'}]}, {toolUseResult:{}})])
    // `fed` appears only in page state and has a transcript: it is not vouched for by the registry.
    await transcript(f, fed, [row('user', fed, 0, f.code, {role:'user', content:'x'}),
      row('user', fed, 1, f.code, {role:'user', content:[{type:'tool_result', tool_use_id:'z', is_error:true, content:'PRIVATE-ERROR'}]}, {toolUseResult:{}})])
    await mkdir(join(f.state, 'operator-chat'), {recursive:true})
    await writeFile(join(f.state, 'operator-chat', 'ui.json'), JSON.stringify({ticket:'ETP-1', session:fed, at:Date.now(), threads:[{sessionId:fed}]}))
    const status = (await f.call('crew_status', {ticket:'ETP-1'})).data
    const by = Object.fromEntries(status.sessions.map(item => [item.sessionId, item]))
    assert.equal(by[done].lastState, 'completed')
    assert.match(by[done].lastError, /^tool_error at 2026-03-01T10:02:00.000Z: Permission denied/)
    assert.ok(!by[done].lastError.includes('\n') && !by[done].lastError.includes('abc123456789secret') && by[done].lastError.length <= 300)
    assert.equal(by[bare].lastError, null, 'no transcript evidence: null')
    assert.equal(by[fed]?.lastError ?? null, null)
    assert.ok(!JSON.stringify(status).includes('PRIVATE-ERROR'))
  } finally { await f.close() }
})
