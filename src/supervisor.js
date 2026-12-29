import { existsSync } from 'node:fs'
import { captureCandidate, requireSameCandidate } from './candidate.js'
import { planWithCodex, reviewWithCodex } from './codex.js'
import { execFileSync } from 'node:child_process'
import { resolveTask, logPlan, runAttempt, ScopeError } from './engine.js'
import { continueRun, hasEvent, hasEvents, latestPhase, openRun, runIds } from './events.js'
import { changedFiles, planWorkspace, prepareWorkspace, showDiff, verifyWorkspace } from './git.js'
import { stopOrphan } from './process-group.js'
import { BusyError, runState } from './run-state.js'
import { startScopeMonitor } from './scope-monitor.js'

export async function startRun({ directory, root, task, agent }) {
  const store = runState(directory, task.id)
  return store.withOwner(async () => {
    if (store.read() || hasEvents(directory, task.id)) {
      throw new Error('El ID ya existe. Usá crew watch ' + task.id + ' o elegí otro ID.')
    }
    let workspace
    try {
      task = resolveTask(task)
      workspace = planWorkspace(root, task.id)
    } catch (error) {
      openRun(directory, task.id)({ type: 'failed', message: error.message })
      return 1
    }
    const state = { task, workspace, phase: 'starting', attempt: 0, group: null, workspaceReady: false }
    state.task.architecture = pinnedArchitecture(root, workspace.base)
    store.save(state)
    const log = openRun(directory, task.id)
    logPlan(task, log)
    return executeAttempt({ root, store, state, agent, log })
  })
}

function knownState(store) {
  const state = store.read()
  if (!state) throw new Error('No hay estado de supervisión para esa ejecución')
  return state
}

function logOutcome(state, store, log, event) {
  const { stage, attempt, provider, model } = state.checkpoint ?? {}
  if (stage) event = { ...event, stage, attempt, provider, model }
  state.phase = event.type
  state.outcome = event
  store.save(state)
  log(event)
}

