import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runTask } from '../src/engine.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-engine-test-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const worktrees = []
  t.after(() => {
    for (const cwd of worktrees) git('worktree', 'remove', '--force', cwd)
    rmSync(root, { recursive: true, force: true })
  })
  git('init', '-b', 'main')
  writeFileSync(join(root, 'app.js'), 'original')
  git('add', 'app.js')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')

  const events = []
  function log(event) {
    events.push(event)
    if (event.type === 'workspace') {
      // Only remove a worktree registered with this test's private repository.
      worktrees.push(event.cwd)
    }
  }

  const task = {
    id: 'sample',
    title: 'Update app',
    files: ['app.js'],
    checks: [[process.execPath, '-e', 'console.log("x".repeat(5000))']]
  }
  const agent = async ({ cwd }) => writeFileSync(join(cwd, 'app.js'), 'updated')
  const run = (overrides = {}) => runTask({ root, task, log, agent, ...overrides })
  return { root, run, task, events }
}

test('checks isolated changes, bounds output and preserves the candidate on duplicate runs', async t => {
  const { root, run, events } = fixture(t)
  const result = await run()
  assert.equal(result.branch, 'crew/sample')
  assert.deepEqual(result.files, ['app.js'])
  assert.equal(events.find(event => event.type === 'checked').output.length, 4096)
  await assert.rejects(run(), /already exists/)
  assert.equal(readFileSync(join(root, 'app.js'), 'utf8'), 'original')
  assert.equal(readFileSync(join(result.cwd, 'app.js'), 'utf8'), 'updated')
})

test('rejects invalid contracts before creating a worktree', async t => {
  const { run, task, events } = fixture(t)
  for (const invalid of [{ id: '../escape' }, { files: ['../outside'] }, { checks: [] }]) {
    await assert.rejects(run({ task: { ...task, ...invalid } }), /Invalid|Expected/)
  }
  assert.deepEqual(events, [])
})

test('blocks untracked files outside scope before executing checks', async t => {
  const { run, events } = fixture(t)
  const agent = async ({ cwd }) => writeFileSync(join(cwd, 'extra.txt'), 'unexpected')
  await assert.rejects(run({ agent }), /Out of scope: extra.txt/)
  assert.equal(events.some(event => event.type === 'check'), false)
})

test('checks scope again after verification', async t => {
  const { run, task } = fixture(t)
  task.checks = [[process.execPath, '-e', 'require("node:fs").writeFileSync("extra.txt", "")']]
  await assert.rejects(run(), /Out of scope: extra.txt/)
})

test('a failed check stops execution and keeps the workspace available for inspection', async t => {
  const { run, task, events } = fixture(t)
  task.checks.unshift([process.execPath, '-e', 'process.exit(2)'])
  await assert.rejects(run(), /Check failed/)
  assert.equal(events.filter(event => event.type === 'check').length, 1)
  const { cwd } = events.find(event => event.type === 'workspace')
  assert.equal(readFileSync(join(cwd, 'app.js'), 'utf8'), 'updated')
})
