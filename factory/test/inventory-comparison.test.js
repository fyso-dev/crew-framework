import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readActivity } from '../evals/lab/evidence/activity.mjs'
import { readComparisonMetrics } from '../evals/lab/evidence/comparison-metrics.mjs'
import { observeFactoryExecution } from '../evals/lab/evidence/factory-execution.mjs'
import { normalizedRegressionChecks, publicRegressionCheck } from '../evals/lab/evidence/regression-check.mjs'
import { compareOperatorRuns, compareReports } from '../evals/lab/evidence/compare.mjs'
import { verifyDelivery } from '../evals/lab/evidence/delivery.mjs'
import { operatorSuffix } from '../evals/lab/evidence/operator.mjs'
import { fixedNames, sourceNames } from '../evals/lab/evidence/source.mjs'
import { readSnapshot } from '../evals/lab/evidence/snapshot.mjs'
import { complexInventory, reference } from '../evals/lab/inventory/case.mjs'
import { flatTree, sha } from '../evals/lab/isolation.mjs'

const checkout = fileURLToPath(new URL('../../', import.meta.url))
const lab = join(checkout, 'factory', 'evals', 'lab.mjs')

async function archive(root, model) {
  const path = join(root, model)
  const options = { env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, CI: '1' }, encoding: 'utf8', timeout: 30_000 }
  const result = spawnSync(process.execPath, [lab, '--operator', '--provider', 'claude', '--requirement', 'inventario-completo',
    '--delivery', 'commit', '--planner-model', model, '--crew-root', checkout, '--out', path, '--json'], options)
  assert.equal(result.status, 0, result.stderr)
  const prepared = JSON.parse(result.stdout)
  const { project, seed: base } = prepared
  const contents = await reference('T05')
  for (const [name, text] of Object.entries(contents)) writeFileSync(join(project, name), text)
  for (const args of [['add', '--', ...sourceNames], ['commit', '-qm', 'Sealed fixture']]) {
    const git = spawnSync('git', args, { ...options, cwd: project })
    assert.equal(git.status, 0, git.stderr)
  }
  const write = (file, data) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 })
  }
  write(join(path, 'operator.json'), { ...prepared, mode: 'operator-live' })
  const startedAt = Date.now() - 10_000
  const time = ms => new Date(startedAt + ms).toISOString()
  const task = 'inventory'
  const attemptId = randomUUID(), runId = randomUUID(), jobId = randomUUID()
  const requestId = 'flow-' + sha(task).slice(0, 8) + '-' + attemptId
  const chat = join(project, '.crew', 'operator-chat')
  write(join(chat, 'project-status.md'), 'Fixture verified')
  write(join(chat, 'jobs.json'), { workspace: project, jobs: [{
    id: jobId, startedAt, scope: 'global', status: 'done', text: complexInventory.request + operatorSuffix('commit'),
    ms: model === 'sonnet' ? 8000 : 6000,
    usage: { input: 10, cacheCreation: 20, cacheRead: 30, output: 40 },
    tools: [{ name: 'crew_start_flow', status: 'ok', output: JSON.stringify({ task, runId }) },
      { name: 'crew_commit_flow', status: 'ok' }, { name: 'crew_publish_project_status', status: 'ok' }],
  }] })
  const directory = join(project, '.crew', 'flows')
  write(join(directory, task + '.json'), {
    task, flow: task, engine: 'dagu', status: 'completed', steps: [{ engine: 'factory' }],
    dagu: { runId, name: 'crew-' + runId.replaceAll('-', ''), status: 'succeeded', stepId: null },
    createdAt: time(1000), updatedAt: time(5000),
    timeline: [{ event: 'succeeded', step: 1, jobId: attemptId }, { event: 'completed', step: 1, jobId: attemptId }],
  })
  write(join(directory, 'factory', task + '.json'), {
    task, id: requestId, attemptId, step: 1, status: 'review', finished: true, changedFiles: sourceNames, applied: sourceNames, base,
  })
  const tree = flatTree(readSnapshot(project, [...fixedNames, ...sourceNames]))
  const candidate = { base, tree, version: 1, digest: sha(tree) }
  const { task: { checks } } = JSON.parse(readFileSync(join(project, '.crew', 'factory.json')))
  const metrics = input => ({ input, cached: 3, output: 2 })
  write(join(project, '.git', 'crew-requests', requestId, 'state.json'), {
    id: requestId, base, time: time(-500), files: sourceNames, scopeAgent: { provider: 'claude', model: 'claude-' + model + '-5-6' },
    scopeTools: [{ name: 'Read', status: 'ok' }], usage: metrics(model === 'sonnet' ? 50 : 20),
  })
  const runs = join(project, '.git', 'crew-runs')
  write(join(runs, requestId, 'state.json'), {
    task: { id: requestId, files: sourceNames, checks }, workspace: { base }, phase: 'review',
    outcome: { type: 'review', attempt: 1, files: sourceNames, candidate },
    lastReview: { verdict: 'approved', findings: [], attempt: 1, candidate },
  })
  const rows = [
    { type: 'planning' }, { type: 'activity', role: 'plan', reportedModel: 'claude-' + model + '-5-6' },
    { type: 'usage', ...metrics(model === 'sonnet' ? 70 : 30) }, { type: 'workflow-plan' },
    { type: 'attempt' }, { type: 'activity', reportedModel: 'claude-sonnet-5-6' },
    { type: 'scope' }, { type: 'usage', ...metrics(80) },
    ...checks.flatMap(command => [{ type: 'check', command, candidate }, { type: 'checked', command, candidate }]),
    { type: 'reviewing', attempt: 1, candidate },
    { type: 'activity', role: 'review', reportedModel: 'claude-opus-5-6' }, { type: 'usage', ...metrics(90) },
    { type: 'review-verdict', verdict: 'approved', attempt: 1, candidate }, { type: 'review', attempt: 1, candidate },
  ]
  write(join(runs, requestId + '.jsonl'), rows.map((row, i) => JSON.stringify({ ...row, id: requestId, time: time(i * 10) })).join('\n') + '\n')
  await verifyDelivery({ project, out: dirname(prepared.report), native: {
    seed: base, crewCommit: prepared.crewCommit, requirement: prepared.requirement, delivery: 'commit',
    operatorDelivery: prepared.operatorDelivery, regressionCheck: prepared.regressionCheck, plannerModel: model, providerVersion: '2.1.358 (Claude Code)',
    published: true, request: complexInventory.request, jobDigest: sha(jobId),
  } })
  return { path, jobId, attemptId, base }
}

