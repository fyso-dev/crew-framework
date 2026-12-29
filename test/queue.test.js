import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { queueStatus, runQueue, validateManifest } from '../src/queue.js'
import { BusyError, runState } from '../src/run-state.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

function entry(id, priority = 0, dependsOn = []) {
  return {
    id, revision: 'v1', priority, dependsOn,
    task: { title: 'Update ' + id, files: ['app.txt'], checks: [[process.execPath, '-e', '']] },
  }
}

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'crew-queue-test-'))
  const root = join(realpathSync(temp), 'repo')
  const bin = join(temp, 'bin')
  const manifestPath = join(temp, 'queue.json')
  const trace = join(temp, 'calls.jsonl')
  mkdirSync(root)
  mkdirSync(bin)
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  t.after(() => {
    try {
      // Git lists the primary worktree first.
      const records = git('worktree', 'list', '--porcelain', '-z').split('\0\0')
      for (const record of records.slice(1)) {
        const [field] = record.split('\0')
        if (!field.startsWith('worktree ')) continue
        const worktree = field.slice('worktree '.length)
        if (worktree !== root) git('worktree', 'remove', '--force', worktree)
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  git('config', 'commit.gpgSign', 'false')
  writeFileSync(join(root, 'app.txt'), 'baseline')
  git('add', 'app.txt')
  git('commit', '-m', 'Baseline')
  const directory = join(root, git('rev-parse', '--git-common-dir'), 'crew-runs')
  writeFileSync(join(bin, 'codex'), '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs')
const planning = process.argv.includes('read-only')
process.stdin.resume()
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.QUEUE_TRACE, JSON.stringify({ planning, cwd: process.cwd() }) + '\n')
  if (planning) console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Update app.txt' } }))
  else fs.appendFileSync('app.txt', '\nimplemented')
  console.log(JSON.stringify({ type: 'turn.completed' }))
})
`, { mode: 0o700 })

  function crew(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 12000,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, QUEUE_TRACE: trace },
    })
    assert.ifError(result.error)
    return result
  }

  return {
    root, directory, git, crew, manifestPath,
    calls: () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse),
    setManifest: manifest => writeFileSync(manifestPath, JSON.stringify(manifest)),
  }
}

function ok(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

test('rejects invalid contracts and DAGs and orders ties by input', () => {
  assert.throws(() => validateManifest({ tasks: [entry('A'), entry('A')] }), /repetido/)
  assert.throws(() => validateManifest({ tasks: [entry('A', 0, ['B'])] }), /inexistente/)
  assert.throws(() => validateManifest({ tasks: [entry('A', 0, ['B']), entry('B', 0, ['A'])] }), /Ciclo/)
  assert.throws(() => validateManifest({ tasks: [{ ...entry('A'), task: {} }] }), /Missing task title/)
  const { tasks } = validateManifest({ tasks: [entry('C'), entry('B', 1), entry('A')] })
  assert.deepEqual(tasks.map(task => task.id), ['B', 'C', 'A'])
})

test('CLI advances independent work while a plan waits and gates on explicit integrated acceptance', t => {
  const repo = fixture(t)
  const { directory, git, crew, manifestPath } = repo
  const initial = git('rev-parse', 'HEAD')
  const A = entry('A', 10)
  A.task.workflow = { criteria: ['Update app.txt'] }
  repo.setManifest({ base: 'refs/heads/main', tasks: [A, entry('B', 20, ['A']), entry('C')] })
  const run = () => ok(crew('queue', 'run', manifestPath, '--once'))
  const status = () => Object.fromEntries(queueStatus(repo).map(row => [row.id, row]))
  run()
  const { A: a, B: b, C: c } = status()
  assert.deepEqual([a.status, b.status, c.status], ['awaiting-approval', 'blocked', 'review'])
  const aRun = runState(directory, a.runId)
  const cRun = runState(directory, c.runId)
  assert.deepEqual(repo.calls().map(call => call.cwd), [aRun.read().workspace.cwd, cRun.read().workspace.cwd])
  run()
  assert.equal(repo.calls().length, 2)

  assert.notEqual(crew('queue', 'accept', 'A', initial).status, 0)
  ok(crew('approve', a.runId))
  assert.notEqual(crew('queue', 'accept', 'A', initial).status, 0)
  const reviewed = aRun.read()
  reviewed.task.architecture ??= { pinned: true }
  aRun.save(reviewed)
  const { cwd, branch } = reviewed.workspace
  assert.equal(status().A.status, 'review')

  const app = join(cwd, 'app.txt')
  const reviewedBytes = readFileSync(app)
  writeFileSync(app, 'changed after review')
  git('-C', cwd, 'add', 'app.txt')
  const wrongTree = git('-C', cwd, 'write-tree')
  const wrongCommit = git('commit-tree', wrongTree, '-p', initial, '-m', 'Unreviewed change')
  git('update-ref', 'refs/heads/main', wrongCommit, initial)
  const rejected = crew('queue', 'accept', 'A', wrongCommit)
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /árbol revisado/)
  run()
  assert.equal(status().B.status, 'blocked')
  git('update-ref', 'refs/heads/main', initial, wrongCommit)
  writeFileSync(app, reviewedBytes)
  git('-C', cwd, 'add', 'app.txt')
  git('-C', cwd, 'commit', '-m', 'Implement A')
  const integrated = git('rev-parse', branch)
  assert.notEqual(crew('queue', 'accept', 'A', integrated).status, 0)
  git('merge', '--ff-only', branch)
  const laterCommit = git('commit-tree', git('rev-parse', integrated + '^{tree}'), '-p', integrated, '-m', 'Same tree, different parent')
  git('update-ref', 'refs/heads/main', laterCommit, integrated)
  assert.notEqual(crew('queue', 'accept', 'A', laterCommit).status, 0)
  git('update-ref', 'refs/heads/main', integrated, laterCommit)
  run()
  assert.equal(status().B.status, 'blocked')
  ok(crew('queue', 'accept', 'A', integrated))
  assert.match(ok(crew('queue', 'status')), /A@v1.*accepted/)
  git('update-ref', 'refs/heads/main', initial, integrated)
  run()
  assert.equal(status().B.status, 'blocked')
  assert.equal(repo.calls().length, 3)
  git('update-ref', 'refs/heads/main', integrated, initial)
  run()
  assert.equal(status().B.status, 'review')
  assert.equal(runState(directory, b.runId).read().workspace.base, integrated)
  run()
  assert.equal(repo.calls().length, 4)
})

test('exclusive owner and durable reservation prevent duplicate launches', async t => {
  const repo = fixture(t)
  const manifest = { tasks: [entry('A')] }
  const [entryA] = validateManifest(manifest).tasks
  const store = runState(repo.directory, entryA.runId)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let calls = 0
  const options = {
    ...repo,
    async agent({ cwd }) {
      calls++
      started.resolve()
      await release.promise
      writeFileSync(join(cwd, 'app.txt'), 'implemented')
    },
  }
  const running = runQueue(options, manifest, { once: true })
  try {
    await Promise.race([started.promise, running])
    assert.equal(store.read().phase, 'active')
    await assert.rejects(runQueue(options, manifest, { once: true }), BusyError)
  } finally {
    release.resolve()
    await running
  }

  // Represent a previously persisted active run whose owner disappeared.
  store.save({ ...store.read(), phase: 'active', outcome: null })
  await runQueue(options, manifest, { once: true })
  assert.equal(store.read().phase, 'interrupted')
  assert.equal(calls, 1)
})
