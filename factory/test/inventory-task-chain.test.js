import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { readActivity, readPendingChain } from '../evals/lab/evidence/activity.mjs'
import { verifyDelivery } from '../evals/lab/evidence/delivery.mjs'
import { observeTaskChain, pendingIntegration } from '../evals/lab/evidence/factory-execution.mjs'
import { operatorSuffix } from '../evals/lab/evidence/operator.mjs'
import { revalidateOperatorRun } from '../evals/lab/evidence/operator-record.mjs'
import { publicRegressionCheck } from '../evals/lab/evidence/regression-check.mjs'
import { readSnapshot, trustedSeed } from '../evals/lab/evidence/snapshot.mjs'
import { fixedNames, sourceNames } from '../evals/lab/evidence/source.mjs'
import { startLocalForge } from '../evals/lab/forge/gitea.mjs'
import { prepareLocalRepository, publishLocalPR } from '../evals/lab/forge/local-pr.mjs'
import { complexInventory, reference } from '../evals/lab/inventory/case.mjs'
import { sha } from '../evals/lab/isolation.mjs'
import { templateVersion } from '../../crew-ui/flows.mjs'

function write(path, value) {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
}

// Only Crew's local records are simulated. Each delivery is a real Git commit
// whose blobs are evaluated by the same private HTTP/SQLite runner as the Lab.
async function fixture(t, stages = ['T01', 'T05'], { prepareForge = false, binary } = {}) {
  // The PR verifier creates a sibling of the run, also owned by this fixture.
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-chain-')))
  let preparedForCleanup
  t.after(async () => {
    try { await preparedForCleanup?.close() } finally { rmSync(parent, { recursive: true, force: true }) }
  })
  const project = join(parent, 'run', 'proyecto')
  mkdirSync(project, { recursive: true, mode: 0o700 })
  const env = { PATH: process.env.PATH, HOME: project, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Crew', GIT_AUTHOR_EMAIL: 'crew@example.com', GIT_COMMITTER_NAME: 'Crew', GIT_COMMITTER_EMAIL: 'crew@example.com' }
  const git = (args, input) => execFileSync('git', args, { cwd: project, input, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  git(['init', '--template=', '--object-format=sha1', '-qb', 'main'])
  const fixed = readSnapshot(trustedSeed, fixedNames)
  const treeOf = (files, mode) => git(['mktree'], Object.entries({ ...fixed, ...files }).map(([name, bytes]) =>
    (mode && name === 'service.mjs' ? mode : '100644') + ' blob ' + git(['hash-object', '-w', '--stdin'], bytes) + '\t' + name + '\n').join(''))
  const seed = git(['commit-tree', treeOf({}), '-m', 'seed'])
  let preparedForge
  if (prepareForge) {
    git(['update-ref', 'HEAD', seed])
    git(['read-tree', 'HEAD'])
    git(['checkout-index', '--all'])
    const prepared = await prepareLocalRepository({ root: join(parent, 'run'), binary, project, seed })
    preparedForge = prepared.forge
    preparedForCleanup = preparedForge
  }
  const jobId = randomUUID(), startedAt = Date.now() - 60_000
  const time = offset => new Date(startedAt + offset).toISOString()
  const jobs = join(project, '.crew', 'operator-chat', 'jobs.json')
  write(jobs, { workspace: project, jobs: [{ id: jobId, scope: 'global', status: 'done', startedAt, ms: 55_000 }] })
  const links = [], commits = [], paths = []
  const { checks, profile: regressionCheck } = publicRegressionCheck()
  let head = seed, prior = {}
  for (const stage of stages) {
    const task = 'step-' + (commits.length + 1)
    const files = await reference(stage.ticket ?? stage)
    if (stage.docs) files['README.md'] += '\nMore details.\n'
    if (stage.tamper) files['verify.mjs'] = 'process.exit(0)'
    if (stage.badRegression) {
      const scenarios = JSON.parse(files['regression.json'])
      scenarios[0].steps[0][1].status = 418
      files['regression.json'] = JSON.stringify(scenarios)
    }
    if (stage.insert) head = git(['commit-tree', treeOf(prior), '-p', head, '-m', 'unrelated'])
    const base = head, tree = treeOf(files, stage.mode)
    head = git(['commit-tree', tree, '-p', base, '-m', 'Crew Factory delivery: ' + task])
    const changed = sourceNames.filter(name => prior[name] !== files[name])
    prior = files
    const attemptId = randomUUID(), runId = randomUUID()
    const requestId = 'flow-' + sha(task).slice(0, 8) + '-' + attemptId
    links.push({ task, runId, attemptId, requestId })
    commits.push({ jobId, task, runId, commit: head, tree })
    const flow = join(project, '.crew', 'flows', task + '.json')
    const receipt = join(project, '.git', 'crew-commit-receipts', sha(task + '\0' + runId) + '.json')
    const runs = join(project, '.git', 'crew-runs')
    const journal = join(runs, requestId + '.jsonl')
    paths.push({ flow, receipt, journal })
    const at = commits.length * 2000
    write(flow, { task, flow: 'delivery', engine: 'dagu', status: 'completed', steps: [{ engine: 'factory' }],
      dagu: { runId, name: 'crew-' + runId.replaceAll('-', ''), status: 'succeeded', stepId: null },
      createdAt: time(at), updatedAt: time(at + 1000),
      timeline: [{ event: 'succeeded', step: 1, jobId: attemptId }, { event: 'completed', step: 1 }] })
    write(join(dirname(flow), 'factory', task + '.json'), { task, id: requestId, attemptId, step: 1,
      status: 'review', finished: true, base, changedFiles: changed, applied: changed })
    write(join(project, '.git', 'crew-requests', requestId, 'state.json'),
      { id: requestId, base, phase: 'completed', files: sourceNames, scopeAgent: { provider: 'claude', model: 'sonnet' } })
    const candidate = { version: 1, base, tree, digest: sha(tree) }
    write(join(runs, requestId, 'state.json'), {
      task: { id: requestId, files: sourceNames, checks }, workspace: { base }, phase: 'review', workerAttempts: 1,
      outcome: { type: 'review', files: changed, attempt: 1, candidate },
      lastReview: { verdict: 'approved', findings: [], attempt: 1, candidate },
    })
    write(journal, [{ type: 'plan', checks }, { type: 'attempt', attempt: 1 },
      ...checks.map(command => ({ type: 'checked', command, candidate })),
      { type: 'reviewing', attempt: 1, candidate }, { type: 'review-verdict', verdict: 'approved', attempt: 1, candidate },
      { type: 'review', attempt: 1, candidate, files: changed },
    ].map(event => JSON.stringify({ id: requestId, ...event }) + '\n').join(''))
    write(receipt, { version: 1, task, runId, commit: head, tree, files: changed, completedAt: time(at + 1200),
      verification: { review: 'approved', checksPassed: checks.length } })
  }
  git(['update-ref', 'HEAD', head])
  const options = { seed, head, deliveredTree: commits.at(-1).tree, jobId, links, commits, regressionCheck, minTasks: 2 }
  return { inspect: overrides => observeTaskChain(project, { ...options, ...overrides }), options, paths, jobs, git, project,
    ...(preparedForge ? { preparedForge } : {}) }
}

function installChainedJob({ project, jobs, options, paths, request, minTasks }) {
  const state = JSON.parse(readFileSync(jobs, 'utf8'))
  const [job] = state.jobs
  const sessionId = randomUUID()
  const tasks = options.commits.map((row, index) => ({
    task: row.task, prompt: 'Implement and verify increment ' + (index + 1) + ' for ' + row.task + '.',
  }))
  const chainId = createHash('sha256')
    .update(JSON.stringify([sessionId, 'delivery', tasks.map(({ task, prompt }) => [task, prompt])]))
    .digest('hex')
  const startedAt = new Date(job.startedAt).toISOString()
  const taskRows = options.commits.map((row, index) => {
    const commitReceipt = JSON.parse(readFileSync(paths[index].receipt, 'utf8'))
    return { ...tasks[index], status: 'committed', runId: row.runId, commit: row.commit, tree: row.tree,
      checksPassed: commitReceipt.verification.checksPassed, review: 'approved', startedAt,
      committedAt: new Date(job.startedAt + (index + 1) * 2000).toISOString() }
  })
  const resultTasks = taskRows.map(({ task, status, runId, commit, tree, checksPassed, review }) =>
    ({ task, status, runId, commit, tree, checksPassed, review }))
  const input = { flow: 'delivery', tasks, timeout_s: 120 }
  job.sessionId = sessionId
  job.text = request + operatorSuffix('commit', minTasks, true)
  job.tools = [{ name: 'mcp__crew__crew_run_flow_chain', status: 'ok', input: JSON.stringify(input),
    output: JSON.stringify({ chainId, status: 'completed', tasks: resultTasks }) }]
  const record = { version: 1, chainId, sessionId, flow: 'delivery', templateVersion: sha('delivery-template'),
    branch: 'refs/heads/main', seed: options.seed, createdAt: startedAt, updatedAt: new Date().toISOString(),
    status: 'completed', tasks: taskRows }
  write(join(project, '.crew', 'delivery-chains', chainId + '.json'), record)
  write(jobs, state)
  return chainId
}

function installPendingIntegration({ project, jobs, options, paths, git }) {
  const state = JSON.parse(readFileSync(jobs, 'utf8'))
  const [job] = state.jobs
  const sessionId = randomUUID()
  const prompts = options.commits.map((row, index) => ({
    task: row.task, prompt: 'Implement and verify increment ' + (index + 1) + ' for ' + row.task + '.',
  }))
  const chainId = createHash('sha256')
    .update(JSON.stringify([sessionId, 'delivery', prompts.map(({ task, prompt }) => [task, prompt])]))
    .digest('hex')
  const firstReceipt = JSON.parse(readFileSync(paths[0].receipt, 'utf8'))
  const rows = [
    { ...prompts[0], status: 'committed', runId: options.commits[0].runId, commit: options.commits[0].commit,
      tree: options.commits[0].tree, checksPassed: firstReceipt.verification.checksPassed, review: 'approved',
      startedAt: new Date(job.startedAt).toISOString(), committedAt: new Date(job.startedAt + 2000).toISOString() },
    { ...prompts[1], status: 'running', runId: options.commits[1].runId,
      startedAt: new Date(job.startedAt + 3000).toISOString() },
  ]
  const flowPath = join(project, '.crew', 'flows', 'step-2.json')
  const flowJobId = randomUUID(), flowSessionId = randomUUID()
  const steps = [
    { status: 'dev', agent: 'developer', engine: 'factory' },
    { status: 'pr', agent: 'developer', engine: 'local' },
    { status: 'acceptance', agent: 'developer', engine: 'local' },
    { status: 'integrate', agent: 'developer', engine: 'local' },
  ]
  const at = new Date(job.startedAt + 5000).toISOString()
  write(flowPath, {
    task: 'step-2', flow: 'delivery', engine: 'dagu', status: 'running', step: 2, steps, after: [],
    version: templateVersion(steps, []), jobId: flowJobId, sessionId: flowSessionId,
    dagu: { runId: options.commits[1].runId, name: 'crew-' + options.commits[1].runId.replaceAll('-', ''),
      status: 'waiting', stepId: 'stage_2' }, createdAt: at, updatedAt: at,
    timeline: [
      { event: 'succeeded', step: 1, jobId: paths[1].attemptId ?? JSON.parse(readFileSync(paths[1].flow, 'utf8')).timeline[0].jobId },
      { event: 'running', step: 2, jobId: flowJobId, attemptId: flowJobId, sessionId: flowSessionId,
        session: 'step-2', status: 'pr', agent: 'developer' },
    ],
  })
  write(join(project, '.crew', 'factory.json'), {
    operatorDelivery: { engine: 'factory', commit: 'local', integration: ['pr', 'acceptance', 'integrate'] },
  })
  write(join(project, '.crew', 'delivery-chains', chainId + '.json'), {
    version: 1, chainId, sessionId, flow: 'delivery', templateVersion: templateVersion(steps, []),
    branch: 'refs/heads/main', integration: ['pr', 'acceptance', 'integrate'], integrationVersion: sha('integration-version'),
    seed: options.seed, createdAt: at, updatedAt: at, status: 'waiting', tasks: rows,
  })
  job.sessionId = sessionId
  job.status = 'running'
  job.tools = [{ name: 'mcp__crew__crew_run_flow_chain', status: 'pending',
    input: JSON.stringify({ flow: 'delivery', tasks: prompts, timeout_s: 120 }) }]
  write(jobs, state)
  git(['read-tree', 'HEAD'])
  git(['checkout-index', '--all', '-f'])
  return { chainId, base: options.commits[0].commit }
}

async function verifyPublishedDelivery(t, { chained = false, gitea = false } = {}) {
  const binary = process.env.CREW_LAB_GITEA_BINARY
  const { options, jobs, paths, git, project, preparedForge } = await fixture(t, ['T01', 'T05'], {
    prepareForge: gitea && Boolean(binary), binary,
  })
  const { seed, head, jobId, commits, regressionCheck, minTasks, deliveredTree } = options
  const root = dirname(project), out = join(root, 'informe')
  write(join(project, '.git', 'info', 'exclude'), '/.crew/\n')
  git(['read-tree', 'HEAD'])
  git(['checkout-index', '--all', '--force'])
  assert.equal(git(['status', '--porcelain']), '')

  const { request } = complexInventory
  const metadata = { requirement: 'inventario/completo', delivery: 'commit', seed, crewCommit: 'a'.repeat(40),
    operatorDelivery: { engine: 'factory', commit: 'local' }, regressionCheck, minTasks,
    ...(chained ? { chained: true } : {}) }
  const manifest = { version: 1, mode: 'operator-live', provider: 'claude', ...metadata,
    project, report: join(out, 'report.html'), requestDigest: sha(request) }
  const record = join(root, 'operator.json')
  write(record, manifest)
  const state = JSON.parse(readFileSync(jobs, 'utf8'))
  const [job] = state.jobs
  const tool = (name, input, output) => ({ name: 'mcp__crew__crew_' + name, status: 'ok',
    input: JSON.stringify(input), output: JSON.stringify(output) })
  let chainId
  if (chained) chainId = installChainedJob({ project, jobs, options, paths, request, minTasks })
  else {
    job.text = request + operatorSuffix('commit', minTasks, false)
    job.tools = commits.flatMap(({ task, runId, commit, tree }) => [
      tool('start_flow', { task }, { task, runId }),
      tool('wait_flow', { task, runId }, { task, runId, status: 'completed' }),
      tool('commit_flow', { task, runId }, { commit, tree }),
    ])
    write(jobs, state)
  }
  const deliveredState = JSON.parse(readFileSync(jobs, 'utf8'))
  const [deliveredJob] = deliveredState.jobs
  deliveredJob.tools.push(tool('publish_project_status', { markdown: 'Delivered' }, {}))
  write(jobs, deliveredState)
  write(join(dirname(jobs), 'project-status.md'), 'Delivered')
  const activity = await readActivity({ project, jobId })
  assert.deepEqual(activity.commits, commits)
  assert.deepEqual(activity.factoryLinks, options.links)
  assert.equal(activity.delivered, true)
  assert.equal(activity.chainId, chained ? chainId : undefined)
  const report = await verifyDelivery({ project, out, observedRoles: activity.roles,
    factoryActivity: { jobId, links: activity.factoryLinks, commits: activity.commits, chainId: activity.chainId },
    native: { ...metadata, request, published: activity.delivered, nativeStatus: activity.status, jobDigest: sha(jobId) } })
  const [run] = report.runs
  assert.equal(run.accepted, true)
  assert.equal(run.evidence.factory.status, 'confirmed')
  assert.equal(run.evidence.taskChain.status, 'confirmed')
  assert.equal(run.evidence.taskChain.contributingTasks, 2)
  assert.equal(run.evidence.chainId, chained ? chainId : undefined)

  const repeat = () => revalidateOperatorRun(root, join(dirname(root), 'repeat-' + randomUUID()), verifyDelivery)
  let repeated
  if (preparedForge) {
    const result = await publishLocalPR({ root, binary, preparedForge, report, mergeIfValid: true })
    assert.equal(result.state, 'merged', JSON.stringify(result))
    t.diagnostic('Verified the merge in prepared local Gitea against the independently revalidated delivery')
    assert.deepEqual(result.proof, { commit: (await preparedForge.inspect(result.number)).mergeCommit,
      tree: deliveredTree, parents: [seed, head] })
    assert.equal(dirname(result.revalidation), dirname(root))
    repeated = JSON.parse(readFileSync(join(result.revalidation, 'delivery.json'), 'utf8'))
  } else if (binary && !chained) {
    let forge
    try {
      const result = await publishLocalPR({ root, binary, report, mergeIfValid: true }, {
        async createForge(settings) { forge = await startLocalForge(settings); return forge },
      })
      assert.equal(result.state, 'merged', JSON.stringify(result))
      t.diagnostic('Verified the merge in local Gitea against the independently revalidated delivery')
      assert.deepEqual(result.proof, { commit: (await forge.inspect(result.number)).mergeCommit,
        tree: deliveredTree, parents: [seed, head] })
      assert.equal(dirname(result.revalidation), dirname(root))
      repeated = JSON.parse(readFileSync(join(result.revalidation, 'delivery.json'), 'utf8'))
    } finally { await forge?.close() }
    await assert.rejects(fetch(forge.url))
  } else repeated = await repeat()
  assert.equal(repeated.config.revalidated, true)
  assert.equal(repeated.runs[0].accepted, true)
  assert.deepEqual(repeated.runs[0].evidence.taskChain, run.evidence.taskChain)
  assert.equal(git(['status', '--porcelain']), '')

  write(record, { ...manifest, minTasks: 3 })
  await assert.rejects(repeat(), /entrega original verificable/)
  write(record, manifest)
  const other = git(['commit-tree', deliveredTree, '-p', commits[0].commit, '-m', 'Replaced commit'])
  git(['update-ref', 'HEAD', other, head])
  assert.equal(git(['rev-parse', 'HEAD^{tree}']), deliveredTree)
  await assert.rejects(repeat(), /commit actual difiere/)
}

test('one published operator job revalidates step-by-step commits and binds the exact HEAD', { timeout: 120000 },
  async t => verifyPublishedDelivery(t))

test('one chained operator job revalidates every task and merges its delivery in local Gitea when configured', {
  timeout: 120000,
}, async t => verifyPublishedDelivery(t, { chained: true, gitea: true }))

test('a single global operator proves distinct, retained contributions on the real Git lineage', async t => {
  const { inspect, options } = await fixture(t)
  const result = await inspect({ commits: [...options.commits, options.commits[1]], links: [...options.links.toReversed(), options.links[0]] })
  assert.equal(result.status, 'confirmed', JSON.stringify(result))
  assert.equal(result.contributingTasks, 2)
  assert.deepEqual(result.tasks.map(row => row.commit), options.commits.map(row => row.commit))
  const [first, last] = result.tasks
  assert.equal(first.base, options.seed)
  assert.equal(last.base, first.commit)
  assert.ok(first.passed < first.total)
  assert.equal(last.passed, 16)
  assert.ok(result.tasks.every(row => row.checksPassed === 2 && row.total === 16))
  assert.ok(first.gained.includes('products') && last.gained.includes('atomic-transfer'))
  assert.equal(new Set([...first.gained, ...last.gained]).size, 14)
  assert.ok(!JSON.stringify(result).includes('verify.mjs'))
})

test('a documentation-only commit and restored functionality do not inflate the task count', async t => {
  const { inspect } = await fixture(t, ['T03', { ticket: 'T03', docs: true }, 'T01', 'T05'])
  const result = await inspect({ minTasks: 3 })
  assert.equal(result.status, 'rejected')
  assert.equal(result.contributingTasks, 2)
  assert.deepEqual(result.tasks[1].gained, [])
  assert.deepEqual(result.tasks[2].gained, [])
  assert.ok(result.tasks.every(row => !row.gained.includes('replay-after-movement')))
})

test('the final solution cannot hide a public HTTP regression that contradicted its receipt', async t => {
  const { inspect } = await fixture(t, [{ ticket: 'T01', badRegression: true }, 'T05'])
  const result = await inspect()
  assert.equal(result.status, 'rejected')
  assert.equal(result.reason, 'public-check-failed')
  assert.equal(result.contributingTasks, 0)
})

test('no insertion, executable mode or temporary verifier replacement can be hidden by the final tree', async t => {
  for (const patch of [{ insert: true }, { mode: '100755' }, { tamper: true }]) {
    const { inspect } = await fixture(t, [{ ticket: 'T01', ...patch }, 'T05'])
    const result = await inspect()
    assert.equal(result.status, 'rejected', JSON.stringify({ patch, result }))
    assert.ok(result.reason)
  }
})

test('rejects other jobs, stale Factory attempts, missing approvals and forged receipts', async t => {
  const { inspect, options, paths, jobs } = await fixture(t)
  const [first, last] = options.commits
  for (const edits of [{ jobId: randomUUID() }, { commit: last.commit }, { tree: last.tree }, { runId: last.runId }]) {
    assert.notEqual((await inspect({ commits: [{ ...first, ...edits }, last] })).status, 'confirmed')
  }
  const { flow, journal, receipt } = paths[0]
  const changes = [
    [jobs, data => data.jobs.push({ ...data.jobs[0], id: randomUUID() })],
    [flow, data => data.timeline.splice(1, 0, { event: 'succeeded', step: 1, jobId: randomUUID() })],
    [receipt, data => { data.verification.checksPassed = 1 }],
    [receipt, data => { data.files = ['service.mjs'] }],
    [receipt, data => { data.commit = last.commit }],
  ]
  for (const [path, change] of changes) {
    const before = readFileSync(path, 'utf8')
    const data = JSON.parse(before)
    change(data)
    write(path, data)
    assert.notEqual((await inspect()).status, 'confirmed')
    write(path, before)
  }
  const rows = readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse)
  rows.splice(4, 0, { type: 'attempt', attempt: 2, id: rows[0].id })
  write(journal, rows.map(row => JSON.stringify(row) + '\n').join(''))
  assert.notEqual((await inspect()).status, 'confirmed')
})

test('a pending native integration is tied to the running Factory task and its clean approved commit', async t => {
  const f = await fixture(t, ['T01', 'T05'])
  const { options, jobs, paths, git, project } = f
  const { chainId, base } = installPendingIntegration({ project, jobs, options, paths, git })
  const state = JSON.parse(readFileSync(jobs, 'utf8'))
  const [job] = state.jobs
  assert.equal(readPendingChain(project, job.id)?.chainId, chainId)
  const result = await pendingIntegration(project, { jobId: job.id, seed: options.seed,
    regressionCheck: options.regressionCheck, minTasks: 2, index: 2, base, stage: 'pr' })
  assert.deepEqual(Object.keys(result).sort(), [
    'base', 'chainId', 'checks', 'checksPassed', 'head', 'index', 'runId', 'task', 'total', 'tree', 'visible',
  ].sort())
  assert.equal(result.chainId, chainId)
  assert.equal(result.index, 2)
  assert.equal(result.total, 2)
  assert.equal(result.task, options.commits[1].task)
  assert.equal(result.head, options.commits[1].commit)
  assert.equal(result.tree, options.commits[1].tree)
  assert.equal(result.visible, null)
  assert.equal(result.checks, null)

  const flowPath = join(project, '.crew', 'flows', 'step-2.json')
  const originalFlow = readFileSync(flowPath, 'utf8')
  const flow = JSON.parse(originalFlow)
  flow.dagu.stepId = 'stage_3'
  write(flowPath, flow)
  assert.equal(await pendingIntegration(project, { jobId: job.id, seed: options.seed,
    regressionCheck: options.regressionCheck, minTasks: 2, index: 2, base, stage: 'pr' }), null)
  write(flowPath, originalFlow)

  const receiptPath = paths[1].receipt
  const originalReceipt = readFileSync(receiptPath, 'utf8')
  const receipt = JSON.parse(originalReceipt)
  receipt.verification.review = 'rejected'
  write(receiptPath, receipt)
  assert.equal(await pendingIntegration(project, { jobId: job.id, seed: options.seed,
    regressionCheck: options.regressionCheck, minTasks: 2, index: 2, base, stage: 'pr' }), null)
  write(receiptPath, originalReceipt)
})
