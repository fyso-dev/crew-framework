import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { captureCandidate, requireSameCandidate } from './candidate.js'
import {
  assertUnchanged, authorizedDelivery, buildCommit, originalChecks, recordedPublication, recheckDelivery, verifyCommit,
} from './delivery.js'
import { continueRun, events } from './events.js'
import { sameCandidate } from './flow-runner.js'
import { verifyWorkspace } from './git.js'
import { PushHookError, pushCandidate, remoteRefs } from './github.js'
import { stopOrphan } from './process-group.js'
import { inspectPR, llmlintAdvisories } from './pr-status.js'
import { refreshPublication } from './publication.js'
import { withQueueSlot } from './queue.js'
import { runState } from './run-state.js'
import { executeAttempt, matchesOriginalContract, pendingRecheck, recover } from './supervisor.js'

const inspect = (root, pr, parent, checks, options) => inspectPR(root, pr, parent, checks, { ...options, repair: true })

async function refreshRepairPublication({ root, state, store, log }, merged) {
  let observed
  await refreshPublication({ root, state, store, log, inspect(...args) {
    observed = merged ?? inspect(...args)
    const { open, facts, waiting, mergeabilityPending, ...report } = observed
    return report
  } }, true)
  return observed ?? state.publication
}

function requireHead(root, pr, parent) {
  if (remoteRefs(root, pr, parent, pr.sha) !== pr.sha) {
    throw new Error('Falta el head esperado de la rama del PR.')
  }
}

function approvedCandidate(root, state, history) {
  const { task, workspace, workerAttempts, outcome, lastReview } = state
  const candidate = outcome?.candidate
  if (state.phase !== 'review' || outcome?.type !== 'review' ||
      lastReview?.verdict !== 'approved' || lastReview.attempt !== workerAttempts ||
      !isDeepStrictEqual(lastReview.candidate, candidate)) {
    throw new Error('La reparación necesita un candidato aprobado.')
  }
  const checks = originalChecks(history, workerAttempts, candidate, task.checks)
  verifyWorkspace(root, workspace)
  const expected = captureCandidate(workspace)
  if (!isDeepStrictEqual(expected.candidate, candidate) ||
      !isDeepStrictEqual(expected.files, outcome.files) ||
      expected.files.some(file => !task.files.includes(file))) {
    throw new Error('El worktree difiere del candidato aprobado.')
  }
  return { expected, checks }
}

// Used again inside pre-push, after the operator hook, with the same Git
// context and immutable candidate evidence.
export function verifyRepairPush(root, workspace, expected, pr, checks, facts) {
  assertUnchanged(root, workspace, expected)
  const observed = inspect(root, pr, workspace.base, checks)
  if (!isDeepStrictEqual(observed.facts, facts)) {
    throw new Error('Cambió la evidencia del fallo del PR original.')
  }
  assertUnchanged(root, workspace, expected)
}

function releaseUndispatchedRepair(root, state, store, history, workerStatus) {
  const { repair, workerAttempts, checkpoint } = state
  if (state.group || repair.sha || repair.sending || repair.attempt !== workerAttempts + 1 ||
      history.some(event => event.type === 'attempt' && event.stage === 'executing' &&
        event.attempt === repair.attempt)) return false
  const beforeReservation = repair.preDispatch === true && !checkpoint
  if (!beforeReservation && !['prepared', 'spawn-failed'].includes(workerStatus)) return false

  const outcome = history.findLast(event => event.type === 'review')
  if (outcome?.candidate?.tree !== repair.priorTree) return false
  approvedCandidate(root, { ...state, phase: 'review', outcome }, history)
  state.phase = 'review'
  state.outcome = outcome
  delete state.repair
  delete state.checkpoint
  store.save(state)
  return true
}

