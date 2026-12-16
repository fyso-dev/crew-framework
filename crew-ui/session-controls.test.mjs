// "Iniciar" and "Archivar" of the project page: the real global UI server, the real core `crew run` and a fake Claude binary,
// all on temporary projects. No real project state is read or written.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { startGlobalUi } from './server.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
// A test run from inside a Crew session must not inherit its identity or state root.
for (const key of Object.keys(process.env)) if (key.startsWith('CREW_')) delete process.env[key]
const wait = ms => new Promise(done => setTimeout(done, ms))
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean)
async function until(read, ms = 10000) {
  for (let waited = 0; waited < ms; waited += 100) { if (await read()) return; await wait(100) }
  throw Error('timed out')
}

async function makeProject(root, name) {
  const workspace = join(root, name)
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  execFileSync(process.execPath, [join(repo, 'crew.mjs'), 'init'], {cwd:workspace, stdio:'pipe'})
  // `init` records its own run; every test starts from an empty feed.
  await writeFile(join(workspace, '.crew', 'live.log'), '')
  for (const role of ['developer', 'tool-maker']) await writeFile(join(workspace, '.crew', 'agents', role + '.md'), '# role\n')
  return await realpath(workspace)
}

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'session-controls-')))
  const fake = join(root, 'claude-bin')
  const launched = join(root, 'claude.log'), gate = join(root, 'gate')
  await writeFile(fake, `#!${process.execPath}
const fs = require('fs')
let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', async () => {
  fs.appendFileSync(${JSON.stringify(launched)}, JSON.stringify({cwd:fs.realpathSync(process.cwd()), stdin:input, argv:process.argv.slice(2), session:process.env.CREW_SESSION,
    agent:process.env.CREW_AGENT, model:process.env.CREW_MODEL, key:process.env.ANTHROPIC_API_KEY ?? null}) + '\\n')
  while (!fs.existsSync(${JSON.stringify(gate)} + '.' + process.env.CREW_SESSION)) await new Promise(done => setTimeout(done, 25))
})
`, {mode:0o755})
  const previous = {...process.env}
  Object.assign(process.env, {CREW_UI_PORT:'0', CREW_CLAUDE_BIN:fake, CLAUDE_CONFIG_DIR:join(root, 'claude-config'), CODEX_HOME:join(root, 'codex-home'), ANTHROPIC_API_KEY:'secret'})
  delete process.env.CREW_LAUNCH_ADAPTERS
  t.after(async () => {
    for (const name of ['alpha', 'ETP-1', 'live-one', 'CREW-IMPROVE']) await writeFile(gate + '.' + name, '')
    await wait(500)
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
    await rm(root, {recursive:true, force:true, maxRetries:5, retryDelay:200})
  })
  return {root, launched, gate}
}

async function serve(t, workspace, options) {
  const server = await startGlobalUi(workspace, options)
  t.after(() => server.close())
  const port = server.address().port
  const host = `127.0.0.1:${port}`
  const id = path => createHash('sha256').update(path).digest('hex').slice(0, 16)
  const call = (project, path, {method = 'GET', headers = {}, body} = {}) => new Promise((done, fail) => {
    const req = request({host:'127.0.0.1', port, method, path:`/projects/${id(project)}/${path}`, headers}, res => {
      let text = ''
      res.on('data', chunk => text += chunk)
      res.on('end', () => { let json; try { json = JSON.parse(text) } catch {} done({status:res.statusCode, text, json}) })
    })
    req.on('error', fail)
    req.end(body)
  })
  const origin = 'http://' + host
  const post = (project, path, body, headers = {}) => call(project, path, {method:'POST', body:typeof body === 'string' ? body : JSON.stringify(body),
    headers:{Origin:origin, 'Content-Type':'application/json', 'X-Crew-Request':'project-session', ...headers}})
  const events = async project => (await call(project, 'events')).json
  const sessions = async project => [...new Set((await events(project)).events.map(event => event.session))].sort()
  const add = async path => (await new Promise((done, fail) => {
    const req = request({host:'127.0.0.1', port, method:'POST', path:'/projects', headers:{Origin:origin, 'X-Crew-Request':'add-project'}}, res => { res.resume(); res.on('end', () => done(res.statusCode)) })
    req.on('error', fail)
    req.end(JSON.stringify({path}))
  }))
  return {call, post, events, sessions, add, server}
}

