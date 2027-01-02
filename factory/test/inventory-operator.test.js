import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { reference } from '../evals/lab/inventory/case.mjs'
import { flatTree, sha } from '../evals/lab/isolation.mjs'
import { readActivity } from '../evals/lab/evidence/activity.mjs'
import { observeFactoryExecution } from '../evals/lab/evidence/factory-execution.mjs'
import { verifyDelivery } from '../evals/lab/evidence/delivery.mjs'
import { nativeWorkPending, operatorRequestSuffix, operatorSuffix, verifyFactoryPolicy } from '../evals/lab/evidence/operator.mjs'
import { fixedNames, sourceNames } from '../evals/lab/evidence/source.mjs'
import { readSnapshot } from '../evals/lab/evidence/snapshot.mjs'

const factory = fileURLToPath(new URL('..', import.meta.url))
const checkout = join(factory, '..')
const lab = join(factory, 'evals/lab.mjs')
const delivery = join(factory, 'evals/lab/evidence/delivery.mjs')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'inventory-native-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, CI: '1' }
  const flags = ['--operator', '--provider', 'claude', '--requirement', 'inventario', '--crew-root', checkout]
  const call = (entry, args, expected, cwd = root) => {
    const result = spawnSync(process.execPath, [entry, ...args], { cwd, env, timeout: 30_000, encoding: 'utf8' })
    assert.equal(result.status, expected, result.error?.message ?? result.stderr)
    return result.stdout
  }
  return { root, flags, call, env }
}

test('native operator preparation creates the fixed Git seed, moves bootstrap sessions and never starts Claude', t => {
  const { root, flags, call } = fixture(t)
  const output = join(root, 'prepared')
  call(lab, ['--operator', '--provider', 'codex', '--requirement', 'inventario', '--out', output], 3)
  call(lab, [...flags, '--out', output, '--live'], 3)
  assert.ok(!existsSync(output))
  const spec = join(root, 'wrong-case.json')
  writeFileSync(spec, JSON.stringify({ case: 'inventario', ticket: 'T02', request: 'Add reservations' }))
  call(lab, ['--operator', '--provider', 'claude', '--requirement', spec, '--crew-root', checkout, '--out', output], 3)
  assert.ok(!existsSync(output))
  const result = JSON.parse(call(lab, [...flags, '--out', output, '--json'], 0))
  assert.equal(result.mode, 'prepare-only')
  assert.deepEqual(readdirSync(result.project).sort(), ['.crew', '.git', ...fixedNames].sort())
  const state = join(result.project, '.crew')
  assert.ok(!existsSync(join(state, 'live.log')))
  assert.ok(!existsSync(join(state, 'sessions')))
  assert.ok(existsSync(join(output, 'preparacion/live.log')))
  assert.ok(existsSync(join(output, 'preparacion/sessions')))
  assert.match(readFileSync(join(state, 'goal.md'), 'utf8'), /service\.mjs, regression\.json y README\.md/)
  assert.ok(!existsSync(result.report))
  assert.match(result.reopen, /ui --global --claude --state-root/)
  call(lab, [...flags, '--out', join(root, 'wrong-planner'), '--planner-model', 'haiku'], 3)
  const complex = ['--operator', '--provider', 'claude', '--requirement', 'inventario-completo',
    '--delivery', 'commit', '--crew-root', checkout]
  call(lab, [...complex, '--out', join(root, 'wrong-model'), '--planner-model', 'latest'], 3)
  const haiku = JSON.parse(call(lab, [...complex, '--out', join(root, 'haiku'), '--planner-model', 'haiku', '--json'], 0))
  assert.equal(haiku.plannerModel, 'haiku')
  assert.equal(JSON.parse(readFileSync(join(root, 'haiku/operator.json'))).plannerModel, 'haiku')
  const policy = JSON.parse(readFileSync(join(haiku.project, '.crew/factory.json')))
  assert.equal(policy.baseChecks, 'off')
  assert.deepEqual(policy.task.workflow, { mode: 'auto', planner: { provider: 'claude', model: 'haiku' },
    worker: { provider: 'claude', model: 'sonnet' }, reviewer: { provider: 'claude', model: 'opus' }, maxAttempts: 2 })
  assert.ok(!existsSync(join(root, 'wrong-planner')))
  assert.ok(!existsSync(join(root, 'wrong-model')))
})

