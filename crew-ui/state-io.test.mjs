// A state file that cannot be parsed is kept aside, never read as empty and written over.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { area, readRegistry, recordProjectChat, recordSession } from './operator.mjs'

const id = '11111111-2222-4333-8444-555555555555'
const truncated = '{"ETP-1":{"chat":[],"dev":["secret-prompt'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'crew-state-io-'))
  const state = join(root, '.crew')
  await mkdir(area(state), {recursive:true})
  const logged = []
  t.mock.method(console, 'error', (...args) => { logged.push(args.join(' ')) })
  t.after(() => rm(root, {recursive:true, force:true}))
  return {root, state, logged}
}
const kept = async (state, name) => (await readdir(area(state))).filter(file => file.startsWith(name + '.bad-'))

test('a truncated registry is kept aside, logged without its content, and the new session is saved', async t => {
  const f = await setup(t)
  await writeFile(join(area(f.state), 'sessions.json'), truncated)
  await recordSession(f.state, 'ETP-2', 'dev', id)
  const [bad, ...more] = await kept(f.state, 'sessions.json')
  assert.deepEqual(more, [])
  assert.equal(await readFile(join(area(f.state), bad), 'utf8'), truncated)
  assert.equal(f.logged.length, 1)
  assert.ok(f.logged[0].includes('sessions.json') && f.logged[0].includes(bad))
  assert.ok(!f.logged[0].includes('secret-prompt'))
  assert.deepEqual((await readRegistry(f.state))['ETP-2'].dev, [id])
})

test('a reader leaves a damaged registry in place and logs it once', async t => {
  const f = await setup(t)
  const path = join(area(f.state), 'sessions.json')
  await writeFile(path, '[]')
  assert.deepEqual(Object.keys(await readRegistry(f.state)), [])
  assert.deepEqual(Object.keys(await readRegistry(f.state)), [])
  assert.equal(await readFile(path, 'utf8'), '[]')
  assert.deepEqual(await kept(f.state, 'sessions.json'), [])
  assert.equal(f.logged.length, 1)
})

test('a missing registry is silent, and an unreadable one is never replaced', async t => {
  const f = await setup(t)
  assert.deepEqual(Object.keys(await readRegistry(f.state)), [])
  assert.deepEqual(f.logged, [])
  const path = join(area(f.state), 'sessions.json')
  await mkdir(path)
  await assert.rejects(recordSession(f.state, 'ETP-2', 'dev', id), {code:'EISDIR'})
  assert.deepEqual(await readdir(path), [])
  assert.deepEqual(await kept(f.state, 'sessions.json'), [])
})

test('a truncated project conversation is kept before a new one is written', async t => {
  const f = await setup(t)
  await writeFile(join(area(f.state), 'project-chat.json'), truncated)
  await recordProjectChat(f.state, f.root, id)
  const [bad] = await kept(f.state, 'project-chat.json')
  assert.equal(await readFile(join(area(f.state), bad), 'utf8'), truncated)
  assert.deepEqual(JSON.parse(await readFile(join(area(f.state), 'project-chat.json'), 'utf8')).sessions, [id])
})
