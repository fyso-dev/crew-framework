import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../../crew.mjs', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'crew-memory-lab-'))
const project = join(root, 'project')
const other = join(root, 'other')
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' }).trim()
const memory = (...args) => run('memory', '--state-root', project, ...args)
const search = (...args) => JSON.parse(memory('search', ...args, 'checkpoint'))

try {
  for (const path of [project, other]) {
    mkdirSync(path)
    run('init', '--state-root', path)
  }
  const source = join(root, 'note.md')
  writeFileSync(source, 'Resume from the last checkpoint.\n')
  const id = memory('add', 'first-task', 'Checkpoint recovery', source)
  assert.equal(search('--task', 'first-task').length, 1)
  assert.equal(search('--task', 'second-task').length, 0)
  assert.equal(memory('promote', id, 'Verified recovery'), 'medium')
  assert.equal(search('--task', 'second-task').length, 1)
  const otherMemory = (...args) => run('memory', '--state-root', other, ...args)
  const otherId = otherMemory('add', 'other-task', 'Independent checkpoint', source)
  assert.equal(otherMemory('promote', otherId, 'Verified elsewhere'), 'medium')
  assert.deepEqual(JSON.parse(otherMemory('search', 'checkpoint')).map(note => new URL(note.file).pathname),
    ['/' + otherId + '.md'])
  assert.deepEqual(search('--task', 'second-task').map(note => new URL(note.file).pathname),
    ['/' + id + '.md'])
  assert.equal(memory('promote', id, 'Reused in a separate task'), 'long')
  const expiring = memory('add', 'second-task', 'Expiring checkpoint', source)
  const file = join(project, '.crew', 'memory', 'active', expiring + '.md')
  writeFileSync(file, readFileSync(file, 'utf8').replace(/"expiresAt":\d+/, '"expiresAt":1'))
  assert.deepEqual(JSON.parse(memory('prune')), [expiring])
  assert.deepEqual(JSON.parse(memory('prune', '--apply')), [expiring])
  memory('archive', id)
  assert.deepEqual(search('--task', 'second-task'), [])
  console.log('Markdown memory lab passed with QMD')
} finally {
  rmSync(root, { recursive: true, force: true })
}
