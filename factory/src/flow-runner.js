// Runs the stages of a trusted flow with the supervisor's own pieces: worker
// reservation, scope boundary, checks, review and checkpoints. Each transition
// is saved before the next stage starts, so a recovery neither skips nor repeats one.
import { isDeepStrictEqual } from 'node:util'
import { captureCandidate, requireSameCandidate } from './candidate.js'
import { planReadOnly, reviewReadOnly, validSessionId } from './codex.js'
import { checkOutput } from './check-output.js'
import {
  ensureSetup, environmentMessage, idleWorkerMessage, noChangeEvidence, noChangeMessage, noChangesError, runChecks,
  runWorker, scopeGuard, snapshot, workerExplanation,
} from './engine.js'
import { checksBefore, launchShortage, launchesUntilChecks, nextStage } from './flow.js'
import { verifyWorkspace } from './git.js'
import { initialPublication } from './publication.js'
import { ProviderError } from './provider-error.js'
import { pullRequestChange } from './pull-request.js'

export function enterStage(flowState, stageId) {
  const visit = (flowState.visits[stageId] ?? 0) + 1
  flowState.visits[stageId] = visit
  Object.assign(flowState, { stage: stageId, visit })
}

// A red CI of a published correction counts as a rejection of its checks stage, and starts where that one returns.
export function initialFlowState(flow, ciReturn) {
  const flowState = { visits: {}, rejections: {} }
  if (ciReturn) {
    flowState.rejections[ciReturn.stage] = ciReturn.count
    flowState.ciFailure = ciReturn.failure
  }
  enterStage(flowState, ciReturn?.target ?? flow.stages[0].id)
  return flowState
}

export function flowStage(flow, flowState) {
  const stage = flow.stages.find(item => item.id === flowState?.stage)
  if (!stage) throw new Error('El estado de la ejecución no registra una etapa de su flujo')
  return stage
}

// The work of another candidate proves nothing about this one.
export function sameCandidate(expected, workspace) {
  try {
    requireSameCandidate(expected, captureCandidate(workspace))
    return true
  } catch {
    return false
  }
}

function stageInfo(flow, { id, type, instruction }) {
  const work = flow.stages.filter(stage => stage.type === 'work').map(stage => ({
    id: stage.id,
    ...(stage.instruction && { instruction: stage.instruction }),
    ...(stage.when && { onlyAfterRejection: true }),
  }))
  return { flow: flow.name, id, type, ...(instruction && { instruction }), work }
}

function finishStage(run, stage, visit, result) {
  run.log({
    type: 'stage-finished', flow: run.flow.name, stageId: stage.id, stageType: stage.type, visit, result,
  })
}

// Stops when the worktree no longer holds what the previous stage left. The next
// resume continues from the files that are there.
function candidateChanged(run) {
  const { state, store, log } = run
  delete state.flow.candidate
  delete state.flow.checked
  delete state.flow.feedback
  delete state.flow.failedCheck
  store.save(state)
  run.logOutcome(state, store, log, {
    type: 'paused', reason: 'candidate-changed',
    message: 'Candidate changed during verification. Usá crew resume ' + state.task.id + ' para retomar.',
  })
  return 1
}

// Until its first worker a validation judges the pull request as it is. Whatever
// else is in the worktree stays there for the person to look at.
export function pauseIfTouched({ state, store, log, logOutcome }) {
  const { task, workspace, workerAttempts } = state
  if (!task.pullRequest || workerAttempts) return false
  const { files } = captureCandidate(workspace)
  if (!files.length) return false
  delete state.flow.candidate
  store.save(state)
  logOutcome(state, store, log, {
    type: 'paused', reason: 'pr-worktree-changed', cwd: workspace.cwd,
    // The page shows this message as it is, so it uses neutral Spanish.
    message: 'El worktree tiene cambios que no hizo ningún worker: ' + files.slice(0, 10).join(', ') +
      (files.length > 10 ? ' y otros' : '') + '. Crew no los revisa, publica ni borra. Descarta esos cambios en ' +
      workspace.cwd + ' y usa crew resume ' + task.id + ', o inicia otra validación.',
  })
  return true
}