test('the native operator prepares DeepSeek for every Factory role without starting providers', async t => {
  const { root, flags, call } = fixture(t)
  const envFile = join(root, 'owner.env')
  writeFileSync(envFile, 'OPENCODE_GO_API_KEY=fixture-key-not-for-providers\n', { mode: 0o600 })
  const base = ['--operator', '--provider', 'claude', '--requirement', 'inventario-completo',
    '--delivery', 'commit', '--crew-root', checkout]
  const factoryModel = 'deepseek-v4.1-flash'
  for (const options of [
    [...flags, '--factory-model', factoryModel],
    [...base, '--factory-model', 'glm-5.3-flash'],
    [...base, '--factory-model', factoryModel, '--planner-model', 'sonnet'],
    [...base, '--factory-env-file', envFile],
    [...base, '--factory-model', factoryModel, '--factory-env-file', 'relative.env'],
    [...base, '--factory-model', factoryModel, '--prepare-only', '--live'],
  ]) {
    const out = join(root, 'invalid')
    call(lab, [...options, '--out', out], 3)
    assert.equal(existsSync(out), false)
  }
  const out = join(root, 'deepseek')
  const result = JSON.parse(call(lab, [...base, '--factory-model', factoryModel, '--factory-env-file', envFile,
    '--prepare-only', '--gitea', process.execPath, '--out', out, '--json'], 0))
  assert.equal(result.mode, 'prepare-only')
  assert.equal(result.provider, 'claude')
  assert.equal(result.factoryModel, factoryModel)
  assert.equal(result.localForge.engine, 'gitea')
  assert.match(result.reopen, /CREW_OPENCODE_GO_ENV_FILE=.*ui --global --claude --state-root/)
  assert.ok(result.reopen.includes(envFile))
  assert.doesNotMatch(JSON.stringify(result), /fixture-key-not-for-providers/)
  assert.ok(!existsSync(join(out, 'gitea')) && !existsSync(join(out, 'crew-local.log')))
  const policyPath = join(result.project, '.crew', 'factory.json')
  const policy = JSON.parse(readFileSync(policyPath))
  const role = { provider: 'opencode-go', model: factoryModel }
  assert.deepEqual(policy.task.workflow, { mode: 'auto', planner: role, worker: role, reviewer: role, maxAttempts: 2 })
  assert.match(policy.task.context, /targeted edits[\s\S]*preserve the formatting[\s\S]*48 KiB/)
  const input = { crewRoot: checkout, project: result.project, factoryModel, regressionCheck: result.regressionCheck }
  await verifyFactoryPolicy(input)
  policy.task.workflow.worker.provider = 'claude'
  policy.task.workflow.worker.model = 'sonnet'
  writeFileSync(policyPath, JSON.stringify(policy))
  await assert.rejects(verifyFactoryPolicy(input), /no confirmó.*OpenCode Go/)
})

