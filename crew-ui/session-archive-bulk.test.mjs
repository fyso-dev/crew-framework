// Bulk archive of UUID-named sessions: the module on a temporary state directory, and the real UI server on temporary projects.
// No real project state is read or written.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { mkdir } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { uuidPattern } from './operator.mjs'
import { archiveSessions, archiveView, maxArchived, restoreSessions } from './session-archive.mjs'
import { startGlobalUi } from './server.mjs'
import { acquireLock } from './task-locks.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
for (const key of Object.keys(process.env)) if (key.startsWith('CREW_')) delete process.env[key]

async function tree(dir, base = dir, out = {}) {
  for (const entry of await readdir(dir, {withFileTypes:true})) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await tree(path, base, out)
    else out[path.slice(base.length)] = createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return out
}
const archiveFile = state => join(state, 'operator-chat', 'archive.json')
const stored = async state => JSON.parse(await readFile(archiveFile(state), 'utf8')).sessions

async function tempState(t) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'archive-bulk-')))
  t.after(() => rm(state, {recursive:true, force:true, maxRetries:5, retryDelay:200}))
  return state
}

test('archiveSessions archives in one write, skips live, locked and already archived, and is idempotent', async t => {
  const state = await tempState(t)
  const [a, b, c, live, locked] = Array.from({length:5}, randomUUID)
  const lock = await acquireLock(state, locked, process.pid, 'session-' + locked)
  assert.ok(lock)
  t.after(() => lock.release())
  await writeFile(join(state, 'transcript.log'), 'untouched')
  const before = await tree(state)

  const first = await archiveSessions(state, [a, b, live, locked], {live:new Set([live])})
  assert.deepEqual(first.archived, [a, b])
  assert.deepEqual(first.skipped.map(item => item.session).sort(), [live, locked].sort())
  assert.ok(first.skipped.every(item => typeof item.reason === 'string' && item.reason))
  assert.deepEqual(Object.keys(await stored(state)).sort(), [a, b].sort())

  // Already archived names are not touched or reported; new ones are added.
  const firstAt = (await stored(state))[a]
  const second = await archiveSessions(state, [a, b, c])
  assert.deepEqual(second, {archived:[c], skipped:[]})
  assert.equal((await stored(state))[a], firstAt)
  const again = await archiveSessions(state, [a, b, c])
  assert.deepEqual(again, {archived:[], skipped:[]})

  // The only change under the state directory is the view preference.
  const after = await tree(state)
  const changed = Object.keys({...before, ...after}).filter(path => before[path] !== after[path] && !path.startsWith('/tasks/'))
  assert.deepEqual(changed.filter(path => path !== '/operator-chat/archive.json' && !path.includes(lock.name)), [])
  assert.equal(await readFile(join(state, 'transcript.log'), 'utf8'), 'untouched')

  // The archived session with a task in progress is shown as active, the others are hidden.
  const view = await archiveView(state, new Set())
  assert.deepEqual([...view.hidden].sort(), [a, b, c].sort())
})

test('archiveSessions keeps the bound: it archives up to the cap and reports the rest as skipped', async t => {
  const state = await tempState(t)
  const names = Array.from({length:maxArchived + 3}, randomUUID)
  const result = await archiveSessions(state, names)
  assert.equal(result.archived.length, maxArchived)
  assert.deepEqual(result.skipped.map(item => item.session), names.slice(maxArchived))
  assert.equal(Object.keys(await stored(state)).length, maxArchived)
  // Full: nothing more is added, nothing fails.
  const extra = await archiveSessions(state, [randomUUID()])
  assert.equal(extra.archived.length, 0)
  assert.equal(extra.skipped.length, 1)
})

test('restoreSessions restores only what the selector picks and does not write when nothing matches', async t => {
  const state = await tempState(t)
  const a = randomUUID(), b = randomUUID()
  await archiveSessions(state, [a, b, 'CREW-IMPROVE', 'crew-agent-identity'])

  assert.deepEqual((await restoreSessions(state, name => uuidPattern.test(name))).sort(), [a, b].sort())
  assert.deepEqual(Object.keys(await stored(state)).sort(), ['CREW-IMPROVE', 'crew-agent-identity'])

  const file = await stat(archiveFile(state))
  const bytes = await readFile(archiveFile(state), 'utf8')
  assert.deepEqual(await restoreSessions(state, name => uuidPattern.test(name)), [])
  assert.deepEqual(await restoreSessions(state, ['nobody']), [])
  assert.equal(await readFile(archiveFile(state), 'utf8'), bytes)
  assert.equal((await stat(archiveFile(state))).mtimeMs, file.mtimeMs)

  assert.deepEqual(await restoreSessions(state, ['CREW-IMPROVE']), ['CREW-IMPROVE'])
  assert.deepEqual(Object.keys(await stored(state)), ['crew-agent-identity'])
})

// ---- server

