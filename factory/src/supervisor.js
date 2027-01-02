import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { checkOutput } from './check-output.js'
import { assignFindings, blockLayout, BlockStop, integrator, requireLaunchBudget, runBlocks } from './block-runner.js'
import { releaseOutputs } from './block-git.js'
import { captureCandidate, requireSameCandidate } from './candidate.js'
import { contextCompressionThreshold, summarizeContext } from './context-compression.js'
import { planReadOnly, reviewReadOnly, validSessionId } from './codex.js'
import { requireFactorySpace } from './disk-space.js'
import { hasOperatorApproval, requireOriginalMode } from './delivery.js'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { ensureSetup, environmentMessage, idleWorkerMessage, noChangeMessage, resolveTask, logPlan, runAttempt, ScopeError, snapshot } from './engine.js'
import { describeFlow, launchShortage, checksAfter, checksBefore } from './flow.js'
import { enterStage, flowStage, initialFlowState, pauseIfTouched, runFlow, sameCandidate } from './flow-runner.js'
import { continueRun, events, hasEvent, hasEvents, latestPhase, openRun, reconcileEventTail, runIds } from './events.js'
import { changedFiles, planWorkspace, prepareWorkspace, showDiff, verifyWorkspace } from './git.js'
import { closed } from './pr-status.js'
import { initialPublication, interruptPublication, publicationStatus, publishReviewed, refreshPublication } from './publication.js'
import { ProcessGroupInterrupted, stopOrphan } from './process-group.js'
import { ProviderError } from './provider-error.js'
import { BusyError, runState } from './run-state.js'
import { scopeBaselineChanged, startScopeMonitor } from './scope-monitor.js'

export async function startRun({ directory, root, task, agent, deferInspection, pullRequest = false, spaceChecked = false, ciReturn }) {
  // The queue checks before it reserves the run.
  if (!spaceChecked) requireFactorySpace(root)
  const store = runState(directory, task.id)
  return store.withOwner(async () => {
    if (store.read() || hasEvents(directory, task.id)) {
      throw new Error('El ID ya existe. Usá crew watch ' + task.id + ' o elegí otro ID.')
    }
    let workspace
    try {
      // Only crew request reads and checks a pull request, so a written contract cannot name one.
      if (task?.pullRequest !== undefined && !pullRequest) {
        throw new Error('Un PR existente solo se valida con crew request <política> <id> --pull-request <número>')
      }
      task = resolveTask(task)
      workspace = planWorkspace(root, task.id, task.pullRequest?.source.head)
    } catch (error) {
      openRun(directory, task.id)({ type: 'failed', message: error.message })
      return 1
    }
    const state = { task, workspace, phase: 'starting', attempt: 0, group: null, workspaceReady: false }
    // The architecture of a pull request comes from the base it branched from, not from its own changes.
    const architecture = pinnedArchitecture(root, task.pullRequest?.source.mergeBase ?? workspace.base)
    // Publishing without a person compares this state in memory with its saved copy, which drops undefined fields.
    if (architecture === undefined) delete state.task.architecture
    else state.task.architecture = architecture
    if (task.workflow?.flow) state.flow = initialFlowState(task.workflow.flow, ciReturn)
    store.save(state, { initial: true })
    const log = openRun(directory, task.id)
    logPlan(task, log)
    return executeAndPublish({ root, store, state, agent, log, deferInspection })
  }, { execution: true })
}

function knownState(store) {
  const state = store.read()
  if (!state) throw new Error('No hay estado de supervisión para esa ejecución')
  return state
}

function logOutcome(state, store, log, event) {
  const { stage, attempt, provider, model, stageId } = state.checkpoint ?? {}
  if (stage) event = { ...event, stage, attempt, provider, model, ...(stageId && { stageId }) }
  if (event.type === 'paused' && event.reason === 'scope' && state.checkpoint) {
    delete state.checkpoint.scopeBaseline
    delete state.checkpoint.scopeAncestors
  }
  state.phase = event.type
  state.outcome = event
  store.save(state)
  log(event)
}

function logWorkflowPlan(state, log) {
  log({ type: 'workflow-plan', message: state.plan })
}

function logWorkerPreparing({ stage, attempt, provider, model, stageId }, log) {
  log({ type: 'worker-preparing', stage, attempt, provider, model, ...(stageId && { stageId }), message: 'Preparando el worker' })
}

const MAX_ARCHITECTURE_BYTES = 16 * 1024

function pinnedArchitecture(root, base) {
  try {
    const content = execFileSync('git', ['show', base + ':ARCHITECTURE.md'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_ARCHITECTURE_BYTES + 1,
    })
    if (Buffer.byteLength(content, 'utf8') > MAX_ARCHITECTURE_BYTES) return undefined
    return content.trim() || undefined
  } catch {
    return undefined
  }
}

const unconfirmedWorker = 'El despacho del worker quedó sin confirmar. Revisá la ejecución antes de iniciar otra.'

function reconcileWorker(state, store, log, alreadyLogged = () => false) {
  const { stage, attempt, provider, model, reservation, stageId } = state.checkpoint ?? {}
  if (stage !== 'executing') return
  const dispatched = state.workerAttempts ?? 0
  if (reservation === undefined && attempt === dispatched) return // Older checkpoints charged upfront.
  if (!state.task.workflow || attempt !== dispatched + 1 || attempt > state.task.workflow.maxAttempts) {
    throw new Error('La reserva del worker no corresponde al intento registrado.')
  }
  const { status, steering } = store.workerStatus(attempt, state.attempt, reservation)
  const logged = alreadyLogged(attempt)
  if (status !== 'dispatched') {
    if (logged) throw new Error('La reserva del worker contradice el registro de intentos.')
    return status
  }
  // Append before clearing the reservation so recovery can repair either side
  // of an interrupted write without charging or logging the launch twice.
  if (!logged) {
    log({ type: 'attempt', stage, attempt, provider, model, ...(stageId && { stageId }), ...(steering !== undefined && { steering }) })
  }
  state.workerAttempts = attempt
  delete state.pendingCheckRepair
  delete state.checkpoint.reservation
  store.save(state)
}