test('multi-task and local PR options belong to full committed operator deliveries and prepare without inference', t => {
  const { root, flags, call } = fixture(t)
  const base = ['--operator', '--provider', 'claude', '--requirement', 'inventario-completo', '--crew-root', checkout]
  const commit = [...base, '--delivery', 'commit']
  const forge = ['--gitea', process.execPath]
  const out = join(root, 'prepared')
  for (const args of [
    [...flags, '--delivery', 'commit', '--min-tasks', '2'], [...base, ...forge], [...base, '--min-tasks', '2'],
    [...commit, '--merge-if-valid'], [...commit, '--gitea', join(root, 'missing')], [...commit, '--gitea', root],
    [...commit, '--chain'], [...commit, '--gitea-home', root], [...commit, ...forge, '--gitea-home', ''],
    ['--suite', 'inventario', '--revision', 'HEAD', '--chain'], ['--suite', 'inventario', '--revision', 'HEAD', '--gitea-home', root],
    ...['1', '0', '2.0', '02', '15', '-1', '2x'].map(value => [...commit, '--min-tasks', value]),
    ['--suite', 'inventario', '--revision', 'HEAD', ...forge], ['--claude-learning', '1', '--min-tasks', '2'],
    ['--baseline', 'HEAD', '--candidate', 'HEAD', '--merge-if-valid'],
  ]) {
    call(lab, [...args, '--out', out], 3)
    assert.ok(!existsSync(out))
  }
  const prepared = JSON.parse(call(lab, [...commit, '--min-tasks', '2', ...forge, '--merge-if-valid', '--out', out, '--json'], 0))
  assert.equal(prepared.minTasks, 2)
  assert.deepEqual(prepared.localForge, { engine: 'gitea', mergeIfValid: true })
  assert.equal(JSON.parse(readFileSync(join(out, 'operator.json'))).minTasks, 2)
  assert.ok(!existsSync(join(out, 'gitea')))
  assert.ok(!existsSync(join(out, 'pull-request.json')))
  assert.ok(!existsSync(join(prepared.project, '.crew', 'sessions')))
  const goal = readFileSync(join(prepared.project, '.crew', 'goal.md'), 'utf8')
  assert.match(goal, /al menos 2 tareas/)
  assert.doesNotMatch(goal, /creá un commit Git local que incluya/)
  assert.match(operatorSuffix('commit', 2), /al menos 2 tareas/)
  assert.ok(operatorSuffix('commit', 2).endsWith(operatorRequestSuffix))
  assert.match(operatorSuffix('commit'), /creá un commit Git local/)
  const policy = JSON.parse(readFileSync(join(prepared.project, '.crew', 'factory.json')))
  assert.match(policy.task.context, /current task/)
  assert.doesNotMatch(policy.task.context, /Implement the complete/)
  const onlyPR = JSON.parse(call(lab, [...commit, ...forge, '--out', join(root, 'without-merge'), '--json'], 0))
  assert.deepEqual(onlyPR.localForge, { engine: 'gitea', mergeIfValid: false })
  assert.equal(onlyPR.minTasks, undefined)
  const home = join(root, 'shared-forge')
  const chained = JSON.parse(call(lab, [...commit, '--min-tasks', '3', '--chain', ...forge, '--gitea-home', home,
    '--out', join(root, 'ordered'), '--json'], 0))
  assert.equal(chained.chained, true)
  assert.equal(chained.minTasks, 3)
  assert.equal(chained.repository, undefined)
  assert.ok(!existsSync(home))
  assert.ok(!existsSync(join(chained.project, '.crew', 'sessions')))
  const plan = readFileSync(join(chained.project, '.crew', 'goal.md'), 'utf8')
  assert.match(plan, /al menos 3 tareas/)
  assert.match(plan, /crew_run_flow_chain/)
  assert.match(plan, /crew_continue_flow_chain/)
  assert.match(operatorSuffix('commit', 3, true), /crew_run_flow_chain/)
  assert.doesNotMatch(operatorSuffix('commit', 3), /crew_run_flow_chain/)
})

test('per-task PRs require explicit integration and a chain, and prepare a fresh gated project without inference', t => {
  const { root, call } = fixture(t)
  const args = ['--operator', '--provider', 'claude', '--requirement', 'inventario-completo', '--crew-root', checkout,
    '--delivery', 'commit', '--min-tasks', '2', '--pr-per-task', '--json', '--out', join(root, 'per-task')]
  const forge = ['--gitea', process.execPath]
  for (const missing of [['--chain', ...forge], ['--chain', '--merge-if-valid'], [...forge, '--merge-if-valid']]) {
    call(lab, [...args, ...missing], 3)
    assert.ok(!existsSync(join(root, 'per-task')))
  }
  const result = JSON.parse(call(lab, [...args, '--chain', ...forge, '--merge-if-valid'], 0))
  const policy = JSON.parse(readFileSync(join(result.project, '.crew', 'factory.json')))
  const integration = ['pr', 'acceptance', 'integrate']
  assert.deepEqual(policy.operatorDelivery, { engine: 'factory', commit: 'local', integration })
  const flow = JSON.parse(readFileSync(join(result.project, '.crew', 'flows.json'))).delivery
  const workflow = JSON.parse(readFileSync(join(result.project, '.crew', 'workflow.json')))
  assert.deepEqual(flow.steps.map(step => step.status), ['dev', ...integration])
  assert.deepEqual(flow.steps.map(step => step.engine), ['factory', 'local', 'local', 'local'])
  assert.deepEqual(Object.keys(workflow.localStages), integration)
  assert.equal(workflow.labels.integrate, 'Merge')
  assert.deepEqual(workflow.flowPolicy.allowedPaths, [['dev', ...integration]])
  assert.ok(!JSON.stringify(workflow).includes('Authorization'))
  assert.deepEqual(result.operatorDelivery, policy.operatorDelivery)
  assert.equal(result.localForge.perTask, true)
  assert.match(readFileSync(join(result.project, '.crew', 'goal.md'), 'utf8'), /PR por tarea/)
  assert.ok(!existsSync(join(root, 'per-task', 'gitea')))
  assert.ok(!existsSync(join(result.project, '.crew', 'sessions')))
})