const say = (workspace, session, text) => execFileSync(process.execPath, [join(repo, 'crew.mjs'), 'say', text],
  {cwd:workspace, stdio:'pipe', env:{...process.env, CREW_SESSION:session, CREW_AGENT:'developer', CREW_MODEL:'sonnet', CREW_STATE_ROOT:workspace}})

test('Iniciar launches a bounded named session from the project root with same-origin checks', async t => {
  const {root, launched, gate} = await setup(t)
  const workspace = await makeProject(root, 'ws')
  const ui = await serve(t, workspace, {mode:'--claude'})

  const options = await ui.call(workspace, 'project-sessions', {headers:{'X-Crew-Request':'project-session'}})
  assert.deepEqual(options.json.roles, ['developer'])
  assert.equal((await ui.call(workspace, 'project-sessions')).status, 403)

  const good = {session:'alpha', agent:'developer', model:'sonnet', prompt:'Fix it'}
  for (const headers of [{Origin:'http://evil.example'}, {'X-Crew-Request':'other'}, {'Sec-Fetch-Site':'cross-site'}, {'Content-Type':'text/plain'}]) {
    assert.equal((await ui.post(workspace, 'project-sessions/start', good, headers)).status, 403, JSON.stringify(headers))
  }
  for (const bad of [{...good, session:'../x'}, {...good, session:'a'.repeat(81)}, {...good, session:undefined}, {...good, agent:'tool-maker'}, {...good, agent:'nobody'},
    {...good, model:'gpt'}, {...good, prompt:'  '}, {...good, prompt:'x'.repeat(4001)}, {...good, cwd:'/tmp'}]) {
    assert.equal((await ui.post(workspace, 'project-sessions/start', bad)).status, 400, JSON.stringify(bad).slice(0, 120))
  }
  assert.equal((await ui.post(workspace, 'project-sessions/start', 'x'.repeat(100000))).status, 413)
  assert.equal(existsSync(launched), false)

  const started = await ui.post(workspace, 'project-sessions/start', good)
  assert.equal(started.status, 200, started.text)
  assert.equal(started.json.session, 'alpha')
  await until(() => existsSync(launched))
  const [run] = (await lines(launched)).map(line => JSON.parse(line))
  assert.deepEqual([run.cwd, run.stdin, run.session, run.agent, run.model, run.key], [workspace, 'Fix it', 'alpha', 'developer', 'sonnet', null])
  await until(async () => (await ui.sessions(workspace)).includes('alpha'))
  const again = await ui.post(workspace, 'project-sessions/start', good)
  assert.equal(again.status, 400)
  assert.match(again.json.error, /already running/)

  // Active sessions are never archived.
  const busy = await ui.post(workspace, 'session-archive/archive', {session:'alpha'})
  assert.equal(busy.status, 409, busy.text)
  await writeFile(gate + '.alpha', '')
  await until(async () => (await ui.post(workspace, 'session-archive/archive', {session:'alpha'})).status === 200)
  assert.ok(!(await ui.sessions(workspace)).includes('alpha'))

  // Starting the archived name again brings it back.
  await rm(gate + '.alpha')
  assert.equal((await ui.post(workspace, 'project-sessions/start', good)).status, 200)
  assert.deepEqual((await ui.events(workspace)).archived, [])
})