export async function recover(directory, id, store, state, { passiveRecovery = false } = {}) {
  reconcileEventTail(directory, id)
  const log = continueRun(directory, id, { display: false })
  const active = state.phase === 'active' || state.phase === 'starting'
  let workerStatus
  if (active || ['paused', 'interrupted'].includes(state.phase)) {
    if (state.group) {
      await stopOrphan(state.group)
      state.group = null
      store.save(state)
    }
    workerStatus = reconcileWorker(state, store, log, attempt => events(directory, id).some(event =>
      event.type === 'attempt' && event.stage === 'executing' && event.attempt === attempt))
  }
  if (active) {
    if (!hasEvent(directory, id, 'plan')) {
      const starting = state.phase === 'starting' && state.attempt === 0
      const original = starting && store.readInitialPlan()
      if (original?.task && isDeepStrictEqual(original.task, state.task) &&
          isDeepStrictEqual(original.workspace, state.workspace)) {
        logPlan(original.task, log)
      } else {
        // The workspace marks a synthetic plan, which cannot authorize dispatch.
        const legacySupervised = starting && !original && !state.task.delivery &&
          state.task.workflow?.mode === 'supervised'
        const workflow = original?.task?.delivery || !state.task.delivery
          ? original?.task?.workflow ?? (legacySupervised ? state.task.workflow : undefined)
          : undefined
        const originalModeUnknown = !workflow && (!original?.task || !!original.task.workflow)
        logPlan({ ...state.task, workflow, delivery: undefined, pullRequest: undefined }, event => log({
          ...event,
          ...(originalModeUnknown && { originalModeUnknown }),
          workspace: state.workspace,
        }))
      }
    }
    const checkpoint = state.checkpoint
    if (checkpoint?.stage === 'executing' && checkpoint.reservation) {
      const lastStage = events(directory, id).findLast(event => event.stage)
      if (lastStage?.type !== 'worker-preparing' || lastStage.attempt !== checkpoint.attempt) {
        logWorkerPreparing(checkpoint, log)
      }
    }
    logOutcome(state, store, log, {
      type: 'interrupted',
      ...(passiveRecovery && { interruptionOrigin: 'passive-recovery' }),
      message: workerStatus === 'launching' ? unconfirmedWorker
        : 'Se interrumpió el proceso supervisor. Usá crew ' + (state.repair ? 'repair ' : 'resume ') + id,
    })
  } else if (state.outcome?.type === state.phase &&
      ['review', 'failed', 'paused', 'interrupted', 'awaiting-approval'].includes(state.phase) &&
      latestPhase(directory, id) !== state.phase) {
    const alreadyRecorded = ['review', 'failed'].includes(state.phase) &&
      !publicationStatus(state) && hasEvent(directory, id, state.phase)
    if (!alreadyRecorded) log(state.outcome)
  }
  await interruptPublication(state, store, log)
  return workerStatus
}

export async function recoverRuns(directory, id, { activeOnly = false } = {}) {
  for (const runId of id ? [id] : runIds(directory)) {
    const store = runState(directory, runId)
    const state = store.read()
    if (!state) continue
    if (!['active', 'starting'].includes(state.phase)) {
      if (activeOnly) continue
      const publication = publicationStatus(state)
      if (state.phase === latestPhase(directory, runId) &&
          !['queued', 'publishing'].includes(publication?.stage)) continue
    }
    try {
      const options = { wait: false, passiveRecovery: true }
      await store.withOwner(() => {
        const current = knownState(store)
        if (activeOnly && !['active', 'starting'].includes(current.phase)) return
        return recover(directory, runId, store, current, options)
      }, options)
    } catch (error) {
      if (!(error instanceof BusyError)) throw error
    }
  }
}

export async function publishRun({ directory, root, id }) {
  const store = runState(directory, id)
  knownState(store)
  return store.withOwner(async () => {
    const state = knownState(store)
    await recover(directory, id, store, state)
    return publishReviewed({ root, state, store, log: continueRun(directory, id) })
  })
}

// A closed PR can be reopened and the failed CI of a merged one rerun, but rarely.
const refreshInterval = ({ status, ci, reason } = {}) =>
  reason === closed || (status === 'merged' && ci === 'failed') ? 600_000 : 5_000

export async function refreshPublications({ directory, root, id, force = false, ids }) {
  const due = (state, runId) => !state?.repair && publicationStatus(state) &&
    (state.publication?.status !== 'merged' ||
      !(state.publication?.ci === 'passed' ||
        (state.publication?.ci === 'none' && !(state.task?.delivery?.requiredChecks ?? []).length))) &&
    (force || Date.now() - (state.publicationCheckedAt ?? 0) >= refreshInterval(state.publication)) &&
    (state.delivery?.pr || hasEvent(directory, runId, 'delivery-pr-verified'))
  for (const runId of ids ?? (id ? [id] : runIds(directory))) {
    const store = runState(directory, runId)
    if (!due(store.read(), runId)) continue
    try {
      await store.withOwner(async () => {
        const state = knownState(store)
        if (!due(state, runId)) return
        await recover(directory, runId, store, state)
        await refreshPublication({ root, state, store, log: continueRun(directory, runId, { display: false }) })
      }, { wait: false })
    } catch (error) {
      if (!(error instanceof BusyError)) throw error
    }
  }
}

export function matchesOriginalContract(root, id, store, state, history, allowLegacyPlanning) {
  const { cwd, branch, base } = state.workspace ?? {}
  if (typeof base !== 'string' || !base) return false
  const original = store.readInitialPlan()
  if (original) {
    return isDeepStrictEqual(original.task, state.task) && isDeepStrictEqual(original.workspace, state.workspace)
  }

  const plan = history.find(event => event.type === 'plan')
  if (!plan || plan.id !== id || state.task.id !== id) return false
  const { time, type, id: taskId, workspace: plannedWorkspace, ...fields } = plan
  const { architecture, ...task } = state.task
  if (!isDeepStrictEqual({ id: taskId, ...fields }, task)) return false

  if (architecture !== undefined && architecture !== pinnedArchitecture(root, base)) return false
  if (plannedWorkspace) {
    return allowLegacyPlanning && isDeepStrictEqual(plannedWorkspace, state.workspace)
  }
  const checkout = history.find(event => event.type === 'workspace')
  return checkout?.base === base && checkout.cwd === cwd && checkout.branch === branch
}

