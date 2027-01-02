import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { captureCandidate } from '../factory/src/candidate.js'
import { templateVersion } from './flows.mjs'
import { commitFactoryFlow } from './factory-commit.mjs'

const task = 'inventory'
const checkedFiles = ['README.md', 'regression.json', 'service.mjs']
const checks = [['node', 'verify.mjs'], ['node', 'check-contract.mjs']]
const steps = [{ status: 'dev', agent: 'developer', engine: 'factory' }]
const shellPath = path => "'" + path.replaceAll("'", "'\\''") + "'"
const mandate = { engine: 'factory', commit: 'local' }
const criteria = ['The inventory module exposes an implementation.']
const workflow = { mode: 'auto', criteria, planner: { provider: 'claude', model: 'sonnet' },
  worker: { provider: 'claude', model: 'sonnet' }, reviewer: { provider: 'claude', model: 'opus' }, maxAttempts: 2 }

function fixture(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crew-native-factory-commit-')))
  const workspace = join(directory, 'project')
  const state = join(workspace, '.crew')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const write = (path, data, mode = 0o600) => {
    mkdirSync(dirname(path), { mode: 0o700, recursive: true })
    writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data), { mode })
  }
  const git = (...args) => execFileSync('git', args, {
    cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LANG: 'C' },
  }).trim()
  git('init', '-q', '-b', 'main', '--object-format=sha1', '--template=')
  git('config', 'user.name', 'Factory commit fixture')
  git('config', 'user.email', 'crew-test@example.test')
  git('config', 'commit.gpgSign', 'false')
  git('config', 'core.hooksPath', '.git/hooks')
  write(join(workspace, '.git', 'info', 'exclude'), '/.crew/\n')
  write(join(workspace, 'AGENTS.md'), 'Follow the project scope.\n', 0o644)
  write(join(workspace, 'verify.mjs'), 'process.exitCode = 0\n', 0o644)
  git('add', '--', 'AGENTS.md', 'verify.mjs')
  git('commit', '-qm', 'Seed')
  const base = git('rev-parse', 'HEAD')
  write(join(workspace, 'README.md'), '# Inventory\n', 0o644)
  write(join(workspace, 'regression.json'), '[]\n', 0o644)
  write(join(workspace, 'service.mjs'), 'export const inventory = new Map()\n', 0o644)
  const captured = captureCandidate({ cwd: workspace, branch: 'main', base })
  assert.deepEqual(captured.files, checkedFiles)
  const { candidate } = captured

  const runId = randomUUID()
  const attemptId = randomUUID()
  const requestId = 'flow-' + createHash('sha256').update(task).digest('hex').slice(0, 8) + '-' + attemptId
  const started = Date.now() - 2000
  const time = offset => new Date(started + offset).toISOString()
  const author = { title: 'Implement inventory', goal: 'Provide the requested inventory module.' }
  const plan = 'Create the scoped module and run the local verifier.'
  const factoryWorkspace = { cwd: join(directory, 'finished-factory-worktree'), base, branch: 'crew/' + requestId }
  const factoryPolicy = {
    planApproval: 'automatic', operatorDelivery: mandate,
    task: { scope: { allow: checkedFiles, protected: ['AGENTS.md', 'verify.mjs'], deny: [] },
      checks, workflow: { ...workflow, criteria: undefined } },
  }
  const flow = { task, flow: 'delivery', engine: 'dagu', status: 'completed', step: 1, jobId: attemptId,
    steps, after: [], version: templateVersion(steps, []), createdAt: time(0), updatedAt: time(1500),
    dagu: { runId, name: 'crew-' + runId.replaceAll('-', ''), status: 'succeeded', stepId: null, iteration: 0 },
    timeline: ['queued', 'running', 'succeeded', 'completed'].map((event, i) =>
      ({ event, step: 1, status: 'dev', jobId: attemptId, attemptId, at: time(i * 500) })),
  }
  const history = [
    { type: 'plan', checks, files: checkedFiles, workflow },
    { type: 'workspace', ...factoryWorkspace },
    { type: 'workflow-plan', message: plan },
    { type: 'attempt', attempt: 1, provider: 'claude', model: 'sonnet' },
    ...checks.flatMap(command => [{ type: 'check', command, candidate }, { type: 'checked', command, candidate }]),
    { type: 'reviewing', attempt: 1, provider: 'claude', model: 'opus', candidate },
    { type: 'review-verdict', attempt: 1, provider: 'claude', model: 'opus', verdict: 'approved', findings: [], candidate },
    { type: 'review', attempt: 1, files: checkedFiles, candidate, ...factoryWorkspace },
  ]
  const snapshot = { id: requestId, task, attemptId, step: 1, base, status: 'review', finished: true,
    approvalMode: 'automatic', applied: checkedFiles, files: checkedFiles, changedFiles: checkedFiles }
  write(join(state, 'factory.json'), factoryPolicy)
  write(join(state, 'flows', task + '.json'), flow)
  write(join(state, 'flows', 'factory', task + '.json'), snapshot)
  const request = join(workspace, '.git', 'crew-requests', requestId, 'state.json')
  const runDirectory = join(workspace, '.git', 'crew-runs')
  write(request, { id: requestId, base, ...author, files: checkedFiles, criteria, phase: 'starting', time: time(200) })
  const runState = join(runDirectory, requestId, 'state.json')
  const journal = join(runDirectory, requestId + '.jsonl')
  write(runState, {
    task: { id: requestId, title: author.title + '\nRequest: ' + author.goal, files: checkedFiles, checks, workflow },
    workspace: factoryWorkspace, plan, phase: 'review', attempt: 1, workerAttempts: 1,
    outcome: { type: 'review', attempt: 1, files: checkedFiles, candidate, ...factoryWorkspace },
    lastReview: { attempt: 1, provider: 'claude', model: 'opus', verdict: 'approved', findings: [], candidate },
  })
  const writeJournal = rows => write(journal, rows.map((row, i) => JSON.stringify({ id: requestId, time: time(i * 100), ...row })).join('\n') + '\n')
  writeJournal(history)
  return {
    args: { workspace, state, task, runId }, workspace, state, base, candidate, history, factoryPolicy, flow, git, write,
    writeJournal, snapshot, request, runState, runDirectory,
    hook: (script, name = 'pre-commit') => write(join(workspace, '.git', 'hooks', name), '#!/bin/sh\n' + script, 0o700),
    originalEvidence: [request, runState, journal, join(state, 'flows', task + '.json'), join(state, 'flows', 'factory', task + '.json')],
  }
}