test('Archivar hides one session of one project, keeps every record and can be restored', async t => {
  const {root} = await setup(t)
  const first = await makeProject(root, 'first'), second = await makeProject(root, 'second')
  for (const workspace of [first, second]) { say(workspace, 'live-one', 'hello'); say(workspace, 'ETP-1', 'not a ticket here') }
  // Without --claude there is no launcher, but the view can still be tidied.
  const ui = await serve(t, first, {})
  assert.equal(await ui.add(second), 200)
  assert.equal((await ui.post(first, 'project-sessions/start', {session:'alpha', agent:'developer', model:'sonnet', prompt:'x'})).status, 404)

  const log = join(first, '.crew', 'live.log')
  const before = await readFile(log, 'utf8')
  for (const headers of [{Origin:'http://evil.example'}, {'X-Crew-Request':'other'}, {'Sec-Fetch-Site':'cross-site'}]) {
    assert.equal((await ui.post(first, 'session-archive/archive', {session:'live-one'}, headers)).status, 403)
  }
  assert.equal((await ui.post(first, 'session-archive/archive', {session:'nobody'})).status, 404)
  assert.equal((await ui.post(first, 'session-archive/archive', {session:'../x'})).status, 400)
  assert.equal((await ui.post(first, 'session-archive/archive', {session:'live-one', all:true})).status, 400)

  assert.equal((await ui.post(first, 'session-archive/archive', {session:'live-one'})).status, 200)
  assert.equal((await ui.post(first, 'session-archive/archive', {session:'ETP-1'})).status, 200)
  const feed = await ui.events(first)
  assert.deepEqual(feed.events, [])
  assert.deepEqual(feed.progress, [])
  assert.deepEqual(feed.archived.map(item => item.session), ['ETP-1', 'live-one'])
  assert.deepEqual(await ui.sessions(second), ['ETP-1', 'live-one'])
  assert.equal(await readFile(log, 'utf8'), before)

  // Durable: a new server reads the same archive.
  const later = await serve(t, first, {})
  assert.deepEqual(await later.sessions(first), [])
  assert.equal((await later.post(first, 'session-archive/restore', {session:'live-one'})).status, 200)
  assert.deepEqual(await later.sessions(first), ['live-one'])
  assert.equal((await later.post(first, 'session-archive/restore', {session:'live-one'})).status, 404)

  // A damaged archive is never overwritten.
  const archive = join(first, '.crew', 'operator-chat', 'archive.json')
  await writeFile(archive, '{broken', {mode:0o600})
  assert.equal((await later.post(first, 'session-archive/archive', {session:'live-one'})).status, 500)
  assert.equal(await readFile(archive, 'utf8'), '{broken')
})

test('Etendo projects keep ticket controls: tickets are not archived here and need their worktree to start', async t => {
  const {root, launched} = await setup(t)
  const workspace = await makeProject(root, 'etendo')
  say(workspace, 'ETP-1', 'ticket work')
  say(workspace, 'CREW-IMPROVE', 'generic work')
  const ui = await serve(t, workspace, {etendo:true, mode:'--claude'})
  const ticket = await ui.post(workspace, 'session-archive/archive', {session:'ETP-1'})
  assert.equal(ticket.status, 400, ticket.text)
  assert.equal((await ui.post(workspace, 'session-archive/archive', {session:'CREW-IMPROVE'})).status, 200)
  assert.deepEqual((await ui.events(workspace)).archived.map(item => item.session), ['CREW-IMPROVE'])
  const start = await ui.post(workspace, 'project-sessions/start', {session:'ETP-1', agent:'developer', model:'sonnet', prompt:'x'})
  assert.equal(start.status, 400, start.text)
  assert.match(start.json.error, /worktree/i)
  assert.equal(existsSync(launched), false)
})

test('task status is shared across numbered stages and isolated by project', async t => {
  const {root} = await setup(t)
  const a = await makeProject(root, 'one'), b = await makeProject(root, 'two')
  const ui = await serve(t, a, {mode:'--claude'})
  await ui.add(b)
  const session = 'work-17-dev'
  for (const name of [session, 'work-17-qa', 'work-18-dev', 'work-17-other']) say(a, name, 'hello')
  say(b, session, 'hello')
  const change = {session, status:'blocked'}
  assert.equal((await ui.post(a, 'task-status', change, {Origin:'http://evil.example'})).status, 403)
  assert.equal((await ui.post(a, 'task-status', {...change, status:'constructor'})).status, 400)
  assert.equal((await ui.post(a, 'task-status', {...change, session:'unknown'})).status, 404)
  assert.deepEqual((await ui.post(a, 'task-status', change)).json, {task:'work-17', status:'blocked'})
  const {taskKeys, taskStatuses} = await ui.events(a)
  assert.equal(taskKeys['work-17-qa'], 'work-17')
  assert.equal(taskStatuses['work-17-qa'], 'blocked')
  assert.equal(taskStatuses['work-18-dev'], 'unset')
  assert.equal(taskStatuses['work-17-other'], 'unset')
  assert.equal((await ui.events(b)).taskStatuses[session], 'unset')
  await ui.post(a, 'task-status', {session:'work-17-qa', status:'unset'})
  assert.equal((await ui.events(a)).taskStatuses[session], 'unset')
})