function requireOriginalContract({ root, id, store, state, history, log, allowLegacyPlanning = false }) {
  const plan = history.find(event => event.type === 'plan')
  const matches = matchesOriginalContract(root, id, store, state, history, allowLegacyPlanning)
  if (state.task.pullRequest && (!matches || !isDeepStrictEqual(plan?.pullRequest, state.task.pullRequest))) {
    throw new Error('El PR fijado no coincide con el contrato original de la ejecución')
  }
  if (state.task.delivery && (!matches || !isDeepStrictEqual(plan?.delivery, state.task.delivery))) {
    logOutcome(state, store, log, {
      type: 'failed', message: 'Delivery requires the original task delivery authorization',
    })
    return false
  }
  if (!matches) throw new Error('El contrato original o el worktree no coincide con el estado registrado')
  return true
}

// The environment blocked the checks of this candidate, so they can run again without a worker.
export function pendingRecheck({ environmentCheck, workspace }) {
  return Boolean(environmentCheck) && captureCandidate(workspace).candidate.digest === environmentCheck.digest
}

export async function resumeRun({ directory, root, id, agent }) {
  const store = runState(directory, id)
  const requested = await store.readForResume()
  if (!requested) throw new Error('No hay estado de supervisión para esa ejecución')
  requireFactorySpace(root)
  return store.withOwner(async () => {
    const state = knownState(store)
    // Status can record a crash without advancing the supervisor attempt.
    const recoveredPassively = ['active', 'starting'].includes(requested.phase) &&
      state.phase === 'interrupted' && state.outcome?.type === 'interrupted' &&
      state.outcome.interruptionOrigin === 'passive-recovery'
    if (state.attempt !== requested.attempt || (!recoveredPassively && !isDeepStrictEqual(state, requested))) {
      throw new Error('La ejecución cambió mientras esperabas. Usá crew watch ' + id + ' para ver el estado.')
    }
    if (state.repair) throw new Error('La reparación requiere crew repair ' + id)
    const workerStatus = await recover(directory, id, store, state)
    if (workerStatus === 'launching') {
      throw new Error(unconfirmedWorker)
    }
    if (state.phase === 'awaiting-approval') throw new Error('Usá crew approve ' + id + ' para aprobar el plan')
    if (!['paused', 'interrupted'].includes(state.phase)) {
      throw new Error('Solo se puede retomar una ejecución pausada o interrumpida')
    }
    const history = events(directory, id)
    const mode = requireOriginalMode(state.task, history)
    const log = continueRun(directory, id)
    const recordedPlan = history.find(event => event.type === 'workflow-plan')?.message
    const allowLegacyPlanning = mode === 'supervised' && recordedPlan === undefined &&
      !state.workerAttempts && (!state.checkpoint || state.checkpoint.stage === 'planning')
    if (!requireOriginalContract({ root, id, store, state, history, log, allowLegacyPlanning })) return 1
    const flow = state.task.workflow?.flow
    // After a rejection, or a pause without launches left, only a different
    // candidate can go on, through the checks and with no worker.
    const stopped = flow && (state.flow.rejected ?? state.flow.exhausted)
    // Refused before the worktree is read, so the reason and the action of the run stay as they are.
    if (stopped && state.task.pullRequest && !state.workerAttempts) {
      throw new Error('Sin un worker solo se valida el PR tal cual, así que no hay nada para retomar. Con el PR corregido, iniciá otra validación.')
    }
    let stage = flow && flowStage(flow, state.flow)
    const unrecordedLegacyPlan = mode && recordedPlan === undefined &&
      state.checkpoint?.stage === 'planning' && !state.workerAttempts
    if (unrecordedLegacyPlan) {
      delete state.plan
      delete state.planApproved
    } else if (state.plan !== undefined && state.plan !== recordedPlan) {
      throw new Error('El plan registrado no coincide con el estado de la ejecución')
    }
    if (mode && recordedPlan) state.plan = recordedPlan
    const operatorApproved = hasOperatorApproval(history, state.plan)
    if (mode === 'supervised' && !operatorApproved && state.workerAttempts) {
      throw new Error('Falta la aprobación del operador para el plan registrado')
    }
    // A flow keeps its checked candidate itself: only a review stage repeats on it.
    let evidence = flow ? (stage.type === 'review' && !state.flow.rejected ? state.flow.checked : undefined)
      : mode && state.checkpoint?.stage === 'reviewing' ? state.checkpoint.evidence : undefined
    if (evidence || state.workspaceReady || existsSync(state.workspace.cwd)) {
      verifyWorkspace(root, state.workspace)
      if (state.workspaceReady && flow && pauseIfTouched({ state, store, log, logOutcome })) return 1
      const allowed = new Set(state.task.files)
      const checkpoint = state.checkpoint
      const stoppedMidAttempt = state.phase === 'interrupted' || state.outcome?.reason === 'operator'
      // A flow can hold a checked candidate before the review checkpoint exists.
      const reviewing = evidence && checkpoint?.stage === 'reviewing'
      if (!reviewing && stoppedMidAttempt && checkpoint?.scopeBaseline &&
          scopeBaselineChanged(state.workspace, allowed, checkpoint)) {
        if (checkpoint.stage !== 'executing' && !state.pendingCheckRepair?.repeated) delete state.pendingCheckRepair
        logOutcome(state, store, log, {
          type: 'paused', reason: 'scope',
          message: 'Cambiaron los metadatos de archivos versionados fuera del alcance desde la captura del intento. Revisá el worktree antes de retomar.',
        })
        return 1
      }
      const outside = changedFiles(state.workspace).filter(file => !allowed.has(file))
      if (outside.length) throw new ScopeError(outside)
      // What a failed setup left behind must not become part of the candidate.
      if (state.outcome?.reason === 'setup-failed' && !state.workerAttempts && !state.task.pullRequest &&
          changedFiles(state.workspace).length) {
        throw new Error('El worktree tiene cambios que dejó el setup. Restáuralos antes de retomar.')
      }
    }
    // A review only judges what passed the checks. Any other content in scope goes
    // back to them, with no worker.
    if (flow && evidence && !sameCandidate(evidence, state.workspace)) {
      evidence = undefined
      stage = checksBefore(flow, stage.id)
      enterStage(state.flow, stage.id)
      delete state.flow.checked
    }
    // The same holds without a flow for a review that the provider left without a verdict.
    if (!flow && evidence && state.outcome?.reason === 'provider-error' && !sameCandidate(evidence, state.workspace)) {
      evidence = undefined
      state.environmentCheck = captureCandidate(state.workspace).candidate
    }
    if (evidence) {
      const { workspace, workerAttempts, checkpoint } = state
      const planMissing = !state.plan && (!flow || flow.stages[0].type === 'plan')
      // A pull request can be checked and reviewed before its first worker.
      const launches = state.task.pullRequest ? workerAttempts ?? 0 : workerAttempts
      if (!state.workspaceReady || planMissing ||
          !Number.isInteger(launches) || launches < (state.task.pullRequest ? 0 : 1) ||
          launches !== checkpoint.attempt ||
          evidence.cwd !== workspace.cwd || evidence.branch !== workspace.branch ||
          evidence.candidate.base !== workspace.base) {
        throw new Error('El checkpoint de revisión no corresponde al worktree o intento registrado')
      }
      const dispatch = history.findLastIndex(event => event.type === 'attempt' && event.stage === 'executing')
      // Checks can repeat without a new launch, so only their last round counts.
      const round = Math.max(dispatch, history.findLastIndex(event => event.type === 'verifying'))
      const launch = history[dispatch]
      const actual = captureCandidate(workspace)
      requireSameCandidate(evidence, actual)
      const outside = actual.files.filter(file => !state.task.files.includes(file))
      if (outside.length) throw new ScopeError(outside)
      if (launches ? launch?.attempt !== launches : launch) {
        throw new Error('El checkpoint de revisión no corresponde al despacho del worker.')
      }
      if (!launches) {
        if (checkpoint.steeringHashes?.length || checkpoint.steeringNames?.length) {
          throw new Error('Las indicaciones del operador no coinciden con el despacho del worker.')
        }
      } else if (!Object.hasOwn(launch, 'steering')) {
        if (workerAttempts >= state.task.workflow.maxAttempts) {
          throw new Error('Falta el registro de las indicaciones del operador y se alcanzó workflow.maxAttempts. Revisá el worktree.')
        }
        evidence = undefined
      } else if (!launch.steering ||
          !isDeepStrictEqual(launch.steering.steeringHashes, checkpoint.steeringHashes) ||
          !isDeepStrictEqual(launch.steering.steeringNames, checkpoint.steeringNames)) {
        throw new Error('Las indicaciones del operador no coinciden con el despacho del worker.')
      }
      if (evidence) {
        const checked = history.slice(round + 1).filter(event => event.type === 'checked')
        if (!isDeepStrictEqual(evidence.candidate, actual.candidate) ||
            !isDeepStrictEqual(checked.map(event => event.command), state.task.checks) ||
            checked.some(event => !isDeepStrictEqual(event.candidate, actual.candidate))) {
          throw new Error('El candidato de revisión no coincide con los controles registrados para el intento.')
        }
        evidence = { ...evidence, files: actual.files }
      }
    }
    if (stopped) {
      verifyWorkspace(root, state.workspace)
      const { digest, tree } = captureCandidate(state.workspace).candidate
      const { rejected } = state.flow
      if (digest === stopped.candidate.digest || (tree && tree === stopped.candidate.tree)) {
        throw new Error('El candidato no cambió desde ' + (rejected ? 'el rechazo.' : 'la pausa. ' +
          launchShortage(flow, stopped.stage, state.task.workflow.maxAttempts, state.workerAttempts ?? 0)) +
          ' Corregí el worktree antes de reanudar.')
      }
      stage = rejected ? checksBefore(flow, stopped.stage) : checksAfter(flow, stopped.stage)
      enterStage(state.flow, stage.id)
      for (const field of ['rejected', 'exhausted', 'feedback', 'failedCheck', 'candidate', 'checked']) delete state.flow[field]
    }
    if (!flow && !evidence && !pendingRecheck(state) && state.task.workflow &&
        state.workerAttempts >= state.task.workflow.maxAttempts) {
      throw new Error('Se alcanzó workflow.maxAttempts. El worktree sigue disponible para inspección.')
    }
    if (state.pendingCheckRepair?.repeated) {
      const actual = captureCandidate(state.workspace)
      if (actual.candidate.digest === state.pendingCheckRepair.expected.candidate.digest) {
        throw new Error('El mismo candidato volvió a fallar. Corregí el worktree antes de reanudar.')
      }
      delete state.pendingCheckRepair
    }
    return executeAndPublish({ root, store, state, agent, log, checked: evidence, operatorApproved })
  }, { execution: true }).catch(error => {
    if (error instanceof BusyError) throw new BusyError(id)
    throw error
  })
}

