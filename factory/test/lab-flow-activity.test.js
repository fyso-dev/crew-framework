import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { checkedOperatorActivity, readActivity } from '../evals/lab/evidence/activity.mjs'

function fixture(t, { mismatch = false, stageAttempt, omitStartRunId = false, badRunBase = false } = {}) {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'crew-flow-activity-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const crew = join(project, '.crew')
  const operator = join(crew, 'operator-chat')
  const git = join(project, '.git')
  const task = 'inventory'
  const attemptId = '11111111-2222-4333-8444-555555555555'
  const factoryAttemptId = stageAttempt ?? attemptId
  const runId = '4b82e979-6a8e-40e3-8117-32ebdaaf5f10'
  const id = 'flow-' + createHash('sha256').update(task).digest('hex').slice(0, 8) + '-' + factoryAttemptId
  for (const path of [operator, join(crew, 'flows', 'factory'), join(git, 'crew-runs'), join(git, 'crew-runs', id), join(git, 'crew-requests', id)])
    mkdirSync(path, { recursive: true, mode: 0o700 })
  const startedAt = Date.now() - 1000
  const jobId = randomUUID()
  const startOutput = { task, flow: 'delivery', attemptId: null, ...(omitStartRunId ? {} : { runId }) }
  const job = { id: jobId, scope: 'global', status: 'running', startedAt,
    tools: [
      { name: 'mcp__crew__crew_start_flow', status: 'ok', output: JSON.stringify(startOutput) },
      { name: 'mcp__crew__crew_wait_flow', status: 'pending', input: JSON.stringify({ task, attemptId: factoryAttemptId }) },
    ] }
  writeFileSync(join(operator, 'jobs.json'), JSON.stringify({ workspace: project, jobs: [job] }), { mode: 0o600 })
  writeFileSync(join(crew, 'flows', task + '.json'), JSON.stringify({ task, flow: 'delivery', jobId: attemptId,
    dagu: { runId }, timeline: [{ jobId: attemptId }, ...(stageAttempt ? [{ jobId: stageAttempt }] : [])] }), { mode: 0o600 })
  writeFileSync(join(crew, 'flows', 'factory', task + '.json'), JSON.stringify({ task, attemptId: mismatch ? randomUUID() : factoryAttemptId,
    id, step: 1, finished: false, approvalMode: 'supervised', usage: [] }), { mode: 0o600 })
  const base = 'a'.repeat(40)
  const request = { id, base, scopeAgent: { provider: 'claude', model: 'sonnet' }, scopeTools: [{ name: 'Read', status: 'ok' }] }
  writeFileSync(join(git, 'crew-requests', id, 'state.json'), JSON.stringify(request), { mode: 0o600 })
  writeFileSync(join(git, 'crew-runs', id, 'state.json'), JSON.stringify({ task: { id }, workspace: { base: badRunBase ? 'b'.repeat(40) : base }, phase: 'active',
    checkpoint: { stage: 'executing' } }), { mode: 0o600 })
  const events = [
    { id, type: 'tool', provider: 'claude', role: 'plan', name: 'Glob', status: 'ok' },
    { id, type: 'tool', provider: 'claude', role: 'worker', name: 'Edit', status: 'ok' },
    { id, type: 'tool', provider: 'claude', role: 'review', name: 'Grep', status: 'error' },
    { id, type: 'activity', role: 'plan', message: 'private prompt text must not surface' },
  ]
  writeFileSync(join(git, 'crew-runs', id + '.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 })
  return { project, jobId, id, runId }
}

test('operator activity follows a verified flow and reports only allowlisted stage tools', async t => {
  const fx = fixture(t)
  const activity = await readActivity({ project: fx.project, jobId: fx.jobId })
  assert.equal(activity.status, 'running')
  assert.equal(activity.delivered, false)
  assert.deepEqual(activity.factoryLinks, [{ task: 'inventory', runId: fx.runId,
    attemptId: '11111111-2222-4333-8444-555555555555', requestId: fx.id }])
  assert.deepEqual(activity.roles, [
    { role: 'operator', tools: [
      { name: 'mcp__crew__crew_start_flow', calls: 1, ok: 1, errors: 0 },
      { name: 'mcp__crew__crew_wait_flow', calls: 1, ok: 0, errors: 0 },
    ] },
    { role: 'scope', tools: [{ name: 'Read', calls: 1, ok: 1, errors: 0 }] },
    { role: 'plan', tools: [{ name: 'Glob', calls: 1, ok: 1, errors: 0 }] },
    { role: 'worker', tools: [{ name: 'Edit', calls: 1, ok: 1, errors: 0 }] },
    { role: 'review', tools: [{ name: 'Grep', calls: 1, ok: 0, errors: 1 }] },
  ])
  assert.equal(JSON.stringify(activity).includes('private prompt text'), false)
})

test('flow tools are omitted when the snapshot does not match the launched attempt', async t => {
  const fx = fixture(t, { mismatch: true })
  const activity = await readActivity({ project: fx.project, jobId: fx.jobId })
  assert.deepEqual(activity.roles, [{ role: 'operator', tools: [
    { name: 'mcp__crew__crew_start_flow', calls: 1, ok: 1, errors: 0 },
    { name: 'mcp__crew__crew_wait_flow', calls: 1, ok: 0, errors: 0 },
  ] }])
})

test('Factory stage may be a later attempt in the same verified flow', async t => {
  const fx = fixture(t, { stageAttempt: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })
  const activity = await readActivity({ project: fx.project, jobId: fx.jobId })
  assert.ok(activity.roles.some(row => row.role === 'plan'))
  assert.ok(activity.roles.some(row => row.role === 'worker'))
  assert.ok(activity.roles.some(row => row.role === 'review'))
})

test('a serialized wait input can link a flow when start has no usable run id', async t => {
  const fx = fixture(t, { stageAttempt: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', omitStartRunId: true })
  const activity = await readActivity({ project: fx.project, jobId: fx.jobId })
  assert.ok(activity.roles.some(row => row.role === 'plan'))
  assert.ok(activity.roles.some(row => row.role === 'worker'))
  assert.ok(activity.roles.some(row => row.role === 'review'))
})

test('Factory links are omitted when the run state base differs from its request', async t => {
  const fx = fixture(t, { badRunBase: true })
  const activity = await readActivity({ project: fx.project, jobId: fx.jobId })
  assert.deepEqual(activity.factoryLinks, [])
  assert.equal(activity.roles.some(row => ['scope', 'plan', 'worker', 'review'].includes(row.role)), false)
})

test('symlinked private journals are not followed', async t => {
  const fx = fixture(t)
  const journal = join(fx.project, '.git', 'crew-runs', fx.id + '.jsonl')
  const target = journal + '.saved'
  renameSync(journal, target)
  symlinkSync(target, journal)
  const activity = await readActivity({ project: fx.project, jobId: fx.jobId })
  assert.deepEqual(activity.roles, [{ role: 'operator', tools: [
    { name: 'mcp__crew__crew_start_flow', calls: 1, ok: 1, errors: 0 },
    { name: 'mcp__crew__crew_wait_flow', calls: 1, ok: 0, errors: 0 },
  ] }])
})

test('two verified sessions for one role retain both tool counts and pass the report validator', async t => {
  const fx = fixture(t)
  const claudeConfig = realpathSync(mkdtempSync(join(tmpdir(), 'crew-flow-claude-')))
  t.after(() => rmSync(claudeConfig, { recursive: true, force: true }))
  const previousConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = claudeConfig
  t.after(() => {
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfig
  })

  const session = 'developer-run'
  const sessionIds = [
    '11111111-aaaa-4bbb-8ccc-111111111111',
    '22222222-bbbb-4ccc-8ddd-222222222222',
  ]
  const operator = join(fx.project, '.crew', 'operator-chat')
  const launchDirectory = join(operator, 'launches')
  mkdirSync(launchDirectory, { mode: 0o700 })
  writeFileSync(join(operator, 'sessions.json'), JSON.stringify({ [session]: { dev: sessionIds } }), { mode: 0o600 })
  const projectFolder = join(claudeConfig, 'projects', fx.project.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projectFolder, { recursive: true, mode: 0o700 })
  const calls = [
    { name: 'Read', id: 'read-call' },
    { name: 'Edit', id: 'edit-call' },
  ]
  for (const [index, sessionId] of sessionIds.entries()) {
    writeFileSync(join(launchDirectory, `${session}-${sessionId}.json`), JSON.stringify({
      ticket: session, sessionId, provider: 'claude', agent: 'developer', root: fx.project, cwd: fx.project,
      adapter: 'claude', spawnedAt: new Date().toISOString(),
    }), { mode: 0o600 })
    const call = calls[index]
    const transcript = [
      { sessionId, cwd: fx.project, type: 'assistant', message: { content: [
        { type: 'tool_use', id: call.id, name: call.name, input: {} },
      ] } },
      { sessionId, cwd: fx.project, type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: call.id, content: [{ type: 'text', text: 'completed' }] },
      ] } },
    ]
    writeFileSync(join(projectFolder, sessionId + '.jsonl'), transcript.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 })
  }
  const jobPath = join(operator, 'jobs.json')
  const data = JSON.parse(readFileSync(jobPath, 'utf8'))
  const job = data.jobs[0]
  job.tools.push(...sessionIds.map(sessionId => ({
    name: 'mcp__crew__crew_start_project_session', status: 'ok',
    output: JSON.stringify({ session, sessionId, agent: 'developer' }),
  })))
  writeFileSync(jobPath, JSON.stringify(data), { mode: 0o600 })

  const activity = await readActivity({ project: fx.project, jobId: fx.jobId })
  const developers = activity.roles.filter(row => row.role === 'developer')
  assert.equal(developers.length, 1)
  assert.deepEqual(developers[0].tools, [
    { name: 'Edit', calls: 1, ok: 1, errors: 0 },
    { name: 'Read', calls: 1, ok: 1, errors: 0 },
  ])
  assert.deepEqual(checkedOperatorActivity({ version: 1, projectTree: fx.project, roles: activity.roles }, fx.project)
    .filter(row => row.role === 'developer'), [
      { role: 'developer', name: 'Edit', calls: 1, ok: 1, errors: 0 },
      { role: 'developer', name: 'Read', calls: 1, ok: 1, errors: 0 },
    ])
})