test('manual delivery evaluates a private T01 copy, reports allowlisted tool counts and does not change the project', async t => {
  const { root, flags, call } = fixture(t)
  const prepared = JSON.parse(call(lab, [...flags, '--out', join(root, 'native'), '--json'], 0))
  const { project } = prepared
  const output = join(root, 'verified')
  const files = await reference('T01')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(project, name), content)
  const snapshot = readSnapshot(project, [...fixedNames, ...sourceNames])
  const activity = join(root, 'activity.json')
  const evidence = { version: 1, projectTree: flatTree(snapshot), roles: [
    { role: 'operator', tools: [{ name: 'mcp__crew__crew_publish_project_status', calls: 1, ok: 1, errors: 0 }] },
    { role: 'developer', tools: [{ name: 'Write', calls: 3, ok: 3, errors: 0 }] },
  ] }
  const extra = join(project, 'outside.txt')
  writeFileSync(extra, 'forbidden by scope')
  call(delivery, ['--project', project, '--out', output], 3)
  rmSync(extra)
  assert.ok(!existsSync(output))
  writeFileSync(activity, JSON.stringify({ ...evidence, projectTree: '0'.repeat(40) }))
  call(delivery, ['--project', project, '--out', output, '--activity', activity], 3)
  assert.ok(!existsSync(output))
  writeFileSync(activity, JSON.stringify(evidence))
  call(delivery, ['--project', project, '--out', output, '--activity', activity], 0)
  const artifact = JSON.parse(readFileSync(join(output, 'delivery.json')))
  const run = artifact.runs[0]
  assert.equal(artifact.config.provider, 'operator')
  assert.equal(run.commit, prepared.seed)
  assert.equal(run.accepted, true)
  assert.equal(run.candidate.tree, evidence.projectTree)
  assert.deepEqual(run.reviews, [])
  assert.deepEqual(run.attempts, [])
  assert.equal(run.evidence.agentTools.length, 2)
  assert.deepEqual(run.evidence.files, files)
  assert.deepEqual(readSnapshot(project, [...fixedNames, ...sourceNames]), snapshot)
  assert.ok(readFileSync(join(output, 'report.html'), 'utf8').includes('Operador de Crew · Claude Code'))
})