async function setupServer(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archive-bulk-ui-')))
  const previous = {...process.env}
  Object.assign(process.env, {CREW_UI_PORT:'0', CLAUDE_CONFIG_DIR:join(root, 'claude-config'), CODEX_HOME:join(root, 'codex-home')})
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  execFileSync(process.execPath, [join(repo, 'crew.mjs'), 'init'], {cwd:workspace, stdio:'pipe'})
  await writeFile(join(workspace, '.crew', 'live.log'), '')
  const project = await realpath(workspace)
  const server = await startGlobalUi(project, {})
  t.after(async () => {
    server.close()
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
    await rm(root, {recursive:true, force:true, maxRetries:5, retryDelay:200})
  })
  const port = server.address().port
  const origin = 'http://127.0.0.1:' + port
  const id = createHash('sha256').update(project).digest('hex').slice(0, 16)
  const call = (path, {method = 'GET', headers = {}, body} = {}) => new Promise((done, fail) => {
    const req = request({host:'127.0.0.1', port, method, path:`/projects/${id}/${path}`, headers}, res => {
      let text = ''
      res.on('data', chunk => text += chunk)
      res.on('end', () => { let json; try { json = JSON.parse(text) } catch {} done({status:res.statusCode, text, json}) })
    })
    req.on('error', fail)
    req.end(body)
  })
  const post = (path, body, headers = {}) => call(path, {method:'POST', body:typeof body === 'string' ? body : JSON.stringify(body),
    headers:{Origin:origin, 'Content-Type':'application/json', 'X-Crew-Request':'project-session', ...headers}})
  const sessions = async () => [...new Set((await call('events')).json.events.map(event => event.session))].sort()
  const say = (session, text) => execFileSync(process.execPath, [join(repo, 'crew.mjs'), 'say', text],
    {cwd:project, stdio:'pipe', env:{...process.env, CREW_SESSION:session, CREW_AGENT:'developer', CREW_MODEL:'sonnet', CREW_STATE_ROOT:project}})
  return {project, origin, post, call, sessions, say, state:join(project, '.crew')}
}

test('archive-uuid and restore-uuid hide only UUID-named sessions of the project and bring them back', async t => {
  const ui = await setupServer(t)
  const uuids = Array.from({length:3}, randomUUID)
  const lockedUuid = randomUUID()
  const named = ['CREW-IMPROVE', 'crew-agent-identity', 'crew-core-optimization']
  for (const session of [...uuids, lockedUuid, ...named]) ui.say(session, 'hello')
  const lock = await acquireLock(ui.state, lockedUuid, process.pid, 'session-' + lockedUuid)
  assert.ok(lock)
  t.after(() => lock.release())
  const log = join(ui.state, 'live.log')
  const logBefore = await readFile(log, 'utf8')

  for (const headers of [{Origin:'http://evil.example'}, {'X-Crew-Request':'other'}, {'Sec-Fetch-Site':'cross-site'}, {'Content-Type':'text/plain'}]) {
    for (const path of ['session-archive/archive-uuid', 'session-archive/restore-uuid']) assert.equal((await ui.post(path, {}, headers)).status, 403, path + JSON.stringify(headers))
  }
  for (const path of ['session-archive/archive-uuid', 'session-archive/restore-uuid']) {
    const noHeader = await ui.call(path, {method:'POST', body:'{}', headers:{Origin:ui.origin, 'Content-Type':'application/json'}})
    assert.equal(noHeader.status, 403, path)
  }
  assert.equal((await ui.call('session-archive/archive-uuid')).status, 403)
  const wrongMethod = await ui.call('session-archive/archive-uuid', {method:'PUT', body:'{}',
    headers:{Origin:ui.origin, 'Content-Type':'application/json', 'X-Crew-Request':'project-session'}})
  assert.equal(wrongMethod.status, 405)
  for (const bad of [{session:'x'}, {all:true}, [], 'null', 'nope']) {
    assert.equal((await ui.post('session-archive/archive-uuid', bad)).status, 400, JSON.stringify(bad))
    assert.equal((await ui.post('session-archive/restore-uuid', bad)).status, 400, JSON.stringify(bad))
  }
  assert.deepEqual(await ui.sessions(), [...uuids, lockedUuid, ...named].sort())

  const archived = await ui.post('session-archive/archive-uuid', {})
  assert.equal(archived.status, 200, archived.text)
  assert.equal(archived.json.archived, 3)
  assert.deepEqual(archived.json.sessions.sort(), [...uuids].sort())
  assert.deepEqual(archived.json.skipped.map(item => item.session), [lockedUuid])
  // Named sessions and the one with a task in progress stay; UUID ones are hidden.
  assert.deepEqual(await ui.sessions(), [lockedUuid, ...named].sort())
  assert.deepEqual(Object.keys(await stored(ui.state)).sort(), [...uuids].sort())
  assert.equal(await readFile(log, 'utf8'), logBefore)

  const repeat = await ui.post('session-archive/archive-uuid', {})
  assert.equal(repeat.json.archived, 0)

  // A named session archived on purpose is not restored by the UUID restore.
  assert.equal((await ui.post('session-archive/archive', {session:'CREW-IMPROVE'})).status, 200)
  const restored = await ui.post('session-archive/restore-uuid', {})
  assert.equal(restored.status, 200, restored.text)
  assert.deepEqual(restored.json, {restored:3})
  assert.deepEqual(Object.keys(await stored(ui.state)), ['CREW-IMPROVE'])
  assert.deepEqual(await ui.sessions(), [...uuids, lockedUuid, 'crew-agent-identity', 'crew-core-optimization'].sort())
  assert.deepEqual((await ui.post('session-archive/restore-uuid', {})).json, {restored:0})
})