test('offline comparison revalidates two private archives and separates incomplete Factory from metrics', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-comparison-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const baseline = await archive(root, 'sonnet')
  const candidate = await archive(root, 'haiku')
  const out = join(root, 'comparison')
  const report = await compareOperatorRuns({ baseline: baseline.path, candidate: candidate.path, out })
  assert.deepEqual(report.samples, { baseline: 1, candidate: 1 })
  assert.equal(report.conditions.checkProfile, 'http-sqlite')
  assert.equal(report.baseline.accepted, true)
  assert.equal(report.candidate.accepted, true)
  assert.deepEqual(report.totals.input, { before: 350, after: 280, difference: -70, percent: -20 })
  assert.equal(report.baseline.roles.worker.tokens.input, 80)
  assert.equal(report.baseline.roles.scope.elapsedMs, 500)
  assert.equal(report.baseline.factoryCoverage, 'single')
  assert.equal(report.baseline.roles.operator.models, null)
  assert.deepEqual(report.roleChanges.scope.input, { before: 50, after: 20, difference: -30, percent: -60 })
  assert.throws(() => compareReports(report.baseline, { ...report.candidate, factory: 'absent' }), /requiere que Factory/)
  const older = { ...report.candidate, conditions: { ...report.candidate.conditions, checkProfile: 'historical' } }
  assert.throws(() => compareReports(report.baseline, older), /perfiles distintos/)
  assert.deepEqual(normalizedRegressionChecks([['node', 'verify.mjs']]), [['node', 'verify.mjs']])
  const check = publicRegressionCheck()
  assert.equal(normalizedRegressionChecks([check.checks[0], [process.execPath, '/foreign/regressions.mjs']], check.profile), null)
  const html = readFileSync(join(out, 'report.html'), 'utf8')
  const json = readFileSync(join(out, 'comparison.json'), 'utf8')
  assert.match(html, /Una corrida por variante/)
  assert.match(html, /Intervalo hasta planificación, incluido el arranque/)
  for (const value of [complexInventory.request, baseline.jobId, candidate.attemptId, root]) {
    assert.ok(!html.includes(value) && !json.includes(value))
  }
  await assert.rejects(compareOperatorRuns({ baseline: baseline.path, candidate: candidate.path, out }), /directorio privado nuevo/)
  const project = join(candidate.path, 'proyecto')
  const requestFolder = join(project, '.git', 'crew-requests', 'flow-00000000-' + randomUUID())
  mkdirSync(requestFolder, { mode: 0o700 })
  const { jobs: [job] } = JSON.parse(readFileSync(join(project, '.crew', 'operator-chat', 'jobs.json')))
  const activity = await readActivity({ project, jobId: job.id })
  const tree = flatTree(readSnapshot(project, [...fixedNames, ...sourceNames]))
  const options = { jobId: job.id, links: activity.factoryLinks, deliveredTree: tree }
  assert.equal(observeFactoryExecution(project, { ...options, regressionCheck: check.profile }).status, 'confirmed')
  assert.equal(observeFactoryExecution(project, {
    ...options, regressionCheck: { ...check.profile, command: 'f'.repeat(64) },
  }).status, 'indeterminate', 'two successful commands cannot prove the wrong public checks profile')
  const partial = readComparisonMetrics({ project, job, activity }, {
    factory: observeFactoryExecution(project, { ...options, regressionCheck: check.profile }),
    agentTools: [
      { role: 'worker', name: 'Bash', calls: 5, errors: 1 },
      { role: 'operator', name: 'crew_start_flow', calls: 2, errors: 0 },
    ],
  })
  assert.equal(partial.factoryCoverage, 'partial')
  assert.equal(partial.roles.worker.tools, null, 'aggregated tool calls do not belong to the selected request')
  assert.deepEqual(partial.roles.operator.tools, [{ name: 'crew_start_flow', calls: 2, errors: 0 }])
  assert.deepEqual(partial.total, { input: null, cached: null, output: null })
  assert.equal(partial.roles.worker.tokens.input, 80)
})