// The scope boundary as it stands now, for a recovery to compare against.
const boundary = scope => ({ scopeBaseline: scope.fingerprint(), scopeAncestors: scope.ancestors() })

async function planStage(run, stage) {
  const { state, store, log, control, checkInterruption, scope } = run
  const { task, workspace } = state
  const { visit, feedback } = state.flow
  // A second rejection reuses the plan that a person already approved.
  if (!state.plan) {
    const stageId = stage.id
    run.checkpoint('planning', state.attempt, task.workflow.planner, { stageId })
    checkInterruption()
    const steering = store.steeringEntries().map(entry => entry.instruction)
    // The planner of a fix starts from whatever was rejected, not from a clean worktree.
    const before = task.pullRequest ? captureCandidate(workspace) : undefined
    const plan = await planReadOnly({
      log: run.stageLog, cwd: workspace.cwd, control,
      task: {
        ...run.roleTask, steering, stage: stageInfo(run.flow, stage),
        ...(state.flow.ciFailure && { ciFailure: state.flow.ciFailure }),
        ...(feedback?.check && { checkFeedback: feedback.check }),
        ...(feedback?.review && { reviewFeedback: feedback.review }),
      },
    })
    checkInterruption()
    if (before) requireSameCandidate(before, captureCandidate(workspace))
    else run.requireCleanWorkspace(workspace)
    scope.verify()
    state.plan = plan
    run.stageLog({ type: 'workflow-plan', message: plan })
  }
  enterStage(state.flow, nextStage(run.flow, stage.id, 'ok').id)
  store.save(state)
  finishStage(run, stage, visit, 'ok')
}

// No worker starts when its change cannot reach the next checks.
function outOfLaunches(run, stage) {
  const { state, store, log } = run
  const { task, workspace } = state
  state.flow.exhausted = { stage: stage.id, candidate: captureCandidate(workspace).candidate }
  delete state.flow.candidate
  delete state.flow.feedback
  store.save(state)
  run.logOutcome(state, store, log, {
    type: 'paused', reason: 'flow-attempts-exhausted', cwd: workspace.cwd,
    message: launchShortage(run.flow, stage.id, task.workflow.maxAttempts, state.workerAttempts ?? 0) +
      // The page shows this message as it is, so it uses neutral Spanish.
      ' Con el worktree corregido, crew resume ' + task.id + ' lo controla sin lanzar otro worker. Worktree: ' +
      workspace.cwd,
  })
  return 1
}

