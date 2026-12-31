// The project page shows native Claude sessions only when this project's own Crew records bind them to it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { recordProjectChat, recordSession, writeLaunchRecord } from './operator.mjs'
import { startUi } from './server.mjs'

const id = digit => `${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(12)}`

async function transcript(projects, cwd, sessionId, text) {
  const folder = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  await mkdir(folder, {recursive:true})
  await writeFile(join(folder, sessionId + '.jsonl'),
    JSON.stringify({type:'user', sessionId, cwd, timestamp:new Date().toISOString(), message:{content:text}}) + '\n')
}

test('a parent project shows only the Claude sessions its own records bind to it', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-scope-')))
  const parent = join(root, 'parent'), child = join(parent, 'child')
  const worktree = join(parent, 'worktrees', 'feature')
  for (const path of [join(parent, '.crew'), join(child, '.crew'), worktree]) await mkdir(path, {recursive:true})
  const config = join(root, 'claude'), projects = join(config, 'projects')
  await transcript(projects, parent, id('1'), 'launched in parent')
  await transcript(projects, worktree, id('2'), 'launched in adapter worktree')
  await transcript(projects, parent, id('3'), 'operator conversation')
  await transcript(projects, parent, id('4'), 'unrelated native at root')
  await transcript(projects, worktree, id('5'), 'unrelated native in folder')
  await transcript(projects, child, id('6'), 'child project session')

  const state = join(parent, '.crew')
  await writeFile(join(state, 'live.log'), '')
  for (const [sessionId, name, agent] of [[id('1'), 'planning', 'developer'], [id('2'), 'feature', 'reviewer']]) {
    await recordSession(state, name, 'dev', sessionId)
    await writeLaunchRecord(state, {ticket:name, sessionId, agent, adapter:'generic'})
  }
  await recordProjectChat(state, parent, id('3'))
  await recordSession(join(child, '.crew'), 'child-work', 'dev', id('6'))

  const saved = {CREW_UI_PORT:process.env.CREW_UI_PORT, CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR, CREW_THREAD_SUMMARIES:process.env.CREW_THREAD_SUMMARIES}
  // No summaries: they would call a real model.
  Object.assign(process.env, {CREW_UI_PORT:'0', CLAUDE_CONFIG_DIR:config, CREW_THREAD_SUMMARIES:'0'})
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value
    await rm(root, {recursive:true, force:true})
  })
  const server = await startUi(join(state, 'live.log'), {mode:'--claude'})
  t.after(() => { server.closeAllConnections(); server.close() })
  if (!server.listening) await once(server, 'listening')
  const data = await (await fetch(`http://127.0.0.1:${server.address().port}/events`)).json()

  const markers = data.events.filter(event => event.marker).map(event => [event.sessionId, event.session, event.agent])
  assert.deepEqual(markers.sort(), [
    [id('1'), 'planning', 'developer'],
    [id('2'), 'feature', 'reviewer'],
  ])
  // The operator's own conversation belongs to the project, and is not one of its sessions.
  assert.doesNotMatch(JSON.stringify(data), /unrelated native|child project|operator conversation/)
  assert.deepEqual(Object.keys(data.usage).sort(), [id('1'), id('2')])
  assert.deepEqual(Object.keys(data.instructions).sort(), [id('1'), id('2')])
})

test('a flow stage START and END open its conversation, and an ambiguous prefix opens none', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-stage-')))
  const workspace = join(root, 'project'), state = join(workspace, '.crew')
  await mkdir(state, {recursive:true})
  const config = join(root, 'claude'), projects = join(config, 'projects')
  // Two recorded sessions whose ids share the first 8 characters that label a launch.
  const twins = ['1', '2'].map(digit => `99999999-${digit.repeat(4)}-4000-8000-000000000000`)
  const stages = [['stage', 'DEMO-7', id('7')], ['first twin', 'DEMO-9', twins[0]], ['second twin', 'DEMO-9', twins[1]]]
  for (const [text, name, sessionId] of stages) {
    await transcript(projects, workspace, sessionId, text)
    await recordSession(state, name, 'dev', sessionId)
    await writeLaunchRecord(state, {ticket:name, sessionId, agent:'developer', adapter:'generic'})
  }
  const now = new Date().toISOString()
  await writeFile(join(state, 'live.log'), [['DEMO-7', 'claude-77777777'], ['DEMO-9', 'claude-99999999']]
    .flatMap(([name, label]) => ['START executor=process model=sonnet', 'END exit=0 10ms']
      .map(message => [now, name, 'developer', label, message].join('  '))).join('\n') + '\n')

  const saved = {CREW_UI_PORT:process.env.CREW_UI_PORT, CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR, CREW_THREAD_SUMMARIES:process.env.CREW_THREAD_SUMMARIES}
  // No summaries: they would call a real model.
  Object.assign(process.env, {CREW_UI_PORT:'0', CLAUDE_CONFIG_DIR:config, CREW_THREAD_SUMMARIES:'0'})
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value
    await rm(root, {recursive:true, force:true})
  })
  const server = await startUi(join(state, 'live.log'), {mode:'--claude'})
  t.after(() => { server.closeAllConnections(); server.close() })
  if (!server.listening) await once(server, 'listening')
  const data = await (await fetch(`http://127.0.0.1:${server.address().port}/events`)).json()
  const links = name => data.events.filter(event => event.session === name && /^(START|END)\b/.test(event.text))
    .map(event => event.conversationId ?? null)

  assert.deepEqual(links('DEMO-7'), [id('7'), id('7')])
  assert.deepEqual(links('DEMO-9'), [null, null])
})
