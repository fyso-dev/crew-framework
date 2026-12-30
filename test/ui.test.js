import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fixture } from '../test-support/request.js'

test('only an administrator behind the proxy can read or act', async t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  const ui = await f.ui({ CREW_UI_ADMIN_GROUP: 'crew-admins', CREW_UI_APPROVALS: '1' })
  assert.equal(statSync(ui.socket).mode & 0o777, 0o600)
  for (const headers of [
    { 'remote-user': '' }, { 'remote-user': 'Alice' }, { 'remote-user': 'bob', 'remote-groups': 'crew' },
    { 'remote-user': ['alice', 'bob'] }, { host: 'other.example.test' },
  ]) {
    for (const path of ['/', '/api/tasks', '/api/tasks/app-1']) assert.equal((await ui.call(path, { headers })).status, 403, JSON.stringify(headers))
  }
  for (const headers of [{ origin: 'https://other.example.test' }, { origin: '' }, { 'x-crew-request': '' }, { 'remote-user': 'bob' }]) {
    assert.equal((await ui.call('/api/tasks/app-1/approve', { method: 'POST', headers })).status, 403)
  }
  assert.equal((await ui.call('/api/tasks/app-1/approve')).status, 404)
  assert.equal(f.rows('app-1')[0].status, 'awaiting-approval')
  assert.equal((await ui.call('/api/tasks', { headers: { 'remote-user': 'bob', 'remote-groups': 'staff, crew-admins' } })).status, 200)
  const page = await ui.call('/')
  assert.match(page.headers['content-security-policy'], /default-src 'none'/)
  assert.match(page.text, /app\.js/)
})

test('the page cannot approve unless approvals are enabled', async t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  const ui = await f.ui({ CREW_UI_COMMAND: 'mise run crew' })
  const { body } = await ui.call('/api/tasks/app-1')
  assert.deepEqual([body.status, body.action, body.plan], ['awaiting-approval', 'approve', 'Edit the catalog'])
  const refused = await ui.call('/api/tasks/app-1/approve', { method: 'POST' })
  assert.equal(refused.status, 403)
  assert.match(refused.body.error, /mise run crew approve app-1/)
  assert.equal(f.rows('app-1')[0].status, 'awaiting-approval')
})

test('an administrator approves, pauses and resumes a task that outlives the server', async t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  writeFileSync(join(f.temp, 'hold-worker'), '')
  const ui = await f.ui({ CREW_UI_APPROVALS: '1' })
  const post = action => ui.call('/api/tasks/app-1/' + action, { method: 'POST' })
  const task = async () => (await ui.call('/api/tasks/app-1')).body
  const workers = () => f.agents().filter(agent => agent.role === 'worker').length

  assert.equal((await post('pause')).status, 409)
  const approvals = await Promise.all([post('approve'), post('approve')])
  assert.ok(approvals.some(({ status }) => status === 200))
  await f.until(() => workers() === 1)
  assert.equal((await post('approve')).status, 409)
  assert.equal((await task()).action, 'pause')
  assert.equal((await post('pause')).status, 200)
  await f.until(async () => (await task()).status === 'paused')
  assert.equal((await task()).reason, 'Pausa solicitada por el operador')

  assert.equal((await post('resume')).status, 200)
  await f.until(() => workers() === 2)
  ui.child.kill('SIGTERM')
  assert.deepEqual(await once(ui.child, 'exit'), [0, null])
  assert.ok(!existsSync(ui.socket))
  assert.match(ui.output(), /approve app-1 por alice/)
  rmSync(join(f.temp, 'hold-worker'))
  await f.until(() => f.rows('app-1')[0].status === 'review')

  const next = await f.ui()
  const { body: { tasks: [row] } } = await next.call('/api/tasks')
  assert.equal(row.action, null)
  assert.ok(row.blocks.length > 2 && row.blocks.every(block => block.state === 'done'))
  assert.match((await next.call('/api/tasks/app-1/diff')).body.diff, /\+edited/)
})

