import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { envMinFreeGb, freeBytes, requireDiskSpace } from '../src/disk-space.js'
import { fixture } from '../test-support/request.js'

const GB = 1024 ** 3
// No test depends on the real disk: each reads injected values, or sets a minimum no disk can meet.
const impossible = '1000000000'
const volumes = free => ({ statfs: path => {
  if (!(path in free)) throw Object.assign(new Error('no such directory'), { code: 'ENOENT' })
  return { bavail: free[path] * GB / 4096, bsize: 4096 }
} })

test('the lowest of the volumes decides, and the refusal names what is missing', () => {
  requireDiskSpace(10, ['/a'], volumes({ '/a': 10 }))
  requireDiskSpace(10, ['/a'], volumes({ '/a': 11 }))
  assert.throws(() => requireDiskSpace(10, ['/a', '/b'], volumes({ '/a': 50, '/b': 3.25 })), error => {
    assert.equal(error.code, 'low_disk')
    assert.match(error.message, /hay 3,2 GB, el mínimo es 10 GB y faltan 6,8 GB\. No se inició nada\..*crew-factory clean/)
    return true
  })
  requireDiskSpace(undefined, ['/a'], volumes({}))
})

test('a missing directory counts as its parent, and a failed measurement never counts as enough', () => {
  assert.equal(freeBytes('/a/b/c', volumes({ '/a': 2 }).statfs), 2 * GB)
  const broken = { statfs: () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) } }
  assert.throws(() => requireDiskSpace(1, ['/a'], broken), { code: 'low_disk', message: /No se pudo medir.*permission denied/ })
})

test('CREW_MIN_FREE_GB must be a number above zero', () => {
  assert.equal(envMinFreeGb({}), undefined)
  assert.equal(envMinFreeGb({ CREW_MIN_FREE_GB: '' }), undefined)
  assert.equal(envMinFreeGb({ CREW_MIN_FREE_GB: '2.5' }), 2.5)
  for (const value of ['0', '-1', 'ten', ' ', 'Infinity']) {
    assert.throws(() => envMinFreeGb({ CREW_MIN_FREE_GB: value }), /CREW_MIN_FREE_GB/, value)
  }
})

const contract = extra => ({
  title: 'Edit the catalog', files: ['src/catalogo.js'], provider: 'codex', model: 'gpt-6-luna',
  checks: [[process.execPath, '-e', '']], ...extra,
})

function low(f) {
  f.env.CREW_MIN_FREE_GB = impossible
}

function refused(result) {
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /No hay espacio libre suficiente.*faltan/)
}

const succeeded = result => assert.equal(result.status, 0, result.stdout + result.stderr)
const state = (f, id, folder = 'crew-runs') => readFileSync(join(f.root, '.git', folder, id, 'state.json'), 'utf8')

test('run and request create nothing without enough space, and the same ID works later', t => {
  const f = fixture(t)
  const path = join(f.temp, 'task.json')
  writeFileSync(path, JSON.stringify(contract({ id: 'direct' })))
  low(f)
  refused(f.crew('run', path))
  refused(f.request('asked'))
  assert.equal(existsSync(join(f.root, '.git/crew-runs')), false)
  assert.equal(existsSync(join(f.root, '.git/crew-requests')), false)
  assert.equal(f.git('branch', '--list', 'crew/*'), '')
  assert.deepEqual(f.agents(), [])

  delete f.env.CREW_MIN_FREE_GB
  succeeded(f.crew('run', path))
  succeeded(f.request('asked'))

  const waiting = state(f, 'asked')
  low(f)
  refused(f.crew('approve', 'asked'))
  assert.equal(state(f, 'asked'), waiting)
  delete f.env.CREW_MIN_FREE_GB
  succeeded(f.crew('approve', 'asked'))
})

test('a paused run is not resumed without enough space', t => {
  const f = fixture(t)
  const ready = join(f.temp, 'ready')
  const path = join(f.temp, 'task.json')
  writeFileSync(path, JSON.stringify(contract({
    id: 'waiting', setup: [[process.execPath, '-e', 'process.exit(require("fs").existsSync(process.argv[1]) ? 0 : 1)', ready]],
    provider: undefined, model: undefined,
    workflow: { mode: 'auto', criteria: ['The catalog is edited.'], worker: { provider: 'codex', model: 'gpt-6-luna' } },
  })))
  assert.equal(f.crew('run', path).status, 1)
  writeFileSync(ready, '')
  const paused = state(f, 'waiting')
  low(f)
  refused(f.crew('resume', 'waiting'))
  assert.equal(state(f, 'waiting'), paused)
  delete f.env.CREW_MIN_FREE_GB
  succeeded(f.crew('resume', 'waiting'))
})

test('a queued task stays ready, not failed, until there is space', t => {
  const f = fixture(t)
  const manifest = join(f.temp, 'queue.json')
  writeFileSync(manifest, JSON.stringify({ tasks: [{ id: 'q1', revision: 'r1', task: contract() }] }))
  low(f)
  refused(f.crew('queue', 'run', manifest, '--once'))
  assert.deepEqual(JSON.parse(state(f, 'state', 'crew-queue')).reserved, {})
  assert.equal(f.git('branch', '--list', 'crew/*'), '')
  delete f.env.CREW_MIN_FREE_GB
  assert.match(f.crew('queue', 'status').stdout, /q1@r1.*ready/)
  succeeded(f.crew('queue', 'run', manifest, '--once'))
  assert.equal(f.agents().filter(agent => agent.role === 'worker').length, 1)
  rmSync(manifest)
})