function requireCleanWorkspace(workspace) {
  const files = changedFiles(workspace)
  if (files.length) throw new Error('El worktree tiene cambios previos a la implementación: ' + files.join(', '))
}

export async function approveRun({ directory, root, id, agent }) {
  const store = runState(directory, id)
  knownState(store)
  requireFactorySpace(root)
  return store.withOwner(async () => {
    const state = knownState(store)
    if (state.phase !== 'awaiting-approval' || !state.plan) {
      throw new Error('La ejecución no tiene un plan pendiente de aprobación')
    }
    reconcileEventTail(directory, id)
    const history = events(directory, id)
    const mode = requireOriginalMode(state.task, history)
    if (mode !== 'supervised') throw new Error('La ejecución no tiene un plan pendiente de aprobación')
    const log = continueRun(directory, id)
    if (!requireOriginalContract({ root, id, store, state, history, log })) return 1
    if (history.find(event => event.type === 'workflow-plan')?.message !== state.plan) {
      throw new Error('El plan registrado no coincide con el estado de la ejecución')
    }
    verifyWorkspace(root, state.workspace)
    requireCleanWorkspace(state.workspace)
    await recover(directory, id, store, state)
    if (!hasOperatorApproval(history, state.plan)) log({ type: 'plan-approved', plan: state.plan })
    state.planApproved = true
    logOutcome(state, store, log, { type: 'starting', message: 'Plan aprobado por el operador' })
    return executeAndPublish({ root, store, state, agent, log, operatorApproved: true })
  }, { execution: true })
}

const awaitsNoChange = state => state.phase === 'paused' && state.outcome?.reason === 'no-change-needed'