async function workStage(run, stage) {
  const { state, store, log, agent, control, checkInterruption, scope } = run
  const { task, workspace } = state
  const { workflow } = task
  const { worker } = stage
  const { visit, feedback } = state.flow
  verifyWorkspace(run.root, workspace)
  scope.verify()
  if (workflow.maxAttempts - (state.workerAttempts ?? 0) < launchesUntilChecks(run.flow, stage.id)) {
    return outOfLaunches(run, stage)
  }
  if (state.flow.candidate && !sameCandidate(state.flow.candidate, workspace)) return candidateChanged(run)

  const attemptTask = {
    ...run.roleTask, provider: worker.provider, model: worker.model, workflow: { ...workflow, worker },
    stage: stageInfo(run.flow, stage),
    ...(state.plan && { plan: state.plan }),
    ...(state.flow.ciFailure && { ciFailure: state.flow.ciFailure }),
    ...(feedback?.check && { checkFeedback: feedback.check }),
    ...(feedback?.review && { reviewFeedback: feedback.review }),
  }
  // Only a first pass over the requirement may end with nothing to change.
  if (!task.pullRequest && !Object.keys(state.flow.rejections).length) attemptTask.allowNoChange = true
  const persistent = worker.provider === 'codex' && task.persistCodexSessions
  let workspaceIdentity
  let sessionId
  if (persistent) {
    workspaceIdentity = run.worktreeIdentity(workspace.cwd)
    const retry = feedback && isDeepStrictEqual(captureCandidate(workspace).candidate, feedback.candidate)
      ? feedback.candidate : undefined
    const resume = state.workerSession?.stageId === stage.id &&
      run.reusableWorkerSession(state, worker, workspaceIdentity, retry)
    if (resume) attemptTask.resumeWorkerSession = resume
  }
  delete state.flow.candidate
  delete state.flow.checked
  delete run.checked
  state.flow.worker = { provider: worker.provider, model: worker.model }

  const steeringEntries = store.steeringEntries()
  attemptTask.steering = steeringEntries.map(entry => entry.instruction)
  const reservation = run.reserveLaunch(worker, steeringEntries, { stageId: stage.id, ...boundary(scope) })
  const workerLog = event => {
    if (event.type === 'agent-session' && event.role === 'worker' && event.cwd === workspace.cwd &&
        validSessionId(event.sessionId)) sessionId = event.sessionId
    run.stageLog(event)
  }
  const message = await runWorker({ task: attemptTask, cwd: workspace.cwd, agent, log: workerLog, control, reservation, scope })
  checkInterruption()
  if (state.checkpoint.reservation) throw new Error('Falta confirmar el despacho del worker.')
  const expected = snapshot(workspace, run.allowed, run.stageLog)
  if (persistent && sessionId) {
    state.workerSession = {
      id: sessionId, stageId: stage.id, attempt: state.workerAttempts, provider: worker.provider,
      model: worker.model, workspace, workspaceIdentity, candidate: expected.candidate,
    }
  }
  state.flow.candidate = expected
  // Kept for the checks, in case no stage changed anything.
  const evidence = attemptTask.allowNoChange && noChangeEvidence(message)
  state.flow.said = {
    ...state.flow.said,
    [stage.id]: { explanation: workerExplanation(message), ...(evidence && { evidence }) },
  }
  // Only the stage that received the failed check explains what it did about it.
  if (feedback?.check && state.flow.failedCheck) state.flow.failedCheck.explanation = workerExplanation(message)
  delete state.flow.feedback
  enterStage(state.flow, nextStage(run.flow, stage.id, 'ok').id)
  store.save(state)
  finishStage(run, stage, visit, 'ok')
}

// A rejection either returns to its target or leaves the run paused. The choice
// is saved with the rejection itself, so a recovery cannot judge the candidate again.
function reject(run, stage, expected, { check, review, repeated, failure, record }) {
  const { state, store, log, flow } = run
  const { workflow } = state.task
  const { visit } = state.flow
  const rejections = state.flow.rejections[stage.id] = (state.flow.rejections[stage.id] ?? 0) + 1
  const target = stage.onRejected
  const remaining = workflow.maxAttempts - (state.workerAttempts ?? 0)
  // No worker is launched for a fix that the policy does not let it write.
  const { files, pullRequest } = state.task
  const outOfScope = pullRequest && (!files.length ||
    (review && review.every(finding => !files.includes(finding.path))))
  const reason = repeated ? 'check-repeated'
    : !target ? 'flow-rejected'
    : outOfScope ? 'pr-out-of-scope'
    : rejections > stage.maxReturns ? 'flow-returns-exhausted'
    : remaining < launchesUntilChecks(flow, target) ? (check ? 'check-exhausted' : 'review-exhausted')
    : undefined
  const { candidate } = expected
  delete state.flow.checked
  delete state.flow.failedCheck
  delete run.checked
  if (reason) {
    delete state.flow.feedback
    state.flow.rejected = { stage: stage.id, candidate }
  } else {
    state.flow.feedback = { candidate, ...(check && { check }), ...(review && { review }) }
    state.flow.candidate = expected
    if (check) state.flow.failedCheck = { candidate, check, attempt: state.workerAttempts ?? 0 }
    enterStage(state.flow, target)
  }
  store.save(state)
  record()
  finishStage(run, stage, visit, 'rejected')
  if (!reason) return
  const detail = {
    'pr-out-of-scope': review ? 'Los hallazgos están en archivos del PR que la política no permite editar.'
      : 'La política no permite editar ningún archivo de este PR.',
    'check-repeated': 'El mismo candidato volvió a fallar.',
    'flow-rejected': 'La etapa "' + stage.id + '" rechazó el cambio y no define onRejected.',
    'flow-returns-exhausted': 'La etapa "' + stage.id + '" alcanzó maxReturns (' + stage.maxReturns + ').',
    'check-exhausted': 'Los lanzamientos restantes de workflow.maxAttempts no alcanzan para corregir y repetir los controles.',
    'review-exhausted': 'Los lanzamientos restantes de workflow.maxAttempts no alcanzan para corregir y repetir los controles.',
  }[reason]
  const { cwd } = state.workspace
  run.logOutcome(state, store, log, {
    type: 'paused', reason, ...failure, ...checkOutput(check), cwd,
    message: detail + (pullRequest && !state.workerAttempts
      // Editing the worktree does not help: only the head of the pull request is judged.
      ? ' Se requiere intervención: con el PR corregido, inicia otra validación.'
      : ' Se requiere intervención. Worktree: ' + cwd),
  })
  return 1
}

