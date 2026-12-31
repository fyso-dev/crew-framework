import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { hasEvents } from '../src/events.js'
import { queueDirectory, queueStatus, runQueue, validateManifest } from '../src/queue.js'
import { BusyError, runState } from '../src/run-state.js'
import { writeFakeCli } from '../test-support/fake-cli.js'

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
  writeFakeCli(join(bin, 'codex'), String.raw`
const fs = require('node:fs')
const planning = process.argv.includes('read-only')
process.stdin.resume()
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', () => {
  const independentReviewer = planning && prompt.startsWith('Review this checked candidate')
  const role = independentReviewer ? 'reviewer' : planning ? 'planner' : 'worker'
  fs.appendFileSync(process.env.QUEUE_TRACE, JSON.stringify({ role, args: process.argv.slice(2), prompt, cwd: process.cwd() }) + '\n')
  if (role === 'planner') console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Update app.txt' } }))
  else if (role === 'reviewer') console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ verdict: 'approved', findings: [] }) } }))
  else fs.appendFileSync('app.txt', '\nimplemented')
  console.log(JSON.stringify({ type: 'turn.completed' }))
})
`)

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
  assert.deepEqual(repo.calls().map(call => call.role), ['planner', 'worker', 'worker', 'reviewer'])
  git('update-ref', 'refs/heads/main', integrated, initial)
  run()
  assert.equal(status().B.status, 'review')
  assert.equal(runState(directory, b.runId).read().workspace.base, integrated)
  run()
  assert.deepEqual(repo.calls().map(call => call.role), ['planner', 'worker', 'worker', 'reviewer', 'worker'])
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

test('CLI leaves a reservation without run state or events in intervention', t => {
  const repo = fixture(t)
  const { directory, git, crew, manifestPath } = repo
  const manifest = { base: 'refs/heads/main', tasks: [entry('A')] }
  const validated = validateManifest(manifest)
  const [{ runId }] = validated.tasks
  const base = git('rev-parse', 'HEAD')
  repo.setManifest(manifest)
  const queueDir = queueDirectory(directory)
  mkdirSync(join(queueDir, 'state'), { recursive: true })
  const queue = runState(queueDir, 'state')
  queue.save({ base: manifest.base, manifest: validated, definitions: {}, reserved: { [runId]: { base } }, accepted: {} })
  const store = runState(directory, runId)
  assert.equal(store.read(), null)
  assert.equal(hasEvents(directory, runId), false)

  const intervention = /A@v1 · queue-\w+ · intervention · Reserva sin estado de ejecución/
  assert.match(ok(crew('queue', 'status')), intervention)
  ok(crew('queue', 'run', manifestPath, '--once'))
  assert.match(ok(crew('queue', 'status')), intervention)
  assert.equal(store.read(), null)
  assert.equal(hasEvents(directory, runId), false)
  assert.deepEqual(queue.read().reserved, { [runId]: { base } })
})

test('CLI cannot manually accept an integrated delivery candidate', t => {
  const repo = fixture(t)
  const { directory, git, crew, manifestPath } = repo
  const task = entry('A')
  task.task.workflow = { mode: 'auto', criteria: ['Update app.txt'] }
  task.task.delivery = { repository: 'owner/repo', base: 'main', title: 'Update app' }
  const manifest = { base: 'refs/heads/main', tasks: [task, entry('B', 0, ['A'])] }
  repo.setManifest(manifest)
  // A local origin makes publication fail before any network access.
  git('remote', 'add', 'origin', directory)
  ok(crew('queue', 'run', manifestPath, '--once'))
  const [{ runId }] = validateManifest(manifest).tasks
  const store = runState(directory, runId)
  const reviewed = store.read()
  const { outcome, phase, workspace } = reviewed
  assert.equal(phase, 'review')
  const { tree, base } = outcome.candidate
  assert.equal(base, workspace.base)
  const sha = git('commit-tree', tree, '-p', base, '-m', 'Integrate reviewed delivery')
  git('merge', '--ff-only', sha)
  assert.equal(git('rev-parse', 'HEAD'), sha)

  const rejected = crew('queue', 'accept', 'A', sha)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /La entrega requiere un merge verificado del PR/)
  assert.deepEqual(runState(queueDirectory(directory), 'state').read().accepted, {})

  const publication = {
    stage: 'inspected', status: 'merged', ci: 'none', reason: 'Merge verificado.', mergeSha: sha,
  }
  const delivery = { sha, pr: { sha, base: 'main' } }
  const dependentStatus = () => queueStatus(repo).find(row => row.id === 'B').status
  store.save({ ...reviewed, delivery, publication })
  assert.equal(dependentStatus(), 'blocked')
  store.save({ ...reviewed, delivery, publication: { ...publication, humanMergeVerified: 'true' } })
  assert.equal(dependentStatus(), 'blocked')
  store.save({ ...reviewed, delivery, publication: { ...publication, humanMergeVerified: true } })
  assert.equal(dependentStatus(), 'blocked')
  assert.match(queueStatus(repo).find(row => row.id === 'A').reason, /crew publish/)
})