test('an action that Crew refuses is not reported as accepted', async t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  // The recorded contract no longer matches, so approving only records the refusal.
  const path = join(f.root, '.git/crew-runs/app-1/state.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  state.task.checks = [['true']]
  writeFileSync(path, JSON.stringify(state))
  const ui = await f.ui({ CREW_UI_APPROVALS: '1' })
  assert.equal((await ui.call('/api/tasks/app-1/approve', { method: 'POST' })).status, 409)
  assert.ok(!f.agents().some(agent => agent.role === 'worker'))
})

test('a run with other files never passes for the request it copies', async t => {
  const f = fixture(t)
  assert.equal(f.request('app-1').status, 0)
  const path = join(f.root, '.git/crew-runs/app-1/state.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  state.task.files = ['src/other.js']
  writeFileSync(path, JSON.stringify(state))
  const ui = await f.ui({ CREW_UI_APPROVALS: '1' })
  const { body } = await ui.call('/api/tasks/app-1')
  assert.deepEqual([body.action, body.plan], [null, null])
  assert.equal((await ui.call('/api/tasks/app-1/approve', { method: 'POST' })).status, 409)
})

test('the page never shows or changes a run from another source', async t => {
  const f = fixture(t, { answer: 'null' })
  assert.equal(f.request('app-1').status, 1)
  for (const id of ['app-1', 'app-2']) {
    writeFileSync(join(f.temp, 'task.json'), JSON.stringify({
      id, title: 'Private issue', files: ['src/catalogo.js'], checks: [['true']], workflow: { mode: 'supervised', criteria: ['Private criterion'] },
    }))
    assert.equal(f.crew('run', join(f.temp, 'task.json')).status, 0)
  }
  const ui = await f.ui({ CREW_UI_APPROVALS: '1' })
  const list = await ui.call('/api/tasks')
  assert.deepEqual(list.body.tasks.map(row => [row.task, row.action, row.blocks]), [['app-1', null, []]])
  assert.doesNotMatch(list.text + (await ui.call('/api/tasks/app-1')).text, /Private/)
  assert.equal((await ui.call('/api/tasks/app-1/approve', { method: 'POST' })).status, 409)
  assert.equal((await ui.call('/api/tasks/app-1/diff')).status, 409)
  assert.equal((await ui.call('/api/tasks/app-2')).status, 404)
})

test('the page refuses unsafe settings and a socket in use', async t => {
  const f = fixture(t)
  for (const settings of [
    { CREW_UI_SOCKET: 'ui.sock' }, { CREW_UI_ORIGIN: 'http://crew.example.test' }, { CREW_UI_ORIGIN: 'https://crew.example.test/' },
    { CREW_UI_ADMIN_USERS: '' }, { CREW_UI_ADMIN_USERS: '*' }, { CREW_UI_ADMIN_USERS: 'alice,' }, { CREW_UI_APPROVALS: 'yes' },
  ]) {
    assert.equal((await f.ui(settings)).child.exitCode, 1, JSON.stringify(settings))
  }
  // Whoever can rename a parent directory can replace the socket.
  mkdirSync(join(f.temp, 'shared/crew'), { recursive: true, mode: 0o700 })
  chmodSync(join(f.temp, 'shared'), 0o777)
  assert.match((await f.ui({ CREW_UI_SOCKET: join(f.temp, 'shared/crew/ui.sock') })).output(), /no es privado/)
  writeFileSync(join(f.temp, 'ui.sock'), 'mine')
  assert.match((await f.ui()).output(), /en uso/)
  rmSync(join(f.temp, 'ui.sock'))
  const first = await f.ui()
  assert.match((await f.ui()).output(), /en uso/)
  first.child.kill('SIGKILL')
  await once(first.child, 'exit')
  assert.equal((await (await f.ui()).call('/api/tasks')).status, 200)
})
