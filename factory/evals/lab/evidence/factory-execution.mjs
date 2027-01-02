// Verify the native Factory chain separately from the Lab's acceptance checks.
// Resolve every record below the captured project using IDs, never stored paths.
import { execFileSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { templateVersion } from '../../../../crew-ui/flows.mjs'
import { grade } from '../inventory/case.mjs'
import { originalChecks } from '../../../src/delivery.js'
import { executable, sha } from '../isolation.mjs'
import { isRegressionProfile, normalizedRegressionChecks } from './regression-check.mjs'
import { readPendingChain } from './activity.mjs'
import { matchesCommit, readDeliverySnapshot } from './task-chain.mjs'
import { sourceNames } from './source.mjs'
import { verifyVisible } from './snapshot.mjs'

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const taskName = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(value)
const duration = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 24 * 60 * 60 * 1000 ? ms : null
const exact = (record, keys) => record && isDeepStrictEqual(Object.keys(record).sort(), [...keys].sort())
const requestName = (task, attemptId) => 'flow-' + sha(task).slice(0, 8) + '-' + attemptId

function directory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return stat?.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o022)
}

function privateText(path, limit) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        stat.mode & 0o077 || stat.size > limit) return null
    const bytes = readFileSync(fd)
    if (bytes.length > limit) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

function record(path, limit = 2 * 1024 * 1024) {
  try { return JSON.parse(privateText(path, limit)) } catch { return null }
}

function events(path, requestId) {
  try {
    const text = privateText(path, 8 * 1024 * 1024)
    if (!text?.endsWith('\n')) return null
    const lines = text.trimEnd().split('\n')
    if (lines.length > 10000 || lines.some(line => line.length > 128 * 1024)) return null
    const journal = lines.map(line => JSON.parse(line))
    return journal.every(event => event?.id === requestId) ? journal : null
  } catch { return null }
}

function isRoot(job) {
  return job?.scope === 'global' && [job.task, job.parentId, job.replyTo, job.actionId].every(value => value == null) &&
    !job.delegated && !job.scheduled && !job.autopilot
}

function uniqueJob(project, jobId) {
  const state = join(project, '.crew')
  const operator = join(state, 'operator-chat')
  if (!uuid(jobId) || ![project, state, operator].every(directory)) return null
  const jobs = record(join(operator, 'jobs.json'), 32 * 1024 * 1024)
  if (jobs?.workspace !== project || !Array.isArray(jobs.jobs) || jobs.jobs.length > 100) return null
  const roots = jobs.jobs.filter(isRoot)
  const job = roots[0]
  return roots.length === 1 && job?.id === jobId && Number.isSafeInteger(job.startedAt) ? job : null
}

function checkCandidate(candidate, expected, tree) {
  return candidate?.version === 1 && oid(candidate.base) && hash(candidate.digest) && candidate.tree === tree &&
    isDeepStrictEqual(candidate, expected)
}

function verification(journal, run, tree) {
  const review = run.lastReview
  const outcome = run.outcome
  if (!journal?.length || run.phase !== 'review' || outcome?.type !== 'review' ||
      review?.verdict !== 'approved' || !Array.isArray(review.findings) || review.findings.length ||
      !checkCandidate(review.candidate, outcome.candidate, tree) || !Number.isSafeInteger(review.attempt) ||
      review.attempt < 1 || outcome.attempt !== review.attempt || !Array.isArray(run.task?.checks) || !run.task.checks.length) return null
  const final = journal.at(-1)
  const verdict = journal.findLastIndex(event => event.type === 'review-verdict')
  if (final.type !== 'review' || !checkCandidate(final.candidate, review.candidate, tree) ||
      verdict < 0 || journal[verdict].verdict !== 'approved' || journal[verdict].attempt !== review.attempt ||
      !checkCandidate(journal[verdict].candidate, review.candidate, tree)) return null
  const reviewing = journal.findLastIndex(event => event.type === 'reviewing')
  if (reviewing < 0 || reviewing >= verdict || journal[reviewing].attempt !== review.attempt ||
      !checkCandidate(journal[reviewing].candidate, review.candidate, tree)) return null

  const checks = journal.slice(0, reviewing).filter(event =>
    event.type === 'checked' && checkCandidate(event.candidate, review.candidate, tree))
  const commands = checks.slice(-run.task.checks.length).map(event => event.command)
  return isDeepStrictEqual(commands, run.task.checks) ? commands.length : null
}