test('supervised queue workflow plans first, then verifies an independent approval', t => {
  const repo = fixture(t)
  const task = entry('S')
  task.task.workflow = { criteria: ['app.txt contains implemented'] }
  repo.setManifest({ tasks: [task] })
  ok(repo.crew('queue', 'run', repo.manifestPath, '--once'))

  const status = () => queueStatus(repo)[0]
  assert.equal(status().status, 'awaiting-approval')
  assert.deepEqual(repo.calls().map(call => call.role), ['planner'])
  const run = runState(repo.directory, status().runId).read()
  assert.equal(run.plan, 'Update app.txt')
  assert.equal(run.workerAttempts ?? 0, 0)

  // As recorded before the network option existed: it still matches its reservation and stays offline.
  const { runId } = status()
  for (const name of [join(runId, 'state.json'), join(runId, 'initial-plan.json'), runId + '.jsonl']) {
    const path = join(repo.directory, name)
    const recorded = readFileSync(path, 'utf8')
    assert.match(recorded, /,"network":true/, name)
    writeFileSync(path, recorded.replaceAll(',"network":true', ''))
  }
  assert.equal(status().status, 'awaiting-approval')

  ok(repo.crew('approve', status().runId))
  assert.equal(status().status, 'review')
  const calls = repo.calls()
  assert.ok(calls[1].args.includes('sandbox_workspace_write.network_access=false'))
  assert.deepEqual(calls.map(call => call.role), ['planner', 'worker', 'reviewer'])
  assert.equal(calls[1].cwd, calls[2].cwd)
  assert.ok(calls[2].args.includes('read-only'))
  assert.match(calls[2].prompt, /Review this checked candidate/)
  assert.match(calls[2].prompt, /app\.txt contains implemented/)

  const log = readFileSync(join(repo.directory, status().runId + '.jsonl'), 'utf8')
    .trim().split('\n').map(JSON.parse)
  const attempt = log.find(event => event.type === 'attempt')
  const reviewing = log.find(event => event.type === 'reviewing')
  const verdict = log.find(event => event.type === 'review-verdict')
  assert.equal(attempt.attempt, 1)
  assert.deepEqual([reviewing.attempt, reviewing.provider, reviewing.model], [1, 'codex', 'gpt-6.2-sol'])
  assert.deepEqual([verdict.attempt, verdict.verdict, verdict.findings.length], [1, 'approved', 0])
})

test('auto queue workflow reaches reviewed state with approved review metadata', t => {
  const repo = fixture(t)
  const task = entry('A')
  task.task.workflow = { criteria: ['app.txt contains implemented'], mode: 'auto' }
  repo.setManifest({ tasks: [task] })
  ok(repo.crew('queue', 'run', repo.manifestPath, '--once'))

  assert.equal(queueStatus(repo)[0].status, 'review')
  const calls = repo.calls()
  assert.deepEqual(calls.map(call => call.role), ['planner', 'worker', 'reviewer'])
  assert.equal(new Set(calls.map(call => call.cwd)).size, 1)
  const state = runState(repo.directory, queueStatus(repo)[0].runId).read()
  assert.equal(state.workerAttempts, 1)
  assert.equal(state.lastReview.verdict, 'approved')
  assert.equal(state.lastReview.attempt, 1)
})