// Every work stage that ran has to declare that nothing was needed. Otherwise the run fails with what each one said.
function nothingChanged(run, { candidate }) {
  const { state, store, log, flow } = run
  const said = Object.entries(state.flow.said ?? {}).map(([stage, entry]) => ({ stage, ...entry }))
  if (!said.length || !said.every(entry => entry.evidence)) throw noChangesError(...said)
  const evidence = said.length === 1 ? said[0].evidence
    : workerExplanation(said.map(entry => entry.stage + ': ' + entry.evidence).join(' · '))
  // A resume after steering has to launch a worker again, not reach the same empty result.
  delete state.flow.said
  delete state.flow.candidate
  enterStage(state.flow, flow.stages.find(stage => stage.type === 'work').id)
  store.save(state)
  run.logOutcome(state, store, log, {
    type: 'paused', reason: 'no-change-needed', attempt: state.workerAttempts, candidate, evidence,
    cwd: state.workspace.cwd, message: noChangeMessage(evidence),
  })
  return 1
}

async function checksStage(run, stage) {
  const { state, store, log, control, checkInterruption, scope } = run
  const { task, workspace } = state
  const { visit } = state.flow
  verifyWorkspace(run.root, workspace)
  scope.verify()
  if (state.flow.candidate && !sameCandidate(state.flow.candidate, workspace)) return candidateChanged(run)
  delete state.flow.candidate
  delete state.flow.checked
  delete run.checked
  const expected = snapshot(workspace, run.allowed, run.stageLog)
  if (!expected.files.length && !task.pullRequest) return nothingChanged(run, expected)
  // Compared on arrival: several work stages can run since the failed check.
  const failed = state.flow.failedCheck
  delete state.flow.failedCheck
  if (failed && (state.workerAttempts ?? 0) > failed.attempt && expected.candidate.digest === failed.candidate.digest) {
    const { checkNumber, exitCode } = failed.check
    // The run stays in this stage, so a resume repeats the checks without a worker.
    state.environmentCheck = expected.candidate
    store.save(state)
    run.logOutcome(state, store, log, {
      type: 'paused', reason: 'worker-no-changes', attempt: state.workerAttempts, checkNumber, exitCode,
      candidate: expected.candidate, ...checkOutput(failed.check), cwd: workspace.cwd,
      message: idleWorkerMessage(failed.explanation),
    })
    return 1
  }
  run.checkpoint('verifying', state.workerAttempts ?? 0, state.flow.worker ?? task.workflow.worker, {
    stageId: stage.id, ...boundary(scope), ...state.flow.steering,
  })
  const result = await runChecks({
    task: run.roleTask, workspace, expected, scope, log: run.stageLog, control, checkInterruption,
    repairChecks: true,
    onCheckBoundary(scopeAncestors) {
      state.checkpoint.scopeAncestors = scopeAncestors
      store.save(state)
    },
  })
  checkInterruption()
  delete state.environmentCheck
  if (!result.checkFailure) {
    state.flow.checked = run.checked = result
    enterStage(state.flow, nextStage(run.flow, stage.id, 'ok').id)
    store.save(state)
    finishStage(run, stage, visit, 'ok')
    return
  }
  const { checkFailure: feedback } = result
  const { checkNumber, exitCode, environment } = feedback
  const { candidate } = expected
  const message = 'Check ' + checkNumber + ' failed with exit code ' + exitCode
  const failure = { attempt: state.workerAttempts ?? 0, checkNumber, exitCode, candidate }
  if (environment) {
    // No worker edit can fix it, so it is not a rejection.
    state.environmentCheck = candidate
    store.save(state)
    run.stageLog({ type: 'check-failed', ...failure, environment, message })
    run.logOutcome(state, store, log, {
      type: 'paused', reason: 'check-environment', ...failure, environment, cwd: workspace.cwd,
      message: environmentMessage(feedback) + ' y usá crew resume ' + task.id +
        ' para repetir los controles sin lanzar otro worker.',
    })
    return 1
  }
  const failures = state.checkFailures ??= []
  const repeated = failures.some(previous => previous.candidate.digest === candidate.digest &&
    previous.checkNumber === checkNumber && previous.exitCode === exitCode)
  failures.push(failure)
  return reject(run, stage, expected, {
    check: feedback, repeated, failure,
    record: () => run.stageLog({ type: 'check-failed', ...failure, ...checkOutput(feedback), message }),
  })
}

