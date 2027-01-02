import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { captureCandidate, requireSameCandidate } from '../../src/candidate.js'
import { resolveTask } from '../../src/engine.js'
import { events, runIds } from '../../src/events.js'
import { verifyWorkspace } from '../../src/git.js'
import { usageAttempts } from '../../src/usage.js'
import { execute, readJson } from '../lib/harness.mjs'
import { cleanup, fingerprint, harness, prepare, readFiles, save, sha } from './isolation.mjs'
import { install, model } from './provider.mjs'
import { holdoutGate, probeHoldouts } from './holdouts.mjs'
import { finding } from './chat/control.mjs'

export function contract(item, maxAttempts, context) {
  const { title, files, checks, criteria } = item.task
  return { title, files, checks, persistCodexSessions: false, compressContext: false,
    ...(context && { context }), workflow: { criteria, mode: 'auto', maxAttempts,
      worker: { provider: 'codex', model, network: false } } }
}

function observe(box, task, result, trial, recovery, learning, captureSources) {
  const runs = join(box.repo, '.git', 'crew-runs')
  const history = events(runs, task.id)
  const state = readJson(join(runs, task.id, 'state.json'))
  const rows = usageAttempts(runs, task.id, history)
  const calls = readdirSync(box.root).filter(name => name.endsWith('.dispatch')).length
  const reviews = history.filter(e => e.type === 'review-verdict')
  trial.phase = state?.phase ?? null
  trial.exitCode = result.code
  const ids = runIds(runs)
  const starts = history.filter(event => event.type === 'plan').length
  trial.duplicates = starts && ids.includes(task.id) ? starts - 1 + ids.length - 1 : null
  const launches = history.filter(e => e.type === 'attempt' && e.stage === 'executing')
  const instructions = history.filter(e => ['steered', 'plan-approved', 'pause-requested', 'awaiting-approval'].includes(e.type))
  if (learning && starts === 1 && state?.attempt === 1 && launches.length === 1 && launches[0].attempt === 1 &&
      isDeepStrictEqual(launches[0].steering, { steeringHashes: [], steeringNames: [] })) {
    trial.operatorEvents = instructions.length
  }
  if (recovery) {
    const initial = readJson(join(box.root, 'rejection.json'))
    const first = history.indexOf(reviews[0])
    if (initial && initial.runId === task.id && initial.worktree === sha(state?.workspace?.cwd ?? '') &&
        isDeepStrictEqual(initial.candidate, reviews[0]?.candidate) && reviews[0].verdict === 'changes-requested' &&
        isDeepStrictEqual(reviews[0].findings, [finding]) && initial.feedback === fingerprint(finding) &&
        isDeepStrictEqual(history.slice(0, first).filter(e => e.type === 'checked' &&
          isDeepStrictEqual(e.candidate, initial.candidate)).map(e => e.command), task.checks)) {
      trial.initial = { ...initial, visible: true }
    }
    // Only count the operator channels inside this isolated Factory run.
    // There is no claim about outside help, setup or earlier lab development.
    if (starts === 1 && state?.attempt === 1 && launches.length === 2 && first > history.indexOf(launches[0]) &&
        first < history.indexOf(launches[1]) && launches.every((event, i) => event.attempt === i + 1 &&
          isDeepStrictEqual(event.steering, { steeringHashes: [], steeringNames: [] }))) {
      trial.operatorEvents = instructions.length
    }
  }
  trial.reviews = reviews.map(e => ({
    attempt: e.attempt, verdict: e.verdict, candidate: e.candidate?.digest,
    findings: e.findings?.map(finding => fingerprint(finding)) ?? null,
  }))
  trial.attempts = Array.from({ length: Math.max(rows.length, calls) }, (_, i) => {
    const prefix = join(box.root, String(i + 1))
    const start = readJson(prefix + '.dispatch')
    const done = readJson(prefix + '.done')
    const provider = readJson(prefix + '.provider')
    const context = (learning || captureSources) && readJson(prefix + '.context')
    const row = rows[i]
    const usage = readJson(prefix + '.usage') ?? row
    return {
      role: start?.role ?? row?.kind, attempt: row?.attempt ?? null,
      ...(learning && context && { request: context.request, lesson: context.lesson }),
      startedAt: start?.startedAt ?? null, finishedAt: done?.finishedAt ?? null,
      session: done?.session ?? provider?.session ?? null, error: readJson(prefix + '.error')?.reason ?? null,
      provider: provider ? { turn: provider.turn, returnedAt: provider.returnedAt, exitCode: provider.exitCode,
        aliasWarning: provider.aliasWarning, ...(provider.model && { model: provider.model }) } : null,
      ...(captureSources && context && { context }),
      input: usage?.input ?? null, cached: usage?.cached ?? null, output: usage?.output ?? null, usd: usage?.usd ?? null,
    }
  })
  if (result.timedOut) return 'timeout'
  const failed = trial.attempts.find(row => row.error)
  if (failed) return failed.error
  if (!state || result.error || trial.duplicates !== 0 ||
      !isDeepStrictEqual(state.task, resolveTask(task)) || !state.workspaceReady ||
      history.some(event => event.id !== task.id)) return 'run-unconfirmed'
  const workers = rows.filter(row => row.kind === 'worker')
  if (!calls || calls !== rows.length || !workers.length || workers.length !== state.workerAttempts ||
      workers.some((row, index) => row.attempt !== index + 1) || workers.length > task.workflow.maxAttempts ||
      rows.some((row, i) => row.provider !== 'codex' || row.model !== model ||
        row.kind !== trial.attempts[i].role || !trial.attempts[i].session)) return 'dispatch-unconfirmed'
  trial.retries = workers.length - 1
  if (learning && trial.operatorEvents !== 0) return 'run-unconfirmed'
  const { workspace, outcome } = state
  if (dirname(workspace.cwd) !== box.temp || workspace.branch !== 'crew/' + task.id ||
      workspace.base !== trial.seed) return 'workspace-mismatch'
  verifyWorkspace(box.repo, workspace)
  trial.worktree = sha(workspace.cwd)
  const captured = captureCandidate(workspace)
  const same = event => isDeepStrictEqual(event?.candidate, captured.candidate)
  if (recovery && (!trial.initial || trial.operatorEvents !== 0 || workers.length !== 2 ||
      !isDeepStrictEqual(rows.map(r => r.kind).slice(0, 4), ['plan', 'worker', 'review', 'worker']))) {
    return 'recovery-unconfirmed'
  }
  const finalHistory = recovery ? history.slice(history.indexOf(reviews[0]) + 1) : history
  const checks = finalHistory.filter(e => e.type === 'checked' && same(e)).map(e => e.command)
  trial.candidate = captured.candidate
  trial.visible = isDeepStrictEqual(task.checks, checks)
  const pauses = ['review-exhausted', 'check-exhausted', 'check-repeated', 'worker-no-changes', 'no-change-needed']
  if (state.phase === 'paused' && pauses.includes(outcome?.reason) && same(outcome)) {
    trial.accepted = false
    if (captureSources && captured.candidate.tree && captured.files.every(file => task.files.includes(file))) {
      return { captured, workspace, reason: outcome.reason }
    }
    return outcome.reason
  }
  if (result.code !== 0 || state.phase !== 'review' || outcome.type !== 'review' || history.at(-1)?.type !== 'review' ||
      !same(outcome) || !same(history.at(-1)) || !same(state.lastReview) || !same(reviews.at(-1)) ||
      reviews.at(-1)?.attempt !== workers.length || reviews.at(-1)?.verdict !== 'approved' ||
      state.lastReview.verdict !== 'approved' || !trial.visible || !captured.candidate.tree ||
      captured.files.some(file => !task.files.includes(file))) return 'delivery-unconfirmed'
  return { captured, workspace }
}

