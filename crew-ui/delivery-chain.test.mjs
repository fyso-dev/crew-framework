import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { git } from '../factory/src/github.js'
import { runDeliveryChain } from './delivery-chain.mjs'
import { flowViews, startFlow } from './flows.mjs'
import { waitForFlow } from './session-wait.mjs'
import { writeJson } from './operator.mjs'

const sha = text => createHash('sha256').update(text).digest('hex')
const spec = { steps: [{ status: 'build', agent: 'developer', engine: 'factory' }], after: [] }
const plan = { flow: 'delivery', tasks: [{ task: 'one', prompt: 'Private goal 1' }, { task: 'two', prompt: 'Private goal 2' }] }

// Exercise Git, private files, locks and real launch preflight. Stand in for
// the external scheduler and an approved Factory delivery without starting a model.
async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-chain-')))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const state = join(workspace, '.crew')
  const sessionId = randomUUID()
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Crew', GIT_AUTHOR_EMAIL: 'crew@example.invalid', GIT_COMMITTER_NAME: 'Crew', GIT_COMMITTER_EMAIL: 'crew@example.invalid' }
  const repo = (...args) => git(workspace, args, { env, input: '' })
  repo('init', '--template=', '--object-format=sha1', '-qb', 'main')
  await mkdir(join(workspace, '.git/info'))
  await writeFile(join(workspace, '.git/info/exclude'), '/.crew/\n')
  const tree = repo('mktree')
  const seed = repo('commit-tree', tree, '-m', 'seed')
  repo('update-ref', 'HEAD', seed)
  await writeJson(join(state, 'factory.json'), { operatorDelivery: { engine: 'factory', commit: 'local' },
    task: { scope: { allow: ['src/**'], protected: ['tests/**'] }, checks: [['node', 'verify.mjs']] } })
  await writeJson(join(state, 'agents/developer.md'), {})
  await writeJson(join(state, 'workflow.json'), { labels: { build: 'Develop', done: 'Finished' },
    roles: { build: 'developer' }, transitions: { unset: ['build'] }, flowPolicy: { allowedPaths: [['build']] } })
  await writeJson(join(state, 'flows.json'), { delivery: spec })
  await writeJson(join(state, 'scheduler/engine.json'), { kind: 'external' })
  const dir = join(state, 'delivery-chains')
  const chainId = sha(JSON.stringify([sessionId, plan.flow, plan.tasks.map(({ task, prompt }) => [task, prompt])]))
  const file = join(dir, chainId + '.json')
  const saved = async () => JSON.parse(await readFile(file, 'utf8'))
  const events = []
  const operations = {
    async startFlow({ task, flow, guard, onReserve }) {
      events.push('start ' + task)
      await guard(spec)
      const runId = randomUUID()
      await onReserve(runId)
      return { task, runId, flow }
    },
    async waitForFlow(state, { task, runId }) {
      events.push('wait ' + task)
      return { task, runId, flow: plan.flow, status: 'completed' }
    },
    async commitFactoryFlow({ task, runId, authorize }) {
      assert.equal(await authorize(), true)
      const base = repo('rev-parse', 'HEAD')
      const commit = repo('commit-tree', tree, '-p', base, '-m', 'Crew Factory delivery: ' + task)
      assert.equal(await authorize(), true)
      repo('update-ref', 'HEAD', commit, base)
      events.push('commit ' + task)
      const receipt = { version: 1, task, runId, commit, tree, verification: { review: 'approved', checksPassed: 2 },
        completedAt: new Date().toISOString() }
      await writeJson(join(workspace, '.git/crew-commit-receipts', sha(task + '\0' + runId) + '.json'), receipt)
      return receipt
    },
  }
  const options = { workspace, state, sessionId, authorize: async () => true }
  const run = (args = plan, overrides) => runDeliveryChain({ ...options, args, ...overrides }, operations)
  return { options, operations, repo, seed, dir, file, saved, chainId, events, run }
}

test('one private ordered chain survives competing requests and a lost final response', async t => {
  const { run, events, chainId, file, saved, seed, repo } = await fixture(t)
  const [reply, second] = await Promise.all([run(), run({ ...plan, timeout_s: 20 })])
  assert.equal(reply.status, 'completed')
  assert.equal(reply.chainId, chainId)
  assert.deepEqual(second, reply)
  assert.deepEqual(await run({ chainId }), reply)
  assert.deepEqual(events, ['start one', 'wait one', 'commit one', 'start two', 'wait two', 'commit two'])
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const record = await saved()
  assert.equal(record.seed, seed)
  assert.equal(record.branch, 'refs/heads/main')
  assert.equal(repo('rev-parse', 'HEAD'), reply.tasks[1].commit)
  assert.equal(repo('rev-parse', 'HEAD^'), reply.tasks[0].commit)
  assert.equal(repo('rev-parse', 'HEAD^^'), seed)
  assert.deepEqual(record.tasks.map(({ prompt, startedAt, committedAt, ...row }, i) => {
    assert.equal(prompt, plan.tasks[i].prompt)
    assert.ok(record.createdAt <= startedAt && startedAt <= committedAt && committedAt <= record.updatedAt)
    assert.equal(row.review, 'approved')
    assert.equal(row.checksPassed, 2)
    return row
  }), reply.tasks)
  assert.doesNotMatch(JSON.stringify(reply), /Private goal|prompt|sessionId/)
  await assert.rejects(run({ chainId }, { sessionId: randomUUID() }))
  record.tasks[1].prompt = 'replaced'
  await writeJson(file, record)
  await assert.rejects(run({ chainId }))
})