function proofOf({ project, rootJob, link, regressionCheck, chain = false, integrationStage }) {
  const { task, runId, attemptId, requestId } = link ?? {}
  if (!taskName(task) || !uuid(runId) || !uuid(attemptId) || requestId !== requestName(task, attemptId)) return null
  const flowRoot = join(project, '.crew', 'flows')
  const snapshots = join(flowRoot, 'factory')
  const gitRoot = join(project, '.git')
  const requests = join(gitRoot, 'crew-requests')
  const runs = join(gitRoot, 'crew-runs')
  if (![flowRoot, snapshots, gitRoot, requests, runs, join(requests, requestId), join(runs, requestId)].every(directory)) return null

  const flow = record(join(flowRoot, task + '.json'))
  const snapshot = record(join(snapshots, task + '.json'))
  const activeStep = integrationStage ? ({ pr: 2, acceptance: 3, integrate: 4 }[integrationStage]) : null
  const flowReady = activeStep ? flow?.status === 'running' && flow.step === activeStep &&
    flow.dagu?.status === 'waiting' && flow.dagu.stepId === 'stage_' + activeStep && !flow.dagu.pending :
    flow?.status === 'completed' && flow.dagu?.status === 'succeeded' && flow.dagu.stepId === null && !flow.dagu.pending &&
    Array.isArray(flow.timeline) && flow.timeline.some(row => row?.event === 'completed')
  if (!flowReady || flow?.task !== task || flow.engine !== 'dagu' || flow.mergedOutside ||
      flow.dagu?.runId !== runId || flow.dagu.name !== 'crew-' + runId.replaceAll('-', '') ||
      !Array.isArray(flow.timeline)) return null
  if (snapshot?.task !== task || snapshot.id !== requestId || snapshot.attemptId !== attemptId ||
      snapshot.status !== 'review' || snapshot.finished !== true || !Number.isSafeInteger(snapshot.step) ||
      flow.steps?.[snapshot.step - 1]?.engine !== 'factory' ||
      !flow.timeline.some(row => row?.event === 'succeeded' && row.step === snapshot.step && row.jobId === attemptId)) return null

  const changes = snapshot.changedFiles
  if (!Array.isArray(snapshot.applied) || !Array.isArray(changes) || !changes.length || new Set(changes).size !== changes.length ||
      changes.some(name => !sourceNames.includes(name) || !snapshot.applied.includes(name))) return null
  const request = record(join(requests, requestId, 'state.json'))
  const run = record(join(runs, requestId, 'state.json'))
  if (request?.id !== requestId || run?.task?.id !== requestId || !oid(request.base) ||
      request.base !== snapshot.base || request.base !== run.workspace?.base ||
      !isDeepStrictEqual(request.files, run.task.files) || changes.some(name => !request.files?.includes(name)) ||
      !Array.isArray(run.outcome?.files) || !isDeepStrictEqual([...changes].sort(), [...run.outcome.files].sort()) ||
      run.outcome?.candidate?.base !== request.base || !oid(run.outcome.candidate.tree)) return null
  if (regressionCheck !== undefined && !normalizedRegressionChecks(run.task.checks, regressionCheck)) return null
  const tree = run.outcome.candidate.tree
  const journal = events(join(runs, requestId + '.jsonl'), requestId)
  const checkCount = verification(journal, run, tree)
  const start = Date.parse(flow.createdAt)
  const end = Date.parse(flow.updatedAt)
  if (!checkCount || !Number.isSafeInteger(start) || start < rootJob.startedAt || duration(end - start) === null) return null
  if (chain) {
    // A retry may leave earlier successes in the timeline and journal. Only
    // the final Factory stage's last approved attempt can explain a commit.
    const step = flow.steps.findLastIndex(row => row?.engine === 'factory') + 1
    const success = flow.timeline.findLast(row => row?.event === 'succeeded' && flow.steps[row.step - 1]?.engine === 'factory')
    if (snapshot.pr || snapshot.step !== step || success?.step !== step || success.jobId !== attemptId ||
        !['starting', 'running', 'completed'].includes(request.phase) || run.workerAttempts !== run.outcome.attempt ||
        journal.at(-1).attempt !== run.workerAttempts || !Array.isArray(journal.at(-1).files) ||
        !isDeepStrictEqual(journal.at(-1).files.toSorted(), changes.toSorted()) ||
        !isDeepStrictEqual(snapshot.applied.toSorted(), changes.toSorted())) return null
    if (integrationStage) {
      const expected = { engine: 'factory', commit: 'local', integration: ['pr', 'acceptance', 'integrate'] }
      const policy = record(join(project, '.crew', 'factory.json'))
      const current = flow.timeline.at(-1)
      if (!isDeepStrictEqual(policy?.operatorDelivery, expected) || flow.steps?.length !== 4 ||
          flow.steps[0]?.engine !== 'factory' || flow.steps.slice(1).some((row, index) =>
            row?.engine !== 'local' || row.status !== expected.integration[index]) ||
          activeStep < 2 || current?.event !== 'running' || current.step !== activeStep ||
          current.jobId !== flow.jobId || current.attemptId !== flow.jobId || current.session !== task ||
          current.sessionId !== flow.sessionId || current.agent !== flow.steps[activeStep - 1]?.agent ||
          !uuid(flow.jobId ?? '') || !uuid(flow.sessionId ?? '') ||
          flow.timeline.filter(row => row?.event === 'succeeded' && row.step === 1 && row.jobId === attemptId).length !== 1 ||
          Array.from({ length: activeStep - 2 }, (_, offset) => offset + 2)
            .some(prior => !flow.timeline.some(row => row?.event === 'succeeded' && row.step === prior))) return null
      try {
        if (flow.version !== templateVersion(flow.steps, flow.after, flow.plan)) return null
      } catch { return null }
    }
    originalChecks(journal, run.workerAttempts, run.outcome.candidate, run.task.checks)
    return { base: request.base, tree, files: changes.toSorted(), checksPassed: checkCount }
  }
  return { task, runId, attemptId, requestId, stage: snapshot.step, tree,
    candidateDigest: run.outcome.candidate.digest, checkCount, elapsedMs: end - start }
}