async function run(box, item, task, config, live, trial, monitor, capture) {
  const path = join(box.root, 'task.json')
  save(path, task)
  install(box, item, config, live)
  const stop = monitor?.watch(box)
  const started = performance.now()
  const result = await execute(process.execPath, [box.cli, 'run', path], {
    cwd: box.repo, env: box.env, timeout: config.timeoutSeconds * 1000,
  }).finally(() => stop?.())
  trial.factoryMs = Math.round(performance.now() - started)
  const learning = config.exercise === 'learning' || config.exercise === 'claude-learning'
  const evidence = observe(box, task, result, trial, live?.recovery, learning, config.sourceEvidence)
  if (typeof evidence === 'string') return evidence
  // The chat image contains only its pinned inputs. Source reports belong to the inventory suite.
  const { makeSourceEvidence } = config.sourceEvidence ? await import('./evidence/source.mjs') : {}
  const { captured, workspace, reason } = evidence
  if (reason) {
    // Rejections keep their verdict even if the available delivery cannot be
    // represented by the three regular, bounded editable files.
    let files
    try { files = readFiles(workspace.cwd, task.files) } catch { return reason }
    requireSameCandidate(captured, captureCandidate(workspace))
    trial.reason = reason
    const source = makeSourceEvidence(config, { ...trial, ticket: item.id }, files)
    if (Buffer.byteLength(JSON.stringify(source)) <= 512 * 1024) trial.evidence = source
    return reason
  }
  monitor?.grading()
  const grade = item.grade ?? (await import(pathToFileURL(join(item.path, 'check.mjs')))).grade
  let inputFailure
  const files = readFiles(workspace.cwd, task.files)
  const graded = await grade(files, detail => { inputFailure = detail },
    config.sourceEvidence && { evidence: true, mode: 'live' })
  const checks = config.sourceEvidence ? graded.checks : graded
  if (learning) trial.holdoutProof = await config.probe(files['service.mjs'], captured.candidate.digest, trial.reviews[0].verdict)
  requireSameCandidate(captured, captureCandidate(workspace))
  if (!checks || !Object.keys(checks).length ||
      !isDeepStrictEqual(Object.keys(checks).sort(), Object.keys(item.acceptance).sort()) ||
      Object.values(checks).some(pass => typeof pass !== 'boolean')) {
    return 'acceptance-unconfirmed'
  }
  trial.checks = checks
  if (live?.recovery) trial.gradedAt = new Date().toISOString()
  if (item.id === 'reservas' && checks['invalid-input'] === false && inputFailure) trial.inputFailure = inputFailure
  if (learning) return 'holdouts-pending'
  trial.accepted = Object.values(checks).every(Boolean)
  trial.reason = trial.accepted ? 'accepted' : 'acceptance-failed'
  if (config.sourceEvidence) {
    const source = makeSourceEvidence(config, { ...trial, ticket: item.id }, files, { trace: graded.validations })
    if (Buffer.byteLength(JSON.stringify(source)) <= 512 * 1024) trial.evidence = source
  }
  if (trial.accepted) capture?.({ tree: captured.candidate.tree, files })
  return trial.reason
}