test('commits an applied and checked Factory candidate once and returns the same receipt on retry', async t => {
  const f = fixture(t)
  const original = f.originalEvidence.map(path => readFileSync(path))
  const hookTree = join(f.workspace, '.git', 'successful-hook-tree')
  f.hook('git write-tree >> ' + shellPath(hookTree) + '\n')
  const first = await commitFactoryFlow(f.args)
  assert.equal(first.alreadyCommitted, false)
  assert.deepEqual(first.verification, { review: 'approved', checksPassed: checks.length })
  assert.doesNotMatch(JSON.stringify(first), /verify\.mjs|check-contract\.mjs/)
  assert.equal(first.tree, f.candidate.tree)
  assert.deepEqual([...first.files].sort(), checkedFiles)
  assert.equal(f.git('rev-parse', 'HEAD'), first.commit)
  assert.equal(f.git('rev-parse', 'HEAD^'), f.base)
  assert.equal(f.git('rev-parse', 'HEAD^{tree}'), f.candidate.tree)
  assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), '1')
  assert.equal(f.git('status', '--porcelain'), '')
  const retry = await commitFactoryFlow(f.args)
  assert.deepEqual(retry, { ...first, alreadyCommitted: true })
  assert.equal(readFileSync(hookTree, 'utf8'), f.candidate.tree + '\n')
  assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), '1')
  const directory = join(f.workspace, '.git', 'crew-commit-receipts')
  const receipts = readdirSync(directory).filter(name => name.endsWith('.json'))
  assert.equal(receipts.length, 1)
  const record = JSON.parse(readFileSync(join(directory, receipts[0]), 'utf8'))
  assert.deepEqual(record.verification, first.verification)
  assert.equal(record.tree, first.tree)
  assert.doesNotMatch(JSON.stringify(record), /verify\.mjs|check-contract\.mjs/)
  assert.deepEqual(f.originalEvidence.map(path => readFileSync(path)), original)
})

test('respects Git branch names with Unicode and plus signs without accepting detached or non-branch refs', async t => {
  const f = fixture(t)
  const name = 'feature/café+stock'
  f.git('branch', '-m', name)
  const ref = f.git('symbolic-ref', 'HEAD')
  f.git('checkout', '-q', '--detach')
  await assert.rejects(commitFactoryFlow(f.args))
  f.git('update-ref', 'refs/notes/delivery', f.base)
  f.git('symbolic-ref', 'HEAD', 'refs/notes/delivery')
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  f.git('symbolic-ref', 'HEAD', ref)
  const receipt = await commitFactoryFlow(f.args)
  assert.equal(f.git('symbolic-ref', 'HEAD'), ref)
  assert.equal(f.git('rev-parse', ref), receipt.commit)
  assert.equal(f.git('rev-parse', 'HEAD^'), f.base)
  assert.equal(receipt.tree, f.candidate.tree)
})