export function observeFactoryExecution(project, { jobId, links, deliveredTree, regressionCheck } = {}) {
  const fallback = { version: 1, status: 'indeterminate', elapsedMs: null }
  try {
    const rootJob = uniqueJob(project, jobId)
    if (!rootJob) return fallback
    const elapsedMs = rootJob.status === 'done' ? duration(rootJob.ms) : null
    if (!Array.isArray(links) || links.length > 100 || rootJob.status !== 'done') return { ...fallback, elapsedMs }
    if (!links.length) {
      const snapshots = lstatSync(join(project, '.crew', 'flows', 'factory'), { throwIfNoEntry: false })
      return snapshots ? { ...fallback, elapsedMs } : { version: 1, status: 'absent', elapsedMs }
    }
    if (!oid(deliveredTree)) return { ...fallback, elapsedMs }
    const proofs = new Map()
    for (const link of links) {
      const proof = proofOf({ project, rootJob, link, regressionCheck })
      if (proof) proofs.set(proof.requestId, proof)
    }
    const matching = [...proofs.values()].filter(proof => proof.tree === deliveredTree)
    if (matching.length === 1) {
      const { task, runId, attemptId, requestId, ...candidate } = matching[0]
      return { version: 1, status: 'confirmed', elapsedMs, proof: {
        flowDigest: sha(JSON.stringify([task, runId])), attemptDigest: sha(JSON.stringify([attemptId, requestId])), ...candidate,
      } }
    }
    if (!matching.length && proofs.size === 1) {
      return { ...fallback, elapsedMs, reason: 'different-delivery', reviewedTree: [...proofs.values()][0].tree }
    }
    return { ...fallback, elapsedMs }
  } catch { return fallback }
}

function confirmedReceipt(project, rootJob, { task, runId, tree, commit }, proof) {
  const receipts = join(project, '.git', 'crew-commit-receipts')
  if (!directory(receipts)) return false
  const saved = record(join(receipts, sha(task + '\0' + runId) + '.json'), 16 * 1024)
  return saved?.version === 1 && saved.task === task && saved.runId === runId && saved.commit === commit &&
    saved.tree === tree && proof.tree === tree && Date.parse(saved.completedAt) >= rootJob.startedAt &&
    saved.verification?.review === 'approved' && saved.verification.checksPassed === proof.checksPassed &&
    Array.isArray(saved.files) && isDeepStrictEqual(saved.files.toSorted(), proof.files)
}