function logWorkflowPlan(state, log) {
  log({ type: 'workflow-plan', message: state.plan })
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

async function recover(directory, id, store, state) {
  const log = continueRun(directory, id, { display: false })
  if (state.plan && !hasEvent(directory, id, 'workflow-plan')) logWorkflowPlan(state, log)
  if (state.phase === 'active' || state.phase === 'starting') {
    if (state.group) await stopOrphan(state.group)
    if (!hasEvent(directory, id, 'plan')) logPlan(state.task, log)
    state.group = null
    logOutcome(state, store, log, {
      type: 'interrupted', message: 'Se interrumpió el proceso supervisor. Usá crew resume ' + id,
    })
  } else if (state.outcome && latestPhase(directory, id) !== state.phase) {
    log(state.outcome)
  }
}

export async function recoverRuns(directory, id) {
  for (const runId of id ? [id] : runIds(directory)) {
    const store = runState(directory, runId)
    const state = store.read()
    if (!state) continue
    if (!['active', 'starting'].includes(state.phase) && state.phase === latestPhase(directory, runId)) continue
    try {
      await store.withOwner(() => recover(directory, runId, store, knownState(store)), { wait: false })
    } catch (error) {
      if (!(error instanceof BusyError)) throw error
    }
  }
}

export async function resumeRun({ directory, root, id, agent }) {
  const store = runState(directory, id)
  knownState(store)
  return store.withOwner(async () => {
    const state = knownState(store)
    await recover(directory, id, store, state)
    if (state.phase === 'awaiting-approval') throw new Error('Usá crew approve ' + id + ' para aprobar el plan')
    if (!['paused', 'interrupted'].includes(state.phase)) {
      throw new Error('Solo se puede retomar una ejecución pausada o interrumpida')
    }
    const evidence = state.task.workflow && state.checkpoint?.stage === 'reviewing'
      ? state.checkpoint.evidence : undefined
    if (!evidence && state.task.workflow && state.workerAttempts >= state.task.workflow.maxAttempts) {
      throw new Error('Se alcanzó workflow.maxAttempts. El worktree sigue disponible para inspección.')
    }
    if (evidence || state.workspaceReady || existsSync(state.workspace.cwd)) {
      verifyWorkspace(root, state.workspace)
      const allowed = new Set(state.task.files)
      const outside = changedFiles(state.workspace).filter(file => !allowed.has(file))
      if (outside.length) throw new ScopeError(outside)
    }
    if (evidence) {
      const { workspace, workerAttempts, checkpoint } = state
      if (!state.workspaceReady || !state.plan ||
          (state.task.workflow.mode === 'supervised' && !state.planApproved) ||
          !Number.isInteger(workerAttempts) || workerAttempts < 1 ||
          workerAttempts !== checkpoint.attempt ||
          evidence.cwd !== workspace.cwd || evidence.branch !== workspace.branch ||
          evidence.candidate.base !== workspace.base) {
        throw new Error('El checkpoint de revisión no corresponde al worktree o intento registrado')
      }
      const actual = captureCandidate(workspace)
      requireSameCandidate(evidence, actual)
      const outside = actual.files.filter(file => !state.task.files.includes(file))
      if (outside.length) throw new ScopeError(outside)
    }
    const log = continueRun(directory, id)
    return executeAttempt({ root, store, state, agent, log, checked: evidence })
  })
}

function requireCleanWorkspace(workspace) {
  const files = changedFiles(workspace)
  if (files.length) throw new Error('El worktree tiene cambios previos a la implementación: ' + files.join(', '))
}

export async function approveRun({ directory, root, id, agent }) {
  const store = runState(directory, id)
  knownState(store)
  return store.withOwner(async () => {
    const state = knownState(store)
    if (state.phase !== 'awaiting-approval' || !state.plan || state.task.workflow?.mode !== 'supervised') {
      throw new Error('La ejecución no tiene un plan pendiente de aprobación')
    }
    verifyWorkspace(root, state.workspace)
    requireCleanWorkspace(state.workspace)
    await recover(directory, id, store, state)
    const log = continueRun(directory, id)
    state.planApproved = true
    logOutcome(state, store, log, { type: 'starting', message: 'Plan aprobado por el operador' })
    return executeAttempt({ root, store, state, agent, log })
  })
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

async function executeAttempt({ root, store, state, agent, log, checked }) {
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
  function requestStop(reason, message, files) {
    if (abort.signal.aborted) return
    if (files) log({ type: 'out-of-scope', files })
    log({ type: 'pause-requested', reason, message })
    abort.abort({ reason, message })
  }
  function checkInterruption() {
    if (store.isPauseRequested(state.attempt)) requestStop('operator', 'Pausa solicitada por el operador')
    abort.signal.throwIfAborted()
  }
  function pauseForScope(files) {
    requestStop('scope', new ScopeError(files).message, files)
  }
  function checkpoint(stage, attempt, { provider, model }, evidence) {
    state.checkpoint = { stage, attempt, provider, model, evidence }
    store.save(state)
    const type = stage === 'executing' ? 'attempt' : stage
    log({ type, stage, attempt, provider, model, ...(evidence && { candidate: evidence.candidate }) })
  }
  const allowed = new Set(task.files)
  let pollPause
  let stopMonitor
  try {
    state.attempt++
    state.phase = 'active'
    state.outcome = null
    store.save(state)
    if (!workflow) log({ type: 'attempt', attempt: state.attempt, provider: task.provider, model: task.model })
    if (workflow && !state.plan) {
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
      log({ type: 'workspace', cwd: workspace.cwd, branch: workspace.branch })
    }
    if (workflow && !state.workerAttempts) requireCleanWorkspace(workspace)
    if (workflow && !state.plan) {
      checkInterruption()
      const plan = await planWithCodex({ log, cwd: workspace.cwd, task: { ...task, steering: store.instructions() }, control })
      checkInterruption()
      requireCleanWorkspace(workspace)
      state.plan = plan
      store.save(state)
      logWorkflowPlan(state, log)
    }
    checkInterruption()
    if (workflow?.mode === 'supervised' && !state.planApproved) {
      logOutcome(state, store, log, {
        type: 'awaiting-approval', message: 'Usá crew approve ' + task.id + ' para iniciar la implementación',
      })
      return 0
    }
    stopMonitor = startScopeMonitor(workspace, allowed, {
      onChange: files => log({ type: 'scope', files }),
      onViolation: pauseForScope,
      onError: error => requestStop('workspace', error.message),
    })
    while (true) {
      checkInterruption()
      if (!checked) {
        const attemptTask = { ...task, steering: store.instructions() }
        if (workflow) {
          attemptTask.plan = state.plan
          if (state.lastReview?.verdict === 'changes-requested') {
            attemptTask.reviewFeedback = state.lastReview.findings
          }
          // Only worker launches consume the workflow budget.
          state.workerAttempts = (state.workerAttempts ?? 0) + 1
          checkpoint('executing', state.workerAttempts, workflow.worker)
        }
        checked = await runAttempt({
          task: attemptTask, workspace, agent, log, control, checkInterruption,
          onVerifying: workflow && (() => checkpoint('verifying', state.workerAttempts, workflow.worker)),
        })
      }
      checkInterruption()
      const { cwd, branch, files, candidate } = checked
      if (workflow) {
        const { provider, model } = workflow.reviewer
        const metadata = { attempt: state.workerAttempts, provider, model, candidate }
        requireSameCandidate(checked, captureCandidate(workspace))
        checkpoint('reviewing', state.workerAttempts, workflow.reviewer, checked)
        let review
        try {
          review = await reviewWithCodex({ cwd, task, checked, control, log })
        } finally {
          checkInterruption()
          requireSameCandidate(checked, captureCandidate(workspace))
        }
        state.lastReview = { ...metadata, ...review }
        if (review.verdict === 'changes-requested') delete state.checkpoint.evidence
        store.save(state)
        log({ type: 'review-verdict', ...state.lastReview })
        if (review.verdict === 'changes-requested') {
          checked = undefined
          if (state.workerAttempts < workflow.maxAttempts) continue
          logOutcome(state, store, log, {
            type: 'paused', reason: 'review-exhausted', ...metadata, cwd,
            message: 'Se alcanzó workflow.maxAttempts. Se requiere intervención. Worktree: ' + cwd,
          })
          return 1
        }
      }
      checkInterruption()
      requireSameCandidate(checked, captureCandidate(workspace))
      logOutcome(state, store, log, { type: 'review', cwd, branch, files, candidate })
      return 0
    }
  } catch (error) {
    if (error instanceof ScopeError) pauseForScope(error.files)
    else if (!abort.signal.aborted && state.workspaceReady) {
      try {
        const outside = changedFiles(workspace).filter(file => !allowed.has(file))
        if (outside.length) pauseForScope(outside)
      } catch (workspaceError) {
        requestStop('workspace', workspaceError.message)
      }
    }
    if (abort.signal.aborted) {
      const { reason, message } = abort.signal.reason
      logOutcome(state, store, log, { type: 'paused', reason, message })
      return reason === 'operator' ? 0 : 1
    }
    logOutcome(state, store, log, { type: 'failed', message: error.message })
    return 1
  } finally {
    clearInterval(pollPause)
    stopMonitor?.()
  }
}
