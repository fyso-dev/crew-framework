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

export function contract(item, maxAttempts, context) {
  const { title, files, checks, criteria } = item.task
  return { title, files, checks, persistCodexSessions: false, compressContext: false,
    ...(context && { context }), workflow: { criteria, mode: 'auto', maxAttempts,
      worker: { provider: 'codex', model, network: false } } }
}

function observe(box, task, result, trial) {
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
  trial.reviews = reviews.map(e => ({
    attempt: e.attempt, verdict: e.verdict, candidate: e.candidate?.digest,
    findings: e.findings?.map(finding => fingerprint(finding)) ?? null,
  }))
  trial.attempts = Array.from({ length: Math.max(rows.length, calls) }, (_, i) => {
    const prefix = join(box.root, String(i + 1))
    const start = readJson(prefix + '.dispatch')
    const done = readJson(prefix + '.done')
    const provider = readJson(prefix + '.provider')
    const row = rows[i]
    const usage = readJson(prefix + '.usage') ?? row
    return {
      role: start?.role ?? row?.kind, attempt: row?.attempt ?? null,
      startedAt: start?.startedAt ?? null, finishedAt: done?.finishedAt ?? null,
      session: done?.session ?? provider?.session ?? null, error: readJson(prefix + '.error')?.reason ?? null,
      provider: provider ? { turn: provider.turn, returnedAt: provider.returnedAt, exitCode: provider.exitCode,
        aliasWarning: provider.aliasWarning } : null,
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
  const { workspace, outcome } = state
  if (dirname(workspace.cwd) !== box.temp || workspace.branch !== 'crew/' + task.id ||
      workspace.base !== trial.seed) return 'workspace-mismatch'
  verifyWorkspace(box.repo, workspace)
  trial.worktree = sha(workspace.cwd)
  const captured = captureCandidate(workspace)
  const same = event => isDeepStrictEqual(event?.candidate, captured.candidate)
  const checks = history.filter(e => e.type === 'checked' && same(e)).map(e => e.command)
  trial.candidate = captured.candidate
  trial.visible = isDeepStrictEqual(task.checks, checks)
  const pauses = ['review-exhausted', 'check-exhausted', 'check-repeated']
  if (state.phase === 'paused' && pauses.includes(outcome?.reason) && same(outcome)) {
    trial.accepted = false
    return outcome.reason
  }
  if (result.code !== 0 || state.phase !== 'review' || outcome.type !== 'review' || history.at(-1)?.type !== 'review' ||
      !same(outcome) || !same(history.at(-1)) || !same(state.lastReview) || !same(reviews.at(-1)) ||
      reviews.at(-1)?.attempt !== workers.length || reviews.at(-1)?.verdict !== 'approved' ||
      state.lastReview.verdict !== 'approved' || !trial.visible || !captured.candidate.tree ||
      captured.files.some(file => !task.files.includes(file))) return 'delivery-unconfirmed'
  return { captured, workspace }
}

async function run(box, item, task, config, live, trial) {
  const path = join(box.root, 'task.json')
  save(path, task)
  install(box, item, config, live)
  const started = performance.now()
  const result = await execute(process.execPath, [box.cli, 'run', path], {
    cwd: box.repo, env: box.env, timeout: config.timeoutSeconds * 1000,
  })
  trial.factoryMs = Math.round(performance.now() - started)
  const evidence = observe(box, task, result, trial)
  if (typeof evidence === 'string') return evidence
  const { captured, workspace } = evidence
  const { grade } = await import(pathToFileURL(join(item.path, 'check.mjs')))
  let inputFailure
  const checks = grade(readFiles(workspace.cwd, task.files), detail => { inputFailure = detail })
  requireSameCandidate(captured, captureCandidate(workspace))
  if (!checks || !Object.keys(checks).length ||
      !isDeepStrictEqual(Object.keys(checks).sort(), Object.keys(item.acceptance).sort()) ||
      Object.values(checks).some(pass => typeof pass !== 'boolean')) {
    return 'acceptance-unconfirmed'
  }
  trial.checks = checks
  if (item.id === 'reservas' && checks['invalid-input'] === false && inputFailure) trial.inputFailure = inputFailure
  trial.accepted = Object.values(checks).every(Boolean)
  return trial.accepted ? 'accepted' : 'acceptance-failed'
}

let current
export function interrupt() {
  if (current) cleanup(current)
}

// Recreate every trial. There is no resume path through this function.
export async function measure(item, revision, task, config, live) {
  const start = performance.now()
  const trial = { seed: item.base, startedAt: new Date().toISOString(), phase: null, accepted: null,
    attempts: [], retries: null, duplicates: null, visible: null, checks: null }
  try {
    if (harness(item) !== config.harness) throw Error()
    current = prepare(item, revision)
    trial.reason = await run(current, item, task, config, live, trial)
    if (harness(item) !== config.harness) throw Error()
  } catch {
    trial.accepted = null
    trial.reason = 'evidence-unavailable'
  } finally {
    if (current) cleanup(current)
    current = undefined
  }
  return { ...trial, finishedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - start) }
}