export async function observeTaskChain(project, { jobId, links, commits, seed, head, deliveredTree, regressionCheck, minTasks, chained, chainId } = {}) {
  const validMinimum = Number.isSafeInteger(minTasks) && minTasks >= 2 && minTasks <= 14
  const failed = (reason, status = 'indeterminate') =>
    ({ status, minTasks: validMinimum ? minTasks : null, contributingTasks: 0, reason, tasks: [] })
  try {
    const rootJob = uniqueJob(project, jobId)
    if (!rootJob || rootJob.status !== 'done') return failed('unverified-job')
    if ((chained && !hash(chainId)) || !validMinimum || !isRegressionProfile(regressionCheck) || ![seed, head, deliveredTree].every(oid) ||
        !Array.isArray(links) || links.length > 100 || !Array.isArray(commits) || commits.length > 100 ||
        !commits.length) return failed('missing-evidence')
    const deliveries = new Map()
    const attempts = new Set()
    for (const entry of commits) {
      const { task, runId, commit, tree } = entry ?? {}
      if (entry?.jobId !== jobId || !taskName(task) || !uuid(runId) || !oid(commit) || !oid(tree)) return failed('unverified-commit')
      const prior = deliveries.get(commit)
      if (prior && prior.task === task && prior.runId === runId && prior.tree === tree) continue
      if (prior || [...deliveries.values()].some(row => row.task === task || row.runId === runId)) return failed('duplicate-delivery', 'rejected')
      const [link, ...repeats] = links.filter(row => row?.task === task && row.runId === runId)
      if (!link || attempts.has(link.attemptId) || repeats.some(row => !isDeepStrictEqual(row, link))) return failed('unverified-factory')
      const proof = proofOf({ project, rootJob, link, regressionCheck, chain: true })
      if (!proof) return failed('unverified-factory')
      if (!confirmedReceipt(project, rootJob, entry, proof)) return failed('unverified-commit')
      attempts.add(link.attemptId)
      deliveries.set(commit, { task, runId, commit, ...proof })
    }
    const { evaluateChain } = await import('./task-chain.mjs')
    return await evaluateChain(project, { seed, head, deliveredTree, minTasks }, [...deliveries.values()])
  } catch { return failed('unverified-factory') }
}