// The only way out of a flow: the last review approved exactly the candidate
// that passed the checks, and nothing changed since.
function complete(run) {
  const { state, store, log } = run
  const { task, lastReview } = state
  const { checked } = run
  if (!checked || lastReview?.verdict !== 'approved' || lastReview.attempt !== (state.workerAttempts ?? 0) ||
      !isDeepStrictEqual(lastReview.candidate, checked.candidate)) {
    throw new Error('El flujo terminó sin una revisión aprobada del candidato controlado')
  }
  requireSameCandidate(checked, captureCandidate(state.workspace))
  if (pauseIfTouched(run)) return 1
  if (task.pullRequest) {
    // What was reviewed has to be what would be merged, so the pull request is read again.
    let changed
    let reason = 'pr-changed'
    try {
      changed = pullRequestChange(run.root, task.pullRequest)
    } catch {
      reason = 'pr-unavailable'
      changed = 'No se pudo leer el PR #' + task.pullRequest.source.number + ' en GitHub. Con crew resume ' +
        task.id + ' se vuelve a revisar.'
    }
    if (changed) {
      run.logOutcome(state, store, log, { type: 'paused', reason, message: changed, cwd: state.workspace.cwd })
      return 1
    }
  }
  delete state.checkpoint.steeringHashes
  delete state.checkpoint.steeringNames
  if (task.delivery || (task.pullRequest?.push && checked.candidate.tree)) state.publication = { ...initialPublication }
  const { cwd, branch, files, candidate } = checked
  run.logOutcome(state, store, log, { type: 'review', cwd, branch, files, candidate })
  return 0
}

// A review stage that already gave a verdict on a pull request only verifies from then
// on, against every finding of the run. One that never did still has to review it all.
function earlierFindings({ task, flow }, stage) {
  if (!task.pullRequest || !flow.reviews?.some(review => review.stage === stage.id)) return
  return {
    earlierFindings: flow.reviews.flatMap(({ findings }, index) =>
      findings.map(finding => ({ review: index + 1, ...finding }))),
  }
}