export async function rejectRun(directory, id) {
  const store = runState(directory, id)
  knownState(store)
  return store.withOwner(async () => {
    const state = knownState(store)
    const noChange = awaitsNoChange(state)
    if (state.phase !== 'awaiting-approval' && !noChange) {
      throw new Error('La ejecución no tiene un plan pendiente de aprobación')
    }
    reconcileEventTail(directory, id)
    logOutcome(state, store, continueRun(directory, id), {
      type: 'failed', message: noChange ? 'El operador no aceptó terminar sin cambios' : 'Plan rechazado por el operador',
    })
  }, { execution: true })
}

// A person accepts that the requirement needs no change. Nothing is recorded as checked or reviewed, and nothing is published.
export async function acceptRun(directory, root, id) {
  const store = runState(directory, id)
  knownState(store)
  return store.withOwner(async () => {
    const state = knownState(store)
    if (!awaitsNoChange(state)) throw new Error('La ejecución no espera que se acepte un resultado sin cambios')
    reconcileEventTail(directory, id)
    verifyWorkspace(root, state.workspace)
    const { candidate, files } = captureCandidate(state.workspace)
    if (files.length) throw new Error('El worktree ya tiene cambios, así que no se puede aceptar: ' + files.join(', '))
    const { evidence } = state.outcome
    const { cwd, branch } = state.workspace
    const log = continueRun(directory, id)
    log({ type: 'no-change-accepted', evidence })
    logOutcome(state, store, log, { type: 'review', cwd, branch, files, candidate, noChange: true, evidence })
  }, { execution: true })
}

export function pauseRun(directory, id) {
  const store = runState(directory, id)
  const state = knownState(store)
  if (!['active', 'starting'].includes(state.phase)) throw new Error('La ejecución no está activa')
  const attempt = state.phase === 'starting' ? state.attempt + 1 : state.attempt
  store.requestPause(attempt)
  const current = knownState(store)
  if (current.attempt > attempt || ['awaiting-approval', 'failed', 'review', 'interrupted'].includes(current.phase)) {
    throw new Error('La ejecución terminó antes de aplicar la pausa')
  }
  console.log('Pausa solicitada para ' + id)
}

export function steerRun(directory, id, text) {
  const store = runState(directory, id)
  const state = knownState(store)
  const instruction = text.trim()
  if (!instruction || instruction.length > 8192) throw new Error('Ingresá una instrucción de hasta 8192 caracteres')
  if (['review', 'failed'].includes(state.phase)) throw new Error('La ejecución ya terminó')
  store.steer(instruction)
  continueRun(directory, id)({ type: 'steered', instruction })
}

export function diffRun(directory, root, id) {
  const { workspace } = knownState(runState(directory, id))
  verifyWorkspace(root, workspace)
  showDiff(workspace)
}

async function executeAndPublish(options) {
  const result = await executeAttempt(options)
  if (result === 0 && publicationStatus(options.state)) return publishReviewed(options)
  return result
}

function steeringHash({ name, instruction }) {
  return createHash('sha256').update(JSON.stringify([name, instruction])).digest('hex')
}

function resolveSteering(store, hashes, names) {
  if (Array.isArray(hashes) && Array.isArray(names) && names.length === hashes.length) {
    try {
      const entries = store.steeringEntries(names)
      if (entries.every((entry, index) => typeof entry.instruction === 'string' && steeringHash(entry) === hashes[index])) {
        return entries.map(entry => entry.instruction)
      }
    } catch (error) {
      throw new Error('No se pudieron leer las indicaciones del operador registradas para este intento.', { cause: error })
    }
  }
  throw new Error('Faltan o cambiaron las indicaciones del operador registradas para este intento.')
}

function worktreeIdentity(cwd) {
  const { dev, ino } = statSync(cwd, { bigint: true })
  return dev + ':' + ino
}

function reusableWorkerSession(state, worker, workspaceIdentity, candidate) {
  const session = state.workerSession
  if (candidate && validSessionId(session?.id) &&
      session.attempt === state.workerAttempts &&
      session.provider === worker.provider && session.model === worker.model &&
      session.workspaceIdentity === workspaceIdentity &&
      isDeepStrictEqual(session.workspace, state.workspace) &&
      isDeepStrictEqual(session.candidate, candidate)) return session.id
}