export async function pendingIntegration(project, { jobId, seed, regressionCheck, minTasks, index, base, stage } = {}) {
  try {
    const stageStep = ({ pr: 2, acceptance: 3, integrate: 4 })[stage]
    if (!stageStep || !uuid(jobId) || !oid(seed) || !oid(base) || !Number.isSafeInteger(index) || index < 1 ||
        !Number.isSafeInteger(minTasks) || minTasks < 2 || minTasks > 14 || !isRegressionProfile(regressionCheck)) return null
    const rootJob = uniqueJob(project, jobId)
    if (!rootJob || rootJob.status !== 'running') return null
    const chain = readPendingChain(project, jobId)
    if (!chain || chain.index !== index || chain.total < minTasks || chain.seed !== seed ||
        chain.flow !== 'delivery' || chain.tasks[index - 1]?.status !== 'running') return null
    const current = chain.tasks[index - 1]
    if (!uuid(current.runId)) return null
    for (const prior of chain.tasks.slice(0, index - 1)) {
      const flowFile = join(project, '.crew', 'flows', 'factory', prior.task + '.json')
      const snapshot = record(flowFile)
      if (!snapshot || !uuid(snapshot.attemptId) || !snapshot.base) return null
      const link = { task: prior.task, runId: prior.runId, attemptId: snapshot.attemptId,
        requestId: requestName(prior.task, snapshot.attemptId) }
      const proof = proofOf({ project, rootJob, link, regressionCheck, chain: true })
      if (!proof || !confirmedReceipt(project, rootJob, prior, proof)) return null
    }

    const flowFile = join(project, '.crew', 'flows', 'factory', current.task + '.json')
    const snapshot = record(flowFile)
    if (!snapshot || !uuid(snapshot.attemptId)) return null
    const flow = record(join(project, '.crew', 'flows', current.task + '.json'))
    if (flow?.version !== chain.templateVersion || chain.branch !== 'refs/heads/main' ||
        !isDeepStrictEqual(chain.integration, ['pr', 'acceptance', 'integrate']) || !hash(chain.integrationVersion)) return null
    const link = { task: current.task, runId: current.runId, attemptId: snapshot.attemptId,
      requestId: requestName(current.task, snapshot.attemptId) }
    const proof = proofOf({ project, rootJob, link, regressionCheck, chain: true, integrationStage: stage })
    const receipt = record(join(project, '.git', 'crew-commit-receipts', sha(current.task + '\0' + current.runId) + '.json'), 16 * 1024)
    if (!proof || proof.base !== base || !receipt || !oid(receipt.commit) || receipt.tree !== proof.tree ||
        !confirmedReceipt(project, rootJob, { ...current, commit: receipt.commit, tree: receipt.tree }, proof)) return null

    const git = executable('git')
    const env = { PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '' }
    const read = (...args) => new TextDecoder('utf-8', { fatal: true }).decode(execFileSync(git,
      ['--git-dir=.git', ...args], { cwd: project, env, timeout: 5000, maxBuffer: 64 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'] }))
    const head = read('rev-parse', '--verify', 'HEAD').trim()
    if (head !== receipt.commit || !matchesCommit(read, head, proof.tree, base) || !indexMatchesTree(read, proof.tree)) return null
    const files = readDeliverySnapshot(project, proof)
    if (!files) return null

    let checks = null, visible = null
    if (stage !== 'pr') {
      checks = await grade('T05', files)
      const names = Object.keys(checks)
      if (names.length !== 16 || names.some(name => typeof checks[name] !== 'boolean')) return null
      visible = verifyVisible(files).status === 'passed'
    }
    return { chainId: chain.chainId, index, total: chain.total, task: current.task, runId: current.runId,
      base, head, tree: proof.tree, checksPassed: proof.checksPassed, checks, visible }
  } catch { return null }
}

function indexMatchesTree(read, tree) {
  try {
    const index = read('ls-files', '--stage', '-z').split('\0').filter(Boolean).map(row => {
      const match = /^(100644|100755|120000|160000) ([a-f0-9]{40}) ([0-3])\t(.+)$/.exec(row)
      return match ? [match[1], match[2], match[3], match[4]] : null
    })
    const expected = read('ls-tree', '-r', '-z', tree).split('\0').filter(Boolean).map(row => {
      const match = /^(100644|100755|120000|160000) blob ([a-f0-9]{40})\t(.+)$/.exec(row)
      return match ? [match[1], match[2], '0', match[3]] : null
    })
    return index.length === expected.length && index.every((row, position) => row && expected[position] &&
      isDeepStrictEqual(row, expected[position]))
  } catch { return false }
}

export function checkedFactoryExecution(evidence, deliveredTree) {
  const fallback = { version: 1, status: 'indeterminate', elapsedMs: null }
  if (evidence?.version !== 1 || (evidence.elapsedMs !== null && duration(evidence.elapsedMs) === null)) return fallback
  if (['absent', 'indeterminate'].includes(evidence.status) && exact(evidence, ['version', 'status', 'elapsedMs'])) return evidence
  if (evidence.status === 'indeterminate' && evidence.reason === 'different-delivery' && oid(deliveredTree) &&
      oid(evidence.reviewedTree) && evidence.reviewedTree !== deliveredTree &&
      exact(evidence, ['version', 'status', 'elapsedMs', 'reason', 'reviewedTree'])) return evidence
  if (evidence.status !== 'confirmed' || !exact(evidence, ['version', 'status', 'elapsedMs', 'proof'])) return fallback
  const proof = evidence.proof
  if (!exact(proof, ['flowDigest', 'attemptDigest', 'stage', 'tree', 'candidateDigest', 'checkCount', 'elapsedMs']) ||
      !hash(proof.flowDigest) || !hash(proof.attemptDigest) || !Number.isSafeInteger(proof.stage) || proof.stage < 1 ||
      !oid(proof.tree) || proof.tree !== deliveredTree || !hash(proof.candidateDigest) ||
      !Number.isSafeInteger(proof.checkCount) || proof.checkCount < 1 || proof.checkCount > 100 ||
      duration(proof.elapsedMs) === null) return fallback
  return evidence
}
