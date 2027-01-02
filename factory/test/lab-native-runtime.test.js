import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { nativeWorkPending, operatorExperiment, providerEnvironment, verifyFactoryPolicy } from '../evals/lab/evidence/operator.mjs'
import { readActivity } from '../evals/lab/evidence/activity.mjs'

test('pending native transcript tools keep names only and queued work keeps Crew running', async t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-activity-pending-')))
  const previous = process.env.CLAUDE_CONFIG_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    rmSync(project, { recursive: true, force: true })
  })
  const config = join(project, 'claude')
  process.env.CLAUDE_CONFIG_DIR = config
  const cwd = join(config, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const state = join(project, '.crew', 'operator-chat')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const id = 'f3de3d7d-ce85-40ce-a51b-4ff7747b5ece'
  const sessionId = '9dbc1880-bc43-4da0-9e48-7892c3ac49bb'
  const job = { id, sessionId, more: 1, status: 'running', scope: 'global', startedAt: Date.now() }
  const journal = join(state, 'jobs.json')
  const save = jobs => writeFileSync(journal, JSON.stringify({ workspace: project, jobs }), { mode: 0o600 })
  save([job])
  const event = { sessionId, cwd: project, type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Read', id: 'p1', input: { args: 'private-marker' } },
    { type: 'tool_use', name: 'mcp__crew__crew_commit_flow', id: 'p2', input: { repo: 'private-marker' } },
  ] } }
  writeFileSync(join(cwd, sessionId + '.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 })

  const activity = await readActivity({ project, jobId: id })
  assert.equal(activity.status, 'running')
  assert.deepEqual(activity.roles, [{ role: 'operator', tools: [
    { name: 'mcp__crew__crew_commit_flow', calls: 1, ok: 0, errors: 0 },
    { name: 'Read', calls: 1, ok: 0, errors: 0 },
  ] }])
  assert.doesNotMatch(JSON.stringify(activity), /private-marker/)
  assert.equal(nativeWorkPending(project), true)
  save([{ ...job, status: 'done' }, { scope: 'thread', task: 'sample', delegated: true, status: 'queued' }])
  assert.equal(nativeWorkPending(project), true)
  save([{ ...job, status: 'done' }])
  assert.equal(nativeWorkPending(project), false)
  await assert.rejects(verifyFactoryPolicy({ crewRoot: project, project }), /no confirmó entrega local por Factory/)
})


test('completed flows wait only for pending or queued completion jobs', t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-completion-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const directory = join(project, '.crew', 'flows')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const check = (statuses, pending) => {
    const flow = { status: 'completed', completionJobs: statuses.map(status => ({ status })) }
    writeFileSync(join(directory, 'delivery.json'), JSON.stringify(flow), { mode: 0o600 })
    assert.equal(nativeWorkPending(project), pending, statuses.join(', '))
  }
  check(['pending'], true)
  check(['dispatched'], false)
  check(['queued'], true)
  check(['dispatched', 'queued'], true)
  check(['dispatched', 'failed', 'skipped', 'unknown'], false)
})

test('the native Lab local commit uses isolated Git settings and keeps the Claude home', () => {
  const provider = { path: '/fixture/claude' }
  const files = providerEnvironment(provider)
  const commit = providerEnvironment(provider, true)
  assert.equal(commit.HOME, homedir())
  assert.equal(commit.CREW_CLAUDE_BIN, provider.path)
  const keys = Object.keys(commit).filter(name => name.startsWith('GIT_'))
  assert.deepEqual(Object.fromEntries(keys.map(name => [name, commit[name]])), {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
  })
  assert.ok(keys.every(name => !Object.hasOwn(files, name)))
  const go = providerEnvironment(provider, true, '/fixture/owner.env')
  assert.deepEqual(go, { ...commit, CREW_OPENCODE_GO_ENV_FILE: '/fixture/owner.env' })
  assert.equal(Object.hasOwn(go, 'OPENCODE_GO_API_KEY'), false)
})


test('integral native preparation pins both Factory checks and explains automatic verification', async t => {
  const root = mkdtempSync(join(tmpdir(), 'inventory-native-regression-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const crewRoot = fileURLToPath(new URL('../../', import.meta.url))
  const prepared = await operatorExperiment({ requirement: 'inventario-completo', delivery: 'commit',
    'crew-root': crewRoot, out: join(root, 'prepared') })
  const state = join(prepared.project, '.crew')
  const policy = JSON.parse(readFileSync(join(state, 'factory.json')))
  assert.deepEqual(policy.task.checks[0], ['node', 'verify.mjs'])
  assert.equal(policy.task.checks[1][0], process.execPath)
  assert.match(policy.task.checks[1][1], /\/regressions\.mjs$/)
  assert.match(prepared.regressionCheck.runtime, /^[a-f0-9]{64}$/)
  assert.match(readFileSync(join(state, 'goal.md'), 'utf8'), /64 KiB[\s\S]*regression.json por HTTP sobre SQLite[\s\S]*aceptación independiente/)
  await verifyFactoryPolicy({ crewRoot, project: prepared.project, regressionCheck: prepared.regressionCheck })
})