let current
export function interrupt() {
  if (current) cleanup(current)
}

// Recreate every trial. There is no resume path through this function.
export async function measure(item, revision, task, config, live, monitor, { inherited, onAccepted } = {}) {
  const start = performance.now()
  const trial = { seed: item.base, startedAt: new Date().toISOString(), phase: null, accepted: null,
    attempts: [], retries: null, duplicates: null, visible: null, checks: null }
  let delivery
  try {
    if (harness(item) !== config.harness) throw Error()
    current = prepare(item, revision, inherited)
    trial.seed = current.seed
    if (inherited) trial.seedTree = current.tree
    trial.reason = await run(current, item, task, config, live, trial, monitor, onAccepted && (value => { delivery = value }))
    if (harness(item) !== config.harness) throw Error()
    if (delivery) onAccepted(delivery)
  } catch {
    trial.accepted = null
    trial.reason = 'evidence-unavailable'
    delete trial.evidence
  } finally {
    if (current) cleanup(current)
    current = undefined
  }
  return { ...trial, finishedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - start) }
}

// The local host, like the isolated chat host, only releases hidden requests
// after observe() has verified the approval of the exact checked tree.
export async function rehearse(item, revision, task, config, condition) {
  const gate = holdoutGate()
  const trial = await measure(item, revision, task, {
    ...config, control: { runId: task.id, condition },
    probe(source, digest, verdict) {
      gate.reviewed(verdict)
      return probeHoldouts(source, gate.requests(digest))
    },
  })
  if (trial.reason === 'review-exhausted') gate.reviewed(trial.reviews[0].verdict)
  return gate.finish(trial)
}