async function completeRepair({ root, directory, state, store, log }) {
  const { repair, task, workspace } = state
  const history = events(directory, task.id)
  const { pr, parent, facts, attempt, priorTree } = repair
  const target = authorizedDelivery(root, task, history)
  const required = target.requiredChecks
  const reservation = history.findLast(event => event.type === 'repair-reserved')
  if (!reservation || !['pr', 'parent', 'facts', 'attempt', 'priorTree'].every(key =>
      isDeepStrictEqual(reservation[key], repair[key])) ||
      pr.branch !== workspace.branch || pr.repository !== target.repository || pr.base !== target.base) {
    throw new Error('La reserva de reparación no coincide con el contrato y el PR original.')
  }
  if (state.workerAttempts !== attempt || state.group) {
    throw new Error('El despacho de reparación no tiene un resultado verificable.')
  }
  const { expected, checks } = approvedCandidate(root, state, history)
  const { candidate } = expected
  if (!candidate.tree || candidate.tree === priorTree || history.some(event => event.type === 'repair-reserved' &&
      event.pr?.number === pr.number && event.priorTree === candidate.tree)) {
    throw new Error('La reparación volvió a un árbol ya entregado. Se requiere intervención.')
  }
  const previous = history.findLast(event => event.type === 'delivery-pr-verified' && event.sha === pr.sha)
  if (!previous || Object.keys(pr).some(key => previous[key] !== pr[key]) ||
      !isDeepStrictEqual(state.delivery.pr, pr) || parent !== workspace.base) {
    throw new Error('La reserva de reparación no coincide con el PR original.')
  }

  if (!repair.sha) {
    verifyRepairPush(root, workspace, expected, pr, required, facts)
    requireHead(root, pr, parent)
    await recheckDelivery({ root, task, checks, workspace, expected, log, control: {
      signal: new AbortController().signal,
      setGroup(group) {
        state.group = group
        store.save(state)
      },
    } })
    repair.sha = buildCommit(root, workspace, candidate, expected.files, task.delivery.title, pr.sha)
    repair.expected = expected
    store.save(state)
  }
  const { sha } = repair
  requireSameCandidate(repair.expected, expected)
  verifyCommit(root, sha, candidate, pr.sha)
  const next = { ...pr, sha }
  if (!repair.sending) {
    verifyRepairPush(root, workspace, expected, pr, required, facts)
    requireHead(root, pr, parent)
    repair.sending = true
    store.save(state)
    try {
      pushCandidate(root, pr, parent, sha, `
import { verifyRepairPush } from ${JSON.stringify(import.meta.url)}
verifyRepairPush(...${JSON.stringify([root, workspace, expected, pr, required, facts])})
`, pr.sha)
    } catch (error) {
      if (error instanceof PushHookError) {
        delete repair.sending
        store.save(state)
      }
      throw error
    }
  }

  const observed = inspectPR(root, next, parent, required, { repair: true, previousHead: pr.sha })
  // A verified merge proves the exact PR head even if the base moved or
  // GitHub deleted the branch. Queue acceptance still verifies the merge.
  if (observed.status !== 'merged') {
    requireHead(root, next, parent)
    if (observed.headPending) {
      log({ type: 'repair-waiting', message: observed.reason })
      return { status: 'pending', headPending: true }
    }
    if (!observed.open) throw new Error(observed.reason)
  }
  assertUnchanged(root, workspace, expected)
  const receipt = { type: 'delivery-pr-verified', ...next, previous: pr.sha, candidate, attempt }
  const last = history.findLast(event => event.type === receipt.type)
  if (last?.sha !== sha) log(receipt)
  else if (!Object.entries(receipt).every(([key, value]) => isDeepStrictEqual(last[key], value))) {
    throw new Error('El recibo del PR reparado no coincide.')
  }
  state.delivery = { pr: next, sha, identity: {
    candidate, attempt, target: { ...task.delivery, branch: pr.branch },
  } }
  delete state.repair
  state.publication = { stage: 'published', status: 'pending', ci: 'pending', reason: 'Reparación publicada.' }
  store.save(state)
  const refreshed = await refreshRepairPublication({ root, state, store, log },
    observed.status === 'merged' ? observed : undefined)
  if (observed.invalidCI || refreshed.invalidCI) {
    throw new Error((refreshed.invalidCI ? refreshed : observed).reason + ' Se requiere intervención.')
  }
  return { ...refreshed, repaired: true, exhausted: state.workerAttempts >= task.workflow.maxAttempts }
}