test('a delivery cannot advance the branch after the operator loses authorization during a hook', async t => {
  const f = fixture(t)
  const marker = join(f.workspace, '.git', 'ran-commit-hook')
  f.hook('echo ran > ' + shellPath(marker) + '\n')
  const authorize = async () => !existsSync(marker)
  await assert.rejects(commitFactoryFlow({ ...f.args, authorize }), /authorized/)
  assert.ok(existsSync(marker))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  assert.equal(f.git('diff', '--cached', '--name-only'), '')
  assert.equal(existsSync(join(f.workspace, '.git', 'crew-commit-receipts')), false)
})

test('only the reserved first local integration step can commit the exact reviewed candidate', async t => {
  const f = fixture(t)
  const integration = ['pr', 'integrate']
  const localStages = { pr: ['node', 'open.mjs'], integrate: ['node', 'merge.mjs'] }
  const stages = [...steps, ...integration.map(status => ({ status, engine: 'local', agent: 'developer' }))]
  const path = join(f.state, 'flows', task + '.json')
  const policy = join(f.state, 'factory.json')
  const jobId = randomUUID()
  const event = { event: 'running', step: 2, status: 'pr', agent: 'developer', session: task, sessionId: randomUUID(),
    attemptId: jobId, jobId, at: new Date().toISOString() }
  const flow = { ...f.flow, steps: stages, localStages, version: templateVersion(stages, []), status: 'running',
    step: 2, session: task, sessionId: event.sessionId, jobId, timeline: [...f.flow.timeline.slice(0, -1), event],
    dagu: { ...f.flow.dagu, stepId: 'stage_2', status: 'waiting' } }
  const args = { ...f.args, stage: true, authorize: async () => true }
  await assert.rejects(commitFactoryFlow(args))
  f.write(policy, { ...f.factoryPolicy, operatorDelivery: { ...mandate, integration } })
  f.write(join(f.state, 'workflow.json'), { labels: { dev: 'Build', pr: 'Open', integrate: 'Integrate' }, localStages })
  await assert.rejects(commitFactoryFlow(f.args))
  for (const patch of [{ step: 3 }, { jobId: randomUUID() }, { sessionId: randomUUID() }, { status: 'blocked' },
    { dagu: { ...flow.dagu, stepId: 'stage_3' } }, { dagu: { ...flow.dagu, pending: { kind: 'complete' } } },
    { timeline: [event] }, { status: 'queued', timeline: [...flow.timeline.slice(0, -1), { ...event, event: 'queued' }] },
    { localStages: { ...localStages, pr: ['node', 'other.mjs'] } }]) {
    f.write(path, { ...flow, ...patch })
    await assert.rejects(commitFactoryFlow(args))
  }
  f.write(path, flow)
  await assert.rejects(commitFactoryFlow({ ...args, authorize: undefined }))
  await assert.rejects(commitFactoryFlow({ ...args, authorize: async () => false }))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  const receipt = await commitFactoryFlow(args)
  assert.equal(receipt.alreadyCommitted, false)
  assert.equal(receipt.tree, f.candidate.tree)
  assert.equal((await commitFactoryFlow(args)).alreadyCommitted, true)
  assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), '1')
})

test('refuses changed delivery bytes and preserves an unrelated staged change', async t => {
  const f = fixture(t)
  const file = join(f.workspace, 'service.mjs')
  const bytes = readFileSync(file, 'utf8')
  f.write(file, bytes + 'export const lateChange = true\n')
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  f.write(file, bytes)
  f.write(join(f.workspace, 'owner.txt'), 'Unrelated staged work\n')
  f.git('add', '--', 'owner.txt')
  const staged = f.git('diff', '--cached', '--name-status')
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  assert.equal(f.git('diff', '--cached', '--name-status'), staged)
  assert.equal(f.git('show', ':owner.txt'), 'Unrelated staged work')
})

test('requires the exact terminal Dagu run, approval evidence and owner mandate', async t => {
  const f = fixture(t)
  const flow = join(f.state, 'flows', task + '.json')
  await assert.rejects(commitFactoryFlow({ ...f.args, runId: randomUUID() }))
  f.write(flow, { ...f.flow, dagu: { ...f.flow.dagu, status: 'waiting' } })
  await assert.rejects(commitFactoryFlow(f.args))
  for (const patch of [{ version: 'stale' }, { mergedOutside: true },
    { timeline: f.flow.timeline.slice(0, -1) }, { dagu: { ...f.flow.dagu, pending: true } }]) {
    f.write(flow, { ...f.flow, ...patch })
    await assert.rejects(commitFactoryFlow(f.args), /exact completed Factory/)
  }
  f.write(flow, f.flow)
  f.writeJournal(f.history.filter(event => event.type !== 'checked'))
  await assert.rejects(commitFactoryFlow(f.args))
  f.writeJournal(f.history.filter(event => event.type !== 'checked' || event.command === checks[0]))
  await assert.rejects(commitFactoryFlow(f.args))
  f.writeJournal(f.history)
  const policy = join(f.state, 'factory.json')
  f.write(policy, { ...f.factoryPolicy, task: { ...f.factoryPolicy.task, checks: [['node', 'another-check.mjs']] } })
  await assert.rejects(commitFactoryFlow(f.args))
  f.write(policy, { ...f.factoryPolicy, operatorDelivery: undefined })
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
})