test('a closed native run revalidates only the original request, job and sealed delivery', async t => {
  const { root, flags, call } = fixture(t)
  const archived = join(root, 'native')
  const prepared = JSON.parse(call(lab, [...flags, '--out', archived, '--json'], 0))
  const { project } = prepared
  const manifest = join(archived, 'operator.json')
  const request = 'Implement inventory catalog and stock.'
  writeFileSync(manifest, JSON.stringify({ ...prepared, mode: 'operator-live', requestDigest: sha(request) }))
  const state = join(project, '.crew', 'operator-chat')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const jobs = join(state, 'jobs.json')
  const task = 'catalog'
  const runId = 'df45e2db-af35-4d1a-9c96-a8c36140387d'
  const attemptId = '268bcdf9-5265-4019-8893-1c35bf5fe6ae'
  const requestId = 'flow-' + sha(task).slice(0, 8) + '-' + attemptId
  const job = { id: '2468bcdf-0268-4b69-a35c-c7720fb7d2e4', scope: 'global', parentId: null, status: 'done',
    startedAt: Date.now() - 5000, ms: 4300, text: request + operatorRequestSuffix, tools: [
      { name: 'mcp__crew__crew_publish_project_status', status: 'ok' },
      { name: 'mcp__crew__crew_start_flow', status: 'ok', output: JSON.stringify({ task, flow: task, runId }) },
    ] }
  const writeJobs = entries => writeFileSync(jobs, JSON.stringify({ workspace: project, jobs: entries }), { mode: 0o600 })
  writeFileSync(join(state, 'project-status.md'), 'Controles listos', { mode: 0o600 })
  const files = await reference('T01')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(project, name), content)
  const original = join(archived, 'informe')
  const sealed = join(original, 'delivery.json')
  const initial = await verifyDelivery({ project, out: original, native: { jobDigest: sha(job.id) } })
  const output = join(root, 'revalidated')
  const flagsForDelivery = ['--operator-run', archived, '--out', output]
  const editable = join(project, 'README.md')
  writeJobs([{ ...job, text: 'Different request' + operatorRequestSuffix }])
  call(delivery, flagsForDelivery, 3)
  writeJobs([job, { ...job, id: 'other-root' }])
  call(delivery, flagsForDelivery, 3)
  writeJobs([job])
  writeFileSync(editable, files['README.md'] + '\nChanged after sealing.\n')
  call(delivery, flagsForDelivery, 3)
  assert.ok(!existsSync(output))
  writeFileSync(editable, files['README.md'])

  const privateJson = (name, fields) => {
    const path = join(project, name)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, JSON.stringify(fields), { mode: 0o600 })
  }
  const base = prepared.seed
  const tree = initial.runs[0].candidate.tree
  const candidate = { version: 1, base, digest: 'a'.repeat(64), tree }
  const checks = [['node', 'verify.mjs']]
  privateJson('.crew/flows/' + task + '.json', {
    task, flow: task, engine: 'dagu', status: 'completed', steps: [{ engine: 'factory' }],
    dagu: { runId, name: 'crew-' + runId.replaceAll('-', ''), status: 'succeeded', stepId: null },
    timeline: [{ event: 'succeeded', step: 1, jobId: attemptId }, { event: 'completed', step: 1, jobId: attemptId }],
    createdAt: new Date(job.startedAt + 500).toISOString(), updatedAt: new Date(job.startedAt + 4200).toISOString(),
  })
  const snapshotPath = '.crew/flows/factory/' + task + '.json'
  const snapshot = { task, id: requestId, attemptId, step: 1, status: 'review', base,
    finished: true, changedFiles: sourceNames, applied: sourceNames }
  privateJson(snapshotPath, snapshot)
  privateJson('.git/crew-requests/' + requestId + '/state.json', {
    id: requestId, base, files: sourceNames, scopeAgent: { provider: 'claude', model: 'sonnet' },
    scopeTools: [{ name: 'Glob', status: 'ok' }],
  })
  privateJson('.git/crew-runs/' + requestId + '/state.json', {
    phase: 'review', task: { id: requestId, files: sourceNames, checks }, workspace: { base },
    outcome: { type: 'review', attempt: 1, files: sourceNames, candidate },
    lastReview: { attempt: 1, verdict: 'approved', findings: [], candidate },
  })
  const journal = [
    { type: 'checked', command: checks[0], candidate }, { type: 'reviewing', attempt: 1, candidate },
    { type: 'tool', role: 'review', provider: 'claude', name: 'Read', status: 'ok' },
    { type: 'review-verdict', attempt: 1, verdict: 'approved', candidate }, { type: 'review', attempt: 1, candidate },
  ]
  const journalPath = join(project, '.git/crew-runs', requestId + '.jsonl')
  writeFileSync(journalPath, journal.map(row => JSON.stringify({ id: requestId, ...row })).join('\n') + '\n', { mode: 0o600 })
  const observe = async deliveredTree => {
    const activity = await readActivity({ project, jobId: job.id })
    return observeFactoryExecution(project, { jobId: job.id, links: activity.factoryLinks, deliveredTree })
  }
  privateJson(snapshotPath, { ...snapshot, finished: false })
  assert.equal((await observe(tree)).status, 'indeterminate')
  privateJson(snapshotPath, snapshot)
  const mismatch = await observe('b'.repeat(40))
  assert.equal(mismatch.status, 'indeterminate')
  assert.equal(mismatch.reason, 'different-delivery')
  assert.equal(mismatch.reviewedTree, tree)

  const originals = [manifest, jobs, sealed].map(path => readFileSync(path))
  call(delivery, flagsForDelivery, 0)
  const replay = JSON.parse(readFileSync(join(output, 'delivery.json')))
  assert.equal(replay.config.revalidated, true)
  assert.equal(replay.runs[0].evidence.origin, 'revalidated')
  assert.equal(replay.runs[0].candidate.tree, tree)
  const { factory } = replay.runs[0].evidence
  assert.equal(factory.status, 'confirmed')
  assert.equal(factory.elapsedMs, job.ms)
  assert.equal(factory.proof.tree, tree)
  assert.equal(factory.proof.checkCount, 1)
  const html = readFileSync(join(output, 'report.html'), 'utf8')
  assert.match(html, /Ejecución de Factory · Confirmada/)
  assert.match(html, /Factory · Alcance · 1 llamada/)
  assert.match(html, /Factory · Revisión · 1 llamada/)
  assert.match(html, /Lab · <code>node verify\.mjs<\/code> · Pasa/)
  assert.doesNotMatch(html, /Factory · <code>node verify\.mjs<\/code>/)
  for (const id of [job.id, runId, attemptId, requestId]) assert.ok(!html.includes(id))
  assert.deepEqual([manifest, jobs, sealed].map(path => readFileSync(path)), originals)
})