async function repairOnce({ root, directory, id, agent, store }) {
  const state = store.read()
  if (!state) throw new Error('No existe la ejecución ' + id)
  const log = continueRun(directory, id)
  try {
    const history = events(directory, id)
    const { task, workspace } = state
    const planned = history.findLast(event => event.type === 'workflow-plan')
    if (!state.workspaceReady || !state.plan || planned?.message !== state.plan ||
        task.workflow?.mode !== 'auto' || !task.delivery?.requiredChecks?.length ||
        !matchesOriginalContract(root, id, store, state, history, false)) {
      throw new Error('La reparación requiere el contrato y worktree originales de una entrega auto con CI requerida.')
    }
    if (state.repair) {
      const workerStatus = await recover(directory, id, store, state)
      if (state.phase === 'review' && state.group) {
        await stopOrphan(state.group)
        state.group = null
        store.save(state)
      }
      const unanswered = state.phase === 'paused' && state.outcome.reason === 'provider-error' &&
        state.checkpoint?.stage === 'reviewing'
      if (unanswered || (state.phase === 'paused' && state.environmentCheck)) {
        verifyWorkspace(root, workspace)
        // A review without a verdict repeats on the same candidate. Another one goes back to the checks.
        let checked
        if (unanswered) {
          if (sameCandidate(state.checkpoint.evidence, workspace)) checked = state.checkpoint.evidence
          else state.environmentCheck = captureCandidate(workspace).candidate
        }
        if (checked || pendingRecheck(state)) {
          const remoteRepair = { facts: state.repair.facts }
          const result = await executeAttempt({ root, store, state, agent, log, remoteRepair, checked })
          if (result || state.phase !== 'review') throw new Error('La reparación requiere intervención.')
        }
      }
      if (!releaseUndispatchedRepair(root, state, store, history, workerStatus)) {
        return await completeRepair({ root, directory, state, store, log })
      }
    }

    const { pr, parent, requiredChecks, needsVerificationReceipt } = recordedPublication(root, state, history)
    if (needsVerificationReceipt || !state.delivery?.pr || state.group || state.checkpoint?.reservation) {
      throw new Error('Falta el recibo de publicación original.')
    }
    const observed = await refreshRepairPublication({ root, state, store, log })
    if (observed.invalidCI) throw new Error(observed.reason)
    const exhausted = state.workerAttempts >= task.workflow.maxAttempts
    if (!observed.facts) return {
      ...observed, exhausted, ...(observed.waiting && { status: 'pending' }),
    }
    if (exhausted) {
      throw new Error('Se agotaron los intentos del worker de la ejecución original.')
    }
    const { expected } = approvedCandidate(root, state, history)
    requireHead(root, pr, parent)
    const facts = observed.facts
    const advisories = llmlintAdvisories(root, pr, parent, facts, task.files)
    const verify = () => {
      verifyRepairPush(root, workspace, expected, pr, requiredChecks, facts)
      requireHead(root, pr, parent)
    }
    const reservation = {
      pr, parent, facts, attempt: state.workerAttempts + 1, priorTree: expected.candidate.tree,
    }
    state.repair = { ...reservation, preDispatch: true }
    // The approved review's checkpoint belongs to the previous worker.
    delete state.checkpoint
    delete state.pendingCheckRepair
    store.save(state)
    log({ type: 'repair-reserved', ...reservation, message: 'Reparación reservada para el PR original.' })
    const result = await executeAttempt({ root, store, state, agent, log, remoteRepair: { facts, advisories, verify } })
    if (result || state.phase !== 'review') throw new Error('La reparación requiere intervención.')
    return await completeRepair({ root, directory, state, store, log })
  } catch (error) {
    log({ type: 'repair-blocked', message: error.message })
    return { status: 'blocked' }
  }
}

export async function repairRun({ root, directory, id, agent, watch = false }) {
  const store = runState(directory, id)
  // Repair assumes the fixed route, so it must not touch a run with its own.
  if (store.read()?.task?.workflow?.flow) {
    throw new Error('crew repair todavía no admite ejecuciones con workflow.flow propio. Corregí el PR a mano.')
  }
  while (true) {
    const result = await withQueueSlot(directory, id, () =>
      store.withOwner(() => repairOnce({ root, directory, id, agent, store }), { execution: true, wait: false }))
    const canWatch = result.status === 'pending' || result.mergeabilityPending ||
      (result.repaired && (result.facts || result.waiting))
    if (!watch || !canWatch) {
      if (result.repaired && result.status === 'blocked') {
        continueRun(directory, id)({ type: 'repair-blocked', message: result.reason + ' Se requiere intervención.' })
      }
      return result.headPending || result.status === 'blocked' ? 1 : 0
    }
    if (result.exhausted && result.facts) {
      continueRun(directory, id)({ type: 'repair-blocked', message: 'Se agotaron los intentos del worker de la ejecución original.' })
      return 1
    }
    await delay(5_000)
  }
}