test('requires the original request and a complete journal for the same approved tree', async t => {
  const f = fixture(t)
  const request = JSON.parse(readFileSync(f.request, 'utf8'))
  f.write(f.request, { ...request, base: '0'.repeat(40) })
  await assert.rejects(commitFactoryFlow(f.args), /request does not match/)
  f.write(f.request, request)
  f.writeJournal(f.history.map(row => row.type === 'checked' ? { ...row, id: 'another-run' } : row))
  await assert.rejects(commitFactoryFlow(f.args), /Invalid private run journal/)
  f.writeJournal(f.history.map(row => row.type === 'review' ?
    { ...row, candidate: { ...row.candidate, tree: '0'.repeat(40) } } : row))
  await assert.rejects(commitFactoryFlow(f.args), /review is not approved/)
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
})

test('refuses a valid Factory snapshot from a different attempt of the flow', async t => {
  const f = fixture(t)
  const earlierAttempt = randomUUID()
  const previousRun = f.snapshot.id.slice(0, -f.snapshot.attemptId.length) + earlierAttempt
  const earlier = JSON.parse(readFileSync(f.runState, 'utf8'))
  const request = JSON.parse(readFileSync(f.request, 'utf8'))
  f.write(join(f.runDirectory, previousRun, 'state.json'), { ...earlier, task: { ...earlier.task, id: previousRun } })
  f.write(join(f.workspace, '.git', 'crew-requests', previousRun, 'state.json'), { ...request, id: previousRun })
  f.write(join(f.runDirectory, previousRun + '.jsonl'), f.history
    .map(row => JSON.stringify({ ...row, id: previousRun, time: f.flow.createdAt })).join('\n') + '\n')
  const previousStage = { ...f.flow.timeline[2], jobId: earlierAttempt, attemptId: earlierAttempt }
  f.write(join(f.state, 'flows', task + '.json'), { ...f.flow, timeline: [previousStage, ...f.flow.timeline] })
  f.write(join(f.state, 'flows', 'factory', task + '.json'),
    { ...f.snapshot, attemptId: earlierAttempt, id: previousRun })
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
})

test('preserves an index lock acquired by another operation while a hook runs', async t => {
  const f = fixture(t)
  const lock = join(f.workspace, '.git', 'index.lock')
  f.hook("printf 'Other operation\n' > " + shellPath(lock) + '\n')
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  assert.equal(readFileSync(lock, 'utf8'), 'Other operation\n')
})

test('leaves HEAD unchanged when a pre-commit hook refuses the commit', async t => {
  const f = fixture(t)
  const marker = join(f.workspace, '.git', 'hook-ran')
  f.hook('printf "called\n" > ' + shellPath(marker) + '\nexit 1\n')
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  assert.ok(existsSync(marker), 'Git ran the configured hook')
})

test('leaves HEAD unchanged when a pre-commit hook stages a different tree', async t => {
  const f = fixture(t)
  const marker = join(f.workspace, '.git', 'hook-tree')
  f.hook("printf 'Changed by hook\n' > README.md\ngit add -- README.md && git write-tree > " + shellPath(marker) + '\n')
  await assert.rejects(commitFactoryFlow(f.args))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  const staged = readFileSync(marker, 'utf8').trim()
  assert.match(staged, /^[a-f0-9]{40}$/)
  assert.notEqual(staged, f.candidate.tree)
})


test('runs a standalone post-commit hook on the exact local delivery', async t => {
  const f = fixture(t)
  const marker = join(f.workspace, '.git', 'post-commit-tree')
  assert.equal(existsSync(join(f.workspace, '.git', 'hooks', 'pre-commit')), false)
  f.hook("git rev-parse HEAD 'HEAD^{tree}' > " + shellPath(marker) + '\n', 'post-commit')
  const result = await commitFactoryFlow(f.args)
  assert.equal(readFileSync(marker, 'utf8'), result.commit + '\n' + f.candidate.tree + '\n')
  assert.equal(f.git('rev-parse', 'HEAD'), result.commit)
  assert.equal(f.git('status', '--porcelain'), '')
})