test('complex inventory requires a local clean descendant commit and validates all 16 controls', async t => {
  const { root, call, env } = fixture(t)
  const output = join(root, 'complex')
  const prepared = JSON.parse(call(lab, ['--operator', '--provider', 'claude', '--requirement',
    'inventario-completo', '--delivery', 'commit', '--out', output, '--json'], 0, checkout))
  const { project } = prepared
  await verifyFactoryPolicy({ crewRoot: checkout, project })
  const config = JSON.parse(readFileSync(join(project, '.crew/factory.json')))
  const workflow = JSON.parse(readFileSync(join(project, '.crew/workflow.json')))
  assert.deepEqual(workflow, { flowPolicy: { agentCommands: ['node verify.mjs'] } })
  assert.equal(config.planApproval, 'automatic')
  assert.deepEqual(config.task.scope.allow.sort(), [...sourceNames].sort())
  assert.ok(typeof config.task.context === 'string' && config.task.context.includes('transfer'))
  assert.deepEqual(readdirSync(project).sort(), ['.crew', '.git', ...fixedNames].sort())
  const native = { requirement: prepared.requirement, delivery: 'commit', seed: prepared.seed }
  const missing = await verifyDelivery({ project, native, out: join(root, 'missing') })
  assert.equal(missing.runs[0].reason, 'operator-commit-missing')
  assert.equal(missing.runs[0].accepted, false)
  assert.ok(readFileSync(join(root, 'missing/report.html'), 'utf8').includes('Inventario completo'))
  const files = await reference('T05')
  for (const [name, content] of Object.entries(files)) writeFileSync(join(project, name), content)
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: project, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git('add', '--', ...sourceNames)
  git('commit', '-qm', 'Inventory delivery')
  const head = git('rev-parse', 'HEAD')
  const good = await verifyDelivery({ project, native, out: join(root, 'delivery') })
  assert.equal(good.runs[0].accepted, true)
  assert.equal(good.runs[0].commit, head)
  assert.equal(good.runs[0].candidate.tree, git('rev-parse', 'HEAD^{tree}'))
  assert.equal(Object.values(good.runs[0].checks).filter(Boolean).length, 16)
  writeFileSync(join(project, 'README.md'), files['README.md'] + '\nNew local change.\n')
  const dirty = await verifyDelivery({ project, native, out: join(root, 'dirty') })
  assert.equal(dirty.runs[0].reason, 'operator-commit-unverified')
  assert.equal(dirty.runs[0].accepted, false)
  assert.equal(git('rev-parse', 'HEAD'), head)
  const flow = join(project, '.crew', 'flows')
  mkdirSync(flow, { recursive: true, mode: 0o700 })
  writeFileSync(join(flow, 'task.json'), JSON.stringify({ status: 'running' }))
  assert.equal(nativeWorkPending(project), true)
  writeFileSync(join(flow, 'task.json'), JSON.stringify({ status: 'completed', completionJobs: [] }))
  assert.equal(nativeWorkPending(project), false)
  const requested = join(project, '.git', 'crew-requests', 'integral')
  const running = join(project, '.git', 'crew-runs', 'integral')
  mkdirSync(requested, { recursive: true, mode: 0o700 })
  mkdirSync(running, { recursive: true, mode: 0o700 })
  writeFileSync(join(requested, 'state.json'), JSON.stringify({ phase: 'starting', base: prepared.seed }))
  assert.equal(nativeWorkPending(project), true)
  writeFileSync(join(running, 'state.json'), JSON.stringify({ phase: 'review', task: { id: 'integral' },
    workspace: { base: prepared.seed }, privateLog: 'a'.repeat(80_000) }))
  assert.equal(nativeWorkPending(project), false)
})