export async function executeAttempt({ root, store, state, agent, log, checked, remoteRepair, operatorApproved = false, block }) {
  const { workspace, task } = state
  const { workflow } = task
  const recovering = state.phase === 'interrupted' || state.attempt > 0
  const abort = new AbortController()
  const control = {
    signal: abort.signal,
    setGroup(group) {
      state.group = group
      store.save(state)
    },
  }
  function requestStop(reason, message, files, check) {
    if (abort.signal.aborted) return
    if (files) log({ type: 'out-of-scope', files })
    log({ type: 'pause-requested', reason, message })
    abort.abort({ reason, message, check })
  }
  const stopBlock = () => requestStop(block.signal.reason.reason, block.signal.reason.message)
  function checkInterruption() {
    if (block?.signal.aborted) stopBlock()
    if (store.isPauseRequested(state.attempt)) requestStop('operator', 'Pausa solicitada por el operador')
    abort.signal.throwIfAborted()
  }
  function pauseForScope(files) {
    requestStop('scope', new ScopeError(files).message, files)
  }
  function checkpoint(stage, attempt, { provider, model }, context = {}) {
    state.checkpoint = { stage, attempt, provider, model, ...context }
    const { evidence, stageId } = context
    store.save(state)
    if (stage === 'executing') {
      logWorkerPreparing(state.checkpoint, log)
    } else {
      log({ type: stage, stage, attempt, provider, model, ...(stageId && { stageId }), ...(evidence && { candidate: evidence.candidate }) })
    }
  }
  // Reserves the next worker launch and records it before the dispatch.
  function reserveLaunch(worker, steeringEntries, context) {
    const attempt = (state.workerAttempts ?? 0) + 1
    const steering = {
      steeringHashes: steeringEntries.map(steeringHash),
      steeringNames: steeringEntries.map(entry => entry.name),
    }
    const receipt = store.reserveWorker(attempt, state.attempt, steering)
    // A flow keeps the launch guidance for checks that repeat without a worker.
    if (state.flow) state.flow.steering = steering
    // Persist the checkpoint and retire the pre-dispatch proof together.
    if (remoteRepair) delete state.repair.preDispatch
    checkpoint('executing', attempt, worker, { reservation: receipt.record.token, ...context, ...steering })
    let logged = false
    const reconcile = () => {
      workerStatus = undefined
      workerStatus = reconcileWorker(state, store, event => {
        log(event)
        logged = true
      }, () => logged)
    }
    return {
      receipt,
      reconcile,
      onDispatch() {
        reconcile()
        if (state.checkpoint.reservation) throw new Error('Falta confirmar el despacho del worker.')
      },
    }
  }
  const awaitApproval = () => {
    const flow = workflow.flow && describeFlow(workflow.flow, workflow.maxAttempts)
    logOutcome(state, store, log, {
      type: 'awaiting-approval', message: 'Usá crew approve ' + task.id + ' para iniciar la implementación',
      ...(flow && { flow }),
    })
    return 0
  }
  function watchScope() {
    stopMonitor ??= startScopeMonitor(workspace, allowed, {
      onChange: files => log({ type: 'scope', files }),
      onViolation: pauseForScope,
      onError: error => requestStop('workspace', error.message),
    })
  }
  const allowed = new Set(task.files)
  let pollPause
  let stopMonitor
  let workerStatus
  block?.signal.addEventListener('abort', stopBlock, { once: true })
  try {
    const repair = state.pendingCheckRepair
    const interruptedCheck = state.phase === 'interrupted' && state.checkpoint?.stage === 'verifying'
    const preparingRetry = ['paused', 'interrupted'].includes(state.phase) && state.checkpoint?.stage === 'executing'
    if (state.workspaceReady && (interruptedCheck || preparingRetry) && repair && !repair.repeated &&
        repair.expected.candidate.base === workspace.base) {
      const actual = snapshot(workspace, allowed, log)
      try {
        requireSameCandidate(repair.expected, actual)
      } catch (error) {
        // A new candidate needs a fresh worker launch and verification on the next resume.
        delete state.pendingCheckRepair
        delete state.lastReview
        logOutcome(state, store, log, {
          type: 'paused', reason: 'candidate-changed',
          message: error.message + '. Usá crew resume ' + task.id + ' para retomar.',
        })
        return 1
      }
    }
    // Recovery validated any old reservation. Retire it in the same state
    // write that advances the supervisor launch, keeping the scope baseline.
    if (state.checkpoint?.reservation) {
      delete state.checkpoint.reservation
      state.checkpoint.attempt = state.workerAttempts ?? 0
    }
    let recheck = !checked && pendingRecheck(state)
    if (!recheck) delete state.environmentCheck
    state.attempt++
    state.phase = 'active'
    state.outcome = null
    store.save(state)
    if (!workflow) log({ type: 'attempt', attempt: state.attempt, provider: task.provider, model: task.model })
    if (workflow && !state.plan && !workflow.flow) {
      checkpoint('planning', state.attempt, workflow.planner)
    }
    pollPause = setInterval(() => {
      if (store.isPauseRequested(state.attempt)) requestStop('operator', 'Pausa solicitada por el operador')
    }, 100)
    if (!state.workspaceReady) {
      if (!existsSync(workspace.cwd)) await prepareWorkspace(root, workspace, control, { recovering })
      verifyWorkspace(root, workspace)
      if (changedFiles(workspace).length) throw new Error('El checkout inicial está incompleto o tiene cambios')
      state.workspaceReady = true
      store.save(state)
      log({ type: 'workspace', ...workspace })
    }
    if (block) {
      if (!state.workerAttempts) block.prepare()
    } else if (workflow && !state.workerAttempts && !state.integrating && !task.pullRequest) {
      // A pull request can be fixed by hand before any worker: the checks and the review judge it.
      requireCleanWorkspace(workspace)
    }
    let roleTask = task
    const inputBytes = task.context ? Buffer.byteLength(task.context, 'utf8') : 0
    if (workflow && task.compressContext && inputBytes > contextCompressionThreshold) {
      if (state.contextSummary === undefined) {
        checkInterruption()
        const summary = await summarizeContext(task.context, control)
        checkInterruption()
        state.contextSummary = summary
        store.save(state)
        log({
          type: 'context-compression', status: summary ? 'compressed' : 'fallback',
          inputBytes,
          ...(summary && { outputBytes: Buffer.byteLength(summary, 'utf8') }),
        })
      }
      if (state.contextSummary) roleTask = { ...task, context: state.contextSummary }
    }
    if (workflow?.flow) {
      if (remoteRepair || block) throw new Error('Las ejecuciones con workflow.flow no admiten reparación ni bloques')
      return await runFlow({
        root, store, state, agent, log, control, roleTask, operatorApproved, checkInterruption, checkpoint,
        reserveLaunch, logOutcome, awaitApproval, watchScope, requireCleanWorkspace, resolveSteering,
        reusableWorkerSession, worktreeIdentity, checked,
      })
    }
    if (workflow && !state.plan) {
      checkInterruption()
      const steering = store.steeringEntries().map(entry => entry.instruction)
      const plan = await planReadOnly({ log, cwd: workspace.cwd, task: { ...roleTask, steering }, control })
      checkInterruption()
      requireCleanWorkspace(workspace)
      const proposed = blockLayout(task, plan)
      state.plan = plan
      logWorkflowPlan(state, log)
      if (proposed) {
        log({ type: 'blocks', mode: proposed.mode, ...(proposed.reason ? { reason: proposed.reason } : { count: proposed.blocks.length }) })
      }
      store.save(state)
    }
    checkInterruption()
    if (workflow?.mode === 'supervised' && !operatorApproved) return awaitApproval()
    const layout = remoteRepair ? undefined : blockLayout(task, state.plan)
    const parallel = layout?.mode === 'parallel'
    // Before the monitor: a setup that writes is reported as such, not as a scope violation.
    const failure = await ensureSetup({ state, store, log, control, checkInterruption, runCheck: block?.runCheck })
    if (failure) {
      logOutcome(state, store, log, {
        type: 'paused', reason: 'setup-failed', ...failure, cwd: workspace.cwd,
        message: failure.message + (block ? ' Retoma la ejecución para repetirlo.'
          : ' Usa crew ' + (remoteRepair ? 'repair ' : 'resume ') + task.id + ' para repetirlo.'),
      })
      return 1
    }
    watchScope()
    while (true) {
      checkInterruption()
      if (!checked) {
        // A failed common check has no single owner. One worker repairs the integrated worktree.
        if (parallel && state.pendingCheckRepair) state.coordinated = true
        const inBlocks = parallel && !state.coordinated
        const worker = inBlocks ? integrator : workflow?.worker
        const attemptTask = { ...roleTask, ...(remoteRepair && { ciFeedback: remoteRepair.facts, ciAdvisories: remoteRepair.advisories }) }
        const persistentWorker = workflow && !remoteRepair && !inBlocks &&
          worker.provider === 'codex' && task.persistCodexSessions
        let workspaceIdentity
        let workerSessionId
        let retryCandidate
        if (workflow) {
          attemptTask.plan = state.plan
          const repair = state.pendingCheckRepair
          if (repair) {
            verifyWorkspace(root, workspace)
            requireSameCandidate(repair.expected, snapshot(workspace, allowed, log))
            checkInterruption()
            attemptTask.checkFeedback = repair.feedback
            if (persistentWorker) retryCandidate = repair.expected.candidate
          } else if (state.lastReview?.verdict === 'changes-requested' &&
              state.lastReview.attempt === state.workerAttempts &&
              ['reviewing', 'executing'].includes(state.checkpoint?.stage)) {
            attemptTask.reviewFeedback = state.lastReview.findings
            if (persistentWorker && state.workerSession) {
              const current = captureCandidate(workspace).candidate
              if (isDeepStrictEqual(current, state.lastReview.candidate)) retryCandidate = current
            }
          } else if (block?.feedback) attemptTask.reviewFeedback = block.feedback
        }
        if (persistentWorker) {
          verifyWorkspace(root, workspace)
          workspaceIdentity = worktreeIdentity(workspace.cwd)
          const resume = reusableWorkerSession(state, worker, workspaceIdentity, retryCandidate)
          if (resume) attemptTask.resumeWorkerSession = resume
        }
        const workerLog = event => {
          if (event.type === 'agent-session' && event.role === 'worker' && event.cwd === workspace.cwd &&
              validSessionId(event.sessionId)) workerSessionId = event.sessionId
          log(event)
        }
        // Only a first pass over the requirement may end with nothing to change.
        if (workflow && !block && !remoteRepair && !inBlocks && !task.pullRequest &&
            !attemptTask.checkFeedback && !attemptTask.reviewFeedback) attemptTask.allowNoChange = true
        // Confirming the launch drops the pending repair, so it is kept for the comparison.
        const repairing = state.pendingCheckRepair
        checked = await runAttempt({
          task: attemptTask, workspace, log, control, checkInterruption,
          // Only a worker that really runs to fix a check can leave the candidate idle.
          failedCandidate: recheck ? undefined : repairing?.expected.candidate,
          agent: recheck ? async () => {} : inBlocks ? ({ reservation }) => runBlocks({
            root, store, state, layout, agent, log, control, reservation, context: roleTask.context,
          }) : persistentWorker ? input => agent({ ...input, log: workerLog }) : agent,
          runCheck: block?.runCheck,
          repairChecks: Boolean(workflow),
          // A block keeps the plain message.
          explainEmpty: !block && !inBlocks,
          onExecuting(scopeBaseline, scopeAncestors) {
            // No worker is launched, so there is nothing to reserve.
            if (recheck) {
              Object.assign(state.checkpoint, { scopeBaseline, scopeAncestors })
              store.save(state)
              return
            }
            if (remoteRepair) {
              remoteRepair.verify()
              checkInterruption()
            }
            const steeringEntries = (block?.steering ?? store).steeringEntries()
            attemptTask.steering = steeringEntries.map(entry => entry.instruction)
            if (workflow) {
              if (workflow.blocks && !inBlocks) requireLaunchBudget(store.blocksDirectory, state)
              block?.beforeLaunch((state.workerAttempts ?? 0) + 1)
              return reserveLaunch(worker, steeringEntries, { scopeBaseline, scopeAncestors })
            }
            state.checkpoint = { scopeBaseline, scopeAncestors }
            store.save(state)
          },
          onVerifying(scopeAncestors) {
            if (!workflow) {
              state.checkpoint.scopeAncestors = scopeAncestors
              store.save(state)
              return
            }
            if (state.checkpoint.reservation) throw new Error('Falta confirmar el despacho del worker.')
            const { scopeBaseline, steeringHashes, steeringNames } = state.checkpoint
            block?.onVerifying()
            checkpoint('verifying', state.workerAttempts, worker, {
              scopeBaseline, scopeAncestors, steeringHashes, steeringNames,
            })
          },
          onCheckBoundary(scopeAncestors) {
            state.checkpoint.scopeAncestors = scopeAncestors
            store.save(state)
          },
        })
        checkInterruption()
        recheck = false
        delete state.environmentCheck
        if (persistentWorker && workerSessionId) {
          state.workerSession = {
            id: workerSessionId, attempt: state.workerAttempts, provider: worker.provider, model: worker.model,
            workspace, workspaceIdentity, candidate: checked.expected?.candidate ?? checked.candidate,
          }
          store.save(state)
        }
        if (checked.noChange) {
          const { expected: { candidate }, evidence } = checked
          logOutcome(state, store, log, {
            type: 'paused', reason: 'no-change-needed', attempt: state.workerAttempts, candidate, evidence,
            cwd: workspace.cwd, message: noChangeMessage(evidence),
          })
          return 1
        }
        if (checked.unchanged) {
          const { expected: { candidate }, explanation } = checked
          const { feedback } = repairing
          const { checkNumber, exitCode } = feedback
          delete state.pendingCheckRepair
          // A resume repeats the checks of this candidate without a worker.
          state.environmentCheck = candidate
          store.save(state)
          logOutcome(state, store, log, {
            type: 'paused', reason: 'worker-no-changes', attempt: state.workerAttempts, checkNumber, exitCode,
            candidate, ...checkOutput(feedback), cwd: workspace.cwd, message: idleWorkerMessage(explanation),
          })
          return 1
        }
        if (checked.checkFailure) {
          const { checkFailure: feedback, expected } = checked
          checked = undefined
          const { checkNumber, exitCode, environment } = feedback
          const { candidate } = expected
          const message = 'Check ' + checkNumber + ' failed with exit code ' + exitCode
          if (environment) {
            // No worker edit can fix it: the attempt is neither repaired nor compared with later failures.
            const failure = { attempt: state.workerAttempts, checkNumber, exitCode, candidate, environment }
            state.environmentCheck = candidate
            store.save(state)
            log({ type: 'check-failed', ...failure, message })
            const next = remoteRepair ? ' y usá crew repair ' + task.id
              : block ? ' y retomá la ejecución' : ' y usá crew resume ' + task.id
            logOutcome(state, store, log, {
              type: 'paused', reason: 'check-environment', ...failure, cwd: workspace.cwd,
              message: environmentMessage(feedback) + next + ' para repetir los controles sin lanzar otro worker.',
            })
            return 1
          }
          const failures = state.checkFailures ??= []
          const repeated = failures.some(failure => failure.candidate.digest === candidate.digest &&
            failure.checkNumber === checkNumber && failure.exitCode === exitCode)
          const failure = { attempt: state.workerAttempts, checkNumber, exitCode, candidate }
          failures.push(failure)
          state.pendingCheckRepair = { feedback, expected, repeated }
          store.save(state)
          log({ type: 'check-failed', ...failure, ...checkOutput(feedback), message })
          if (remoteRepair || repeated || state.workerAttempts >= workflow.maxAttempts) {
            const reason = remoteRepair ? 'repair-check-failed' : repeated ? 'check-repeated' : 'check-exhausted'
            logOutcome(state, store, log, {
              type: 'paused', reason, ...failure, ...checkOutput(feedback), cwd: workspace.cwd,
              message: message + (remoteRepair ? '. La reparación requiere intervención.' : repeated ? '. El mismo candidato volvió a fallar.' :
                '. Se alcanzó el límite de intentos del worker.'),
            })
            return 1
          }
          continue
        }
      }
      checkInterruption()
      const { cwd, branch, files, candidate } = checked
      if (block) {
        requireSameCandidate(checked, captureCandidate(workspace))
        logOutcome(state, store, log, { type: 'completed', cwd, branch, files, candidate })
        return 0
      }
      if (workflow) {
        const { provider, model } = workflow.reviewer
        const metadata = { attempt: state.workerAttempts, provider, model, candidate }
        requireSameCandidate(checked, captureCandidate(workspace))
        const { steeringHashes, steeringNames } = state.checkpoint
        checkpoint('reviewing', state.workerAttempts, workflow.reviewer, { evidence: checked, steeringHashes, steeringNames })
        const steering = resolveSteering(store, steeringHashes, steeringNames)
        let review
        let unanswered
        try {
          review = await reviewReadOnly({
            workspace, task: { ...roleTask, steering, ...(parallel && { blocks: layout.blocks }) }, checked, control, log,
            unchanged: () => sameCandidate(checked, workspace),
          })
        } catch (error) {
          unanswered = error instanceof ProviderError
          throw error
        } finally {
          checkInterruption()
          // Without a verdict there is nothing to bind to the candidate: a resume compares it again.
          if (!unanswered) requireSameCandidate(checked, captureCandidate(workspace))
        }
        state.lastReview = { ...metadata, ...review }
        if (review.verdict === 'changes-requested') {
          delete state.checkpoint.evidence
          if (parallel && !state.coordinated) assignFindings(state, layout, review.findings)
        }
        store.save(state)
        log({ type: 'review-verdict', ...state.lastReview })
        if (review.verdict === 'changes-requested') {
          checked = undefined
          if (!remoteRepair && state.workerAttempts < workflow.maxAttempts) continue
          logOutcome(state, store, log, {
            type: 'paused', reason: remoteRepair ? 'repair-review-rejected' : 'review-exhausted', ...metadata, cwd,
            message: (remoteRepair ? 'La revisión de la reparación solicitó cambios.' :
              'Se alcanzó workflow.maxAttempts.') + ' Se requiere intervención. Worktree: ' + cwd,
          })
          return 1
        }
      }
      checkInterruption()
      requireSameCandidate(checked, captureCandidate(workspace))
      if (workflow) {
        delete state.checkpoint.steeringHashes
        delete state.checkpoint.steeringNames
      } else {
        delete state.checkpoint
      }
      if (task.delivery && !remoteRepair) state.publication = { ...initialPublication }
      if (parallel) releaseOutputs(root, task.id + '/')
      logOutcome(state, store, log, { type: 'review', cwd, branch, files, candidate })
      return 0
    }
  } catch (error) {
    if (error instanceof ScopeError) pauseForScope(error.files)
    else if (error instanceof BlockStop) requestStop(error.reason, error.message, undefined, error.check)
    else if (!abort.signal.aborted && state.workspaceReady) {
      try {
        const outside = changedFiles(workspace).filter(file => !allowed.has(file))
        if (outside.length) pauseForScope(outside)
      } catch (workspaceError) {
        requestStop('workspace', workspaceError.message)
      }
    }
    if (abort.signal.aborted) {
      const { reason, message, check } = abort.signal.reason
      logOutcome(state, store, log, { type: 'paused', reason, ...check, message })
      return reason === 'operator' ? 0 : 1
    }
    if (workerStatus === 'launching') {
      logOutcome(state, store, log, { type: 'paused', reason: 'worker-launch-unconfirmed', message: unconfirmedWorker })
      return 1
    }
    if (workerStatus === 'prepared' || workerStatus === 'spawn-failed') {
      logOutcome(state, store, log, {
        type: 'paused',
        reason: workerStatus === 'prepared' ? 'worker-launch-interrupted' : 'worker-spawn-failed',
        message: error.message + (remoteRepair ? '. La reparación requiere intervención.' :
          '. Usá crew resume ' + task.id + ' para retomar.'),
      })
      return 1
    }
    if (state.group || error instanceof ProcessGroupInterrupted) {
      logOutcome(state, store, log, { type: 'interrupted', message: error.message })
      return 1
    }
    if (error instanceof ProviderError) {
      logOutcome(state, store, log, {
        type: 'paused', reason: 'provider-error',
        // The page shows this message as it is, so it uses neutral Spanish.
        message: error.message + (error.attempts > 1 ? ' (' + error.attempts + ' intentos)' : '') +
          '. Usa crew ' + (remoteRepair ? 'repair ' : 'resume ') + task.id + (state.checkpoint?.stage === 'reviewing'
            ? ' para repetir la revisión, sin repetir los controles ni lanzar otro worker.'
            : ' para repetir esta etapa.'),
      })
      return 1
    }
    logOutcome(state, store, log, { type: 'failed', message: error.message })
    return 1
  } finally {
    block?.signal.removeEventListener('abort', stopBlock)
    clearInterval(pollPause)
    stopMonitor?.()
  }
}