async function reviewStage(run, stage) {
  const { state, store, control, checkInterruption, scope } = run
  const { task, workspace } = state
  const { workflow } = task
  const { visit } = state.flow
  // Never the saved copy: what these checks produced, or what a resume validated
  // against the worktree and the log.
  const { checked } = run
  verifyWorkspace(run.root, workspace)
  scope.verify()
  if (!checked || !sameCandidate(checked, workspace)) {
    // Only a checked candidate can be reviewed, so the checks run again first.
    enterStage(state.flow, checksBefore(run.flow, stage.id).id)
    return candidateChanged(run)
  }
  delete state.flow.candidate
  const { provider, model } = workflow.reviewer
  const attempt = state.workerAttempts ?? 0
  const metadata = { attempt, provider, model, candidate: checked.candidate }
  run.checkpoint('reviewing', attempt, workflow.reviewer, {
    stageId: stage.id, evidence: checked, ...state.flow.steering,
  })
  const steering = run.resolveSteering(store, state.checkpoint.steeringHashes, state.checkpoint.steeringNames)
  let review
  let unanswered
  try {
    review = await reviewReadOnly({
      workspace, checked, control, log: run.stageLog,
      task: { ...run.roleTask, steering, stage: stageInfo(run.flow, stage), ...earlierFindings(state, stage) },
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
  scope.verify()
  state.lastReview = { ...metadata, ...review }
  // Saved with the verdict itself: later reviews of a pull request are told what was reported.
  if (task.pullRequest) (state.flow.reviews ??= []).push({ stage: stage.id, findings: review.findings })
  delete state.checkpoint.evidence
  const record = () => run.stageLog({ type: 'review-verdict', ...state.lastReview })
  if (review.verdict !== 'approved') {
    return reject(run, stage, checked, { review: review.findings, failure: metadata, record })
  }
  const next = nextStage(run.flow, stage.id, 'ok')
  if (next) enterStage(state.flow, next.id)
  store.save(state)
  record()
  finishStage(run, stage, visit, 'ok')
  if (!next) return complete(run)
}

// The closed list of stage types. A stage returns an exit code to stop the run.
const stageTypes = { plan: planStage, work: workStage, checks: checksStage, review: reviewStage }

export async function runFlow(context) {
  const { state, log, checkInterruption } = context
  const { task, workspace } = state
  const { workflow } = task
  const allowed = new Set(task.files)
  // Before the first worker of a pull request there is no launch guidance to repeat.
  if (task.pullRequest) state.flow.steering ??= { steeringHashes: [], steeringNames: [] }
  const run = {
    ...context,
    flow: workflow.flow,
    allowed,
    // One boundary spans every stage of this execution.
    scope: scopeGuard(workspace, allowed, checkInterruption),
    // A transition moves state.flow on before the last events of a stage are written.
    stageLog: event => log({ ...event, stageId: run.current }),
  }
  while (true) {
    checkInterruption()
    let stage = flowStage(run.flow, state.flow)
    if (stage.type !== 'plan' && !state.plan && run.flow.stages[0].type === 'plan') {
      stage = run.flow.stages[0]
      enterStage(state.flow, stage.id)
      context.store.save(state)
    }
    // Before any stage: nothing is launched and no approval is asked over changes nobody made.
    if (pauseIfTouched(run)) return 1
    if (stage.type !== 'plan') {
      // Nothing is written before a person approves the plan and the route. An
      // existing pull request is judged first, so only its work waits.
      const gated = !task.pullRequest || stage.type === 'work'
      if (workflow.mode === 'supervised' && gated && !context.operatorApproved) {
        if (!state.plan) throw new Error('No hay un plan para aprobar antes de la etapa "' + stage.id + '"')
        return context.awaitApproval()
      }
      // Before the monitor: a setup that writes is reported as such, not as a scope violation.
      const failure = await ensureSetup({
        state, store: context.store, log, control: context.control, checkInterruption, scope: run.scope,
      })
      if (failure) {
        context.logOutcome(state, context.store, log, {
          type: 'paused', reason: 'setup-failed', ...failure, cwd: workspace.cwd,
          message: failure.message + ' Usa crew resume ' + task.id + ' para repetirlo.',
        })
        return 1
      }
      context.watchScope()
    }
    run.current = stage.id
    log({
      type: 'stage-started', flow: run.flow.name, stageId: stage.id, stageType: stage.type, visit: state.flow.visit,
    })
    const exit = await stageTypes[stage.type](run, stage)
    if (exit !== undefined) return exit
  }
}