test('a timeout and a human decision retain the exact run, including a lost commit acknowledgment', async t => {
  const { operations, run, chainId, events } = await fixture(t)
  const { waitForFlow, commitFactoryFlow } = operations
  let status = 'running'
  operations.waitForFlow = async (...args) => ({ ...await waitForFlow(...args), status, timedOut: status === 'running' })
  const first = await run()
  assert.equal(first.status, 'waiting')
  status = 'approval'
  const paused = await run({ chainId })
  assert.equal(paused.status, 'blocked')
  assert.deepEqual(paused.tasks.map(row => row.status), ['blocked', 'queued'])
  assert.equal(paused.tasks[0].runId, first.tasks[0].runId)
  assert.deepEqual(events, ['start one', 'wait one', 'wait one'])
  status = 'completed'
  operations.commitFactoryFlow = async args => {
    await commitFactoryFlow(args)
    throw Error('secret raw provider detail')
  }
  const interrupted = await run({ chainId })
  assert.equal(interrupted.status, 'blocked')
  assert.doesNotMatch(JSON.stringify(interrupted), /secret/)
  operations.commitFactoryFlow = commitFactoryFlow
  const final = await run({ chainId })
  assert.equal(final.status, 'completed')
  assert.equal(final.tasks[0].runId, first.tasks[0].runId)
  assert.deepEqual(events.filter(event => !event.startsWith('wait')), ['start one', 'commit one', 'start two', 'commit two'])
})

test('interrupting an active native wait leaves the same external run pending and resumable', async t => {
  const { operations, options, saved, run, chainId } = await fixture(t)
  const controller = new AbortController()
  operations.startFlow = startFlow
  operations.waitForFlow = (...args) => {
    const waiting = waitForFlow(...args)
    setImmediate(() => controller.abort())
    return waiting
  }
  const pending = await run(plan, { signal: controller.signal })
  assert.equal(controller.signal.aborted, true)
  assert.equal(pending.status, 'waiting')
  assert.deepEqual(pending.tasks.map(row => row.status), ['running', 'queued'])
  const [view] = await flowViews(options.state, { task: 'one' })
  assert.equal(view.runId, pending.tasks[0].runId)
  const record = await saved()
  assert.equal(record.tasks[0].runId, view.runId)
  assert.equal(record.tasks[0].status, 'running')
  assert.equal(record.status, 'waiting')
  const again = await runDeliveryChain({ ...options, args: { chainId, timeout_s: 1 } })
  assert.deepEqual(again, pending)
  assert.equal((await flowViews(options.state)).length, 1)
})

test('an existing reservation differing only by case prevents the entire chain from starting', async t => {
  const { run, events, options, file } = await fixture(t)
  const prior = await startFlow({ ...options, flow: plan.flow, task: 'TwO', prompt: 'Another job' })
  await assert.rejects(run())
  assert.deepEqual(events, [])
  await assert.rejects(stat(file), { code: 'ENOENT' })
  assert.deepEqual((await flowViews(options.state)).map(row => row.runId), [prior.runId])
})

test('a case collision arising after preflight blocks the reservation inside the launch guard', async t => {
  const { run, operations, options } = await fixture(t)
  const launch = operations.startFlow
  operations.startFlow = async args => {
    await startFlow({ ...options, flow: plan.flow, task: 'OnE', prompt: 'Independent launch' })
    return launch(args)
  }
  const reply = await run()
  assert.equal(reply.status, 'blocked')
  assert.deepEqual(reply.tasks, [{ task: 'one', status: 'blocked' }, { task: 'two', status: 'queued' }])
})

test('every task is checked before any reservation and private state rejects unsafe redirects', async t => {
  const { run, dir, events, file, chainId, options } = await fixture(t)
  const [a, b] = plan.tasks
  const invalid = [a, { ...b, prompt: 'é'.repeat(901) }, { ...b, prompt: ' ' }, { ...b, task: 'bad-2-dev' }, { ...b, extra: 1 }]
  for (const args of [
    ...invalid.map(last => ({ ...plan, tasks: [a, last] })), { ...plan, tasks: [a] },
    { ...plan, tasks: Array.from({ length: 15 }, (_, i) => ({ task: 't' + i, prompt: 'go' })) },
    { ...plan, timeout_s: null }, { ...plan, timeout_s: 601 }, { ...plan, chainId }, { ...plan, shell: true }, { chainId },
  ]) await assert.rejects(run(args))
  await symlink(join(options.state, 'factory.json'), file)
  await assert.rejects(run())
  await chmod(dir, 0o755)
  await assert.rejects(run())
  assert.deepEqual(events, [])
})

test('lost authority or changed template and branch stop the active task before any commit', async t => {
  const { run, operations, events, chainId, options, repo } = await fixture(t)
  let active = true
  const authorize = async () => active
  const commit = operations.commitFactoryFlow
  operations.commitFactoryFlow = args => { active = false; return commit(args) }
  await assert.rejects(run(plan, { authorize }), /authorized/)
  assert.deepEqual(events, ['start one', 'wait one'])
  await assert.rejects(run({ chainId }, { authorize }), /authorized/)
  operations.commitFactoryFlow = commit
  const path = join(options.state, 'flows.json')
  await writeJson(path, { delivery: { ...spec, steps: [{ ...spec.steps[0], instruction: 'changed' }] } })
  assert.equal((await run({ chainId })).status, 'blocked')
  await writeJson(path, { delivery: spec })
  repo('branch', 'other')
  repo('symbolic-ref', 'HEAD', 'refs/heads/other')
  assert.equal((await run({ chainId })).status, 'blocked')
  assert.deepEqual(events, ['start one', 'wait one'])
})
