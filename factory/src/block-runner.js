import { createHash, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureCandidate } from './candidate.js'
import { inputCommit, integrateOutputs, retainOutput, saveOutput } from './block-git.js'
import { checkOutput } from './check-output.js'
import { parseBlockPlan, resolveBlockPlan } from './block-plan.js'
import { ensureSetup, environmentMessage, linksOutside, logPlan, runAttempt, ScopeError } from './engine.js'
import { continueRun, runIds } from './events.js'
import { changedFiles, verifyWorkspace } from './git.js'
import { authorizeWorkerLaunch, dispatchWorker, runState } from './run-state.js'
import { scopeBaselineChanged } from './scope-monitor.js'
import { executeAttempt, recover } from './supervisor.js'

export const integrator = { provider: 'crew', model: 'bloques' }

// Stops the parent run with a recorded reason instead of a generic failure.
export class BlockStop extends Error {
  constructor(reason, message, check) {
    super(message)
    this.reason = reason
    // The output of the failed check behind the stop, if one is.
    this.check = checkOutput(check)
  }
}

export function blockLayout({ files, workflow }, plan) {
  if (!workflow?.blocks) return
  const layout = resolveBlockPlan(parseBlockPlan(plan), { files, criteria: workflow.criteria, policy: workflow.blocks })
  if (layout.mode !== 'parallel') return layout
  // Labels are safe to show for private inbox tasks. Planner names are not.
  return { ...layout, blocks: layout.blocks.map((block, index) => ({ ...block, label: String.fromCharCode(65 + index) })) }
}

export function assignFindings(state, layout, findings) {
  for (const { id, files } of layout.blocks) {
    const owned = findings.filter(finding => files.includes(finding.path))
    if (owned.length) Object.assign(state.blocks[id], { closed: true, feedback: owned })
  }
}

// Every confirmed dispatch counts, including retries, rebuilds and coordinated repairs.
export function launchesUsed(directory, state) {
  const blocks = runIds(directory).reduce((sum, id) => sum + (runState(directory, id).read()?.workerAttempts ?? 0), 0)
  return blocks + (state.workerAttempts ?? 0) - (state.integrations ?? 0)
}

export function requireLaunchBudget(directory, state, pending = 0) {
  const { maxLaunches } = state.task.workflow.blocks
  if (launchesUsed(directory, state) + pending >= maxLaunches) {
    throw new BlockStop('blocks-budget', 'Se alcanzó workflow.blocks.maxLaunches (' + maxLaunches + '). Revisá los worktrees de los bloques.')
  }
}

function environment() {
  // A check can read any variable. Only the hash is stored because values can be secret.
  return hash([process.version, process.platform, process.arch, Object.entries(process.env).sort()])
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export async function runBlocks({ root, store, state, layout, agent, log, control, reservation, context }) {
  const { task, workspace, plan } = state
  const { workflow } = task
  const directory = store.blocksDirectory
  const records = state.blocks ??= {}
  const byId = new Map(layout.blocks.map(block => [block.id, block]))
  const outputs = new Map()
  const failures = new Map()
  const running = new Map()
  const launching = new Map()
  const abort = new AbortController()
  const onAbort = () => abort.abort(control.signal.reason)
  if (control.signal.aborted) onAbort()
  else control.signal.addEventListener('abort', onAbort, { once: true })

  // Local checks can share ports or caches, so only one runs at a time.
  let lastCheck = Promise.resolve()
  const runCheck = action => {
    const result = lastCheck.then(action)
    lastCheck = result.catch(() => { /* The caller gets the failure; this only keeps the chain alive. */ })
    return result
  }

  const report = (block, status, detail) => log({
    type: 'block', block: block.label, name: block.id, files: block.files, status, ...(detail && { detail }),
  })

  function prerequisites(block) {
    const wanted = new Set()
    const visit = id => {
      for (const need of byId.get(id).needs) {
        if (wanted.has(need)) continue
        wanted.add(need)
        visit(need)
      }
    }
    visit(block.id)
    return layout.blocks.filter(({ id }) => wanted.has(id)).map(({ id }) => outputs.get(id))
  }

  function blockTask(block, childId) {
    return {
      id: childId, title: block.goal, files: block.files,
      checks: block.checks.map(name => workflow.blocks.checks[name]),
      ...(task.setup && { setup: task.setup }),
      provider: workflow.worker.provider, model: workflow.worker.model,
      workflow: {
        criteria: block.criteria.length ? block.criteria.map(number => workflow.criteria[number - 1]) : [block.goal],
        mode: 'auto', worker: workflow.worker, maxAttempts: workflow.maxAttempts,
        planner: workflow.planner, reviewer: workflow.reviewer,
      },
      ...(task.architecture && { architecture: task.architecture }),
      ...(context !== undefined && { context }),
      ...(task.rolePrompts?.worker && { rolePrompts: { worker: task.rolePrompts.worker } }),
      ...(task.persistCodexSessions !== undefined && { persistCodexSessions: task.persistCodexSessions }),
    }
  }

  function openRecord(block) {
    const input = inputCommit(root, workspace.base, prerequisites(block))
    const contract = hash([block, blockTask(block, ''), plan])
    const previous = records[block.id]
    if (previous && !previous.closed && previous.input === input && previous.contract === contract) return previous
    const prior = previous?.output ?? previous?.prior
    records[block.id] = {
      generation: (previous?.generation ?? 0) + 1, input, contract,
      ...(prior && { prior }), ...(previous?.feedback && { feedback: previous.feedback }),
    }
    store.save(state)
    return records[block.id]
  }

  // A changed toolchain keeps the code but repeats the local evidence.
  async function recheck(childId, label) {
    const childStore = runState(directory, childId)
    return childStore.withOwner(async () => {
      const child = childStore.read()
      const checked = await checkWithoutLaunch(childStore, child, continueRun(directory, childId, { display: false }), label)
      return checked?.candidate.tree === child.outcome.candidate.tree
    }, { execution: true })
  }

  async function checkWithoutLaunch(childStore, child, childLog, label) {
    verifyWorkspace(root, child.workspace)
    const control = { signal: abort.signal, setGroup(group) { child.group = group; childStore.save(child) } }
    const checkInterruption = () => abort.signal.throwIfAborted()
    const setup = await ensureSetup({
      state: child, store: childStore, log: childLog, control, checkInterruption, runCheck,
    })
    if (setup) {
      throw new BlockStop('setup-failed', 'Bloque ' + label + ': ' + setup.message + ' Retoma la ejecución para repetirlo.')
    }
    const checked = await runAttempt({
      task: child.task, workspace: child.workspace, agent: async () => {}, log: childLog,
      control, repairChecks: true, runCheck, checkInterruption,
    })
    delete child.environmentCheck
    childStore.save(child)
    if (!checked.checkFailure) return checked
    const { checkFailure: feedback, expected } = checked
    const { checkNumber, exitCode, environment } = feedback
    const failure = { attempt: child.workerAttempts, checkNumber, exitCode, candidate: expected.candidate }
    const message = 'Check ' + checkNumber + ' failed with exit code ' + exitCode
    // The code is not at fault, so the block is neither rebuilt nor repaired.
    if (environment) {
      childLog({ type: 'check-failed', ...failure, environment, message })
      throw new BlockStop('check-environment', 'Bloque ' + label + ': ' + environmentMessage(feedback) + ' y retomá la ejecución.')
    }
    // Repeating the checks of an idle worker with the same result is a repetition, not a new failure to repair.
    const repeated = child.outcome?.reason === 'worker-no-changes' && (child.checkFailures ?? []).some(previous =>
      previous.candidate.digest === failure.candidate.digest &&
      previous.checkNumber === checkNumber && previous.exitCode === exitCode)
    child.checkFailures = [...child.checkFailures ?? [], failure]
    child.pendingCheckRepair = { feedback, expected, repeated }
    childStore.save(child)
    childLog({ type: 'check-failed', ...failure, ...checkOutput(feedback), message })
    if (repeated) {
      throw new BlockStop('check-repeated', 'El bloque ' + label + ' repitió el mismo fallo. Corregí su worktree antes de reanudar.', feedback)
    }
  }

  // Launches left by a crash must be known before any block can spend the shared budget.
  async function reconcileBlocks() {
    for (const childId of runIds(directory)) {
      const childStore = runState(directory, childId)
      await childStore.withOwner(async () => {
        const child = childStore.read()
        if (!child || ['completed', 'failed'].includes(child.phase)) return
        if (await recover(directory, childId, childStore, child) === 'launching') {
          throw new BlockStop('worker-launch-unconfirmed', 'El despacho del bloque ' + childId + ' quedó sin confirmar. Revisá su worktree antes de iniciar otra ejecución.')
        }
      }, { execution: true })
    }
  }

  async function runChild(block, record, childId) {
    const childStore = runState(directory, childId)
    return childStore.withOwner(async () => {
      let child = childStore.read()
      let checked
      const childLog = continueRun(directory, childId, { display: false })
      if (!child) {
        child = {
          task: blockTask(block, childId),
          workspace: {
            cwd: join(realpathSync(tmpdir()), 'crew-' + task.id + '-' + childId + '-' + randomUUID()),
            branch: 'crew-blocks/' + task.id + '/' + childId, base: record.input,
          },
          phase: 'starting', attempt: 0, group: null, workspaceReady: false,
          plan: plan + '\n\nImplementá solo el bloque «' + block.id + '»: ' + block.goal +
            '\nLos demás bloques tienen otros responsables. Respetá las interfaces acordadas en el plan.',
        }
        childStore.save(child, { initial: true })
        logPlan(child.task, childLog)
      } else if (child.phase !== 'completed') {
        requireUnchanged(child, block)
        // The worker already finished, so an interrupted check does not need another launch.
        if (child.checkpoint?.stage === 'verifying' && !child.pendingCheckRepair && existsSync(child.workspace.cwd)) {
          report(block, 'verificando')
          checked = await checkWithoutLaunch(childStore, child, childLog, block.label)
        }
        if (!checked) requireAttempt(child, block)
      }
      if (child.phase !== 'completed') {
        await executeAttempt({
          root, store: childStore, state: child, agent, log: childLog, checked, operatorApproved: true,
          block: {
            signal: abort.signal, steering: store, runCheck, feedback: record.feedback,
            prepare: () => integrateOutputs(child.workspace, record.prior ? [record.prior] : []),
            beforeLaunch(attempt) {
              launching.delete(childId)
              const pending = [...launching].filter(([id, launch]) =>
                (runState(directory, id).read()?.workerAttempts ?? 0) < launch).length
              requireLaunchBudget(directory, state, pending)
              launching.set(childId, attempt)
              report(block, attempt > 1 || record.feedback ? 'corrigiendo' : 'implementando', 'intento ' + attempt)
            },
            onVerifying: () => report(block, 'verificando'),
          },
        })
        launching.delete(childId)
      }
      if (child.phase !== 'completed') {
        const { reason = 'block-' + child.phase, message } = child.outcome
        throw new BlockStop(reason, 'Bloque ' + block.label + ': ' + message, child.outcome)
      }
      const result = captureCandidate(child.workspace)
      if (result.candidate.digest !== child.outcome.candidate.digest) {
        throw new BlockStop('block-changed', 'El resultado verificado del bloque ' + block.label + ' cambió antes de integrarlo.')
      }
      const output = saveOutput(child.workspace, result, block.files)
      retainOutput(root, task.id + '/' + childId, output.commit)
      return output
    }, { execution: true })
  }

  function requireUnchanged(child, block) {
    if (!existsSync(child.workspace.cwd)) return
    verifyWorkspace(root, child.workspace)
    const allowed = new Set(child.task.files)
    const outside = changedFiles(child.workspace).filter(file => !allowed.has(file))
    if (outside.length) throw new ScopeError(outside)
    if (child.checkpoint?.scopeBaseline && scopeBaselineChanged(child.workspace, allowed, child.checkpoint)) {
      throw new BlockStop('scope', 'Cambiaron archivos fuera del alcance del bloque ' + block.label + '. Revisá su worktree.')
    }
    if (child.pendingCheckRepair?.repeated) {
      if (captureCandidate(child.workspace).candidate.digest === child.pendingCheckRepair.expected.candidate.digest) {
        throw new BlockStop('check-repeated', 'El bloque ' + block.label + ' repitió el mismo fallo. Corregí su worktree antes de reanudar.',
          child.pendingCheckRepair.feedback)
      }
      delete child.pendingCheckRepair
    }
  }

  function requireAttempt(child, block) {
    if (child.workerAttempts >= workflow.maxAttempts) {
      throw new BlockStop('block-exhausted', 'El bloque ' + block.label + ' alcanzó workflow.maxAttempts. Revisá su worktree.',
        child.pendingCheckRepair?.feedback)
    }
  }

  async function execute(block) {
    let record = openRecord(block)
    let childId = block.label + '-' + record.generation
    if (record.output) {
      const current = environment()
      if (record.environment === current || await recheck(childId, block.label)) {
        record.environment = current
        store.save(state)
        report(block, 'reutilizado')
        return record.output
      }
      record.closed = true
    } else if (runState(directory, childId).read()?.phase === 'failed') {
      record.closed = true
    }
    if (record.closed) {
      record = openRecord(block)
      childId = block.label + '-' + record.generation
    }
    const output = await runChild(block, record, childId)
    Object.assign(record, { output, environment: environment() })
    delete record.feedback
    store.save(state)
    report(block, 'verificado')
    return output
  }

  function start(block) {
    running.set(block.id, execute(block).then(output => {
      outputs.set(block.id, output)
    }, error => {
      failures.set(block.id, error)
      report(block, 'detenido')
      // Scope drift, uncertain launches and an exhausted budget stop every block.
      if (error instanceof ScopeError || ['scope', 'worker-launch-unconfirmed'].includes(error.reason)) {
        abort.abort({ reason: 'blocks-stopped', message: 'Se detuvo por un problema en el bloque ' + block.label })
      }
    }).finally(() => { running.delete(block.id) }))
  }

  try {
    // Links already in the base could lead a block or its checks outside the worktree.
    const escaping = task.files.filter(file => file.split('/').some((_, index, parts) =>
      linksOutside(workspace.cwd, parts.slice(0, index + 1).join('/'))))
    if (escaping.length) throw new ScopeError(escaping)
    await reconcileBlocks()
    for (const block of layout.blocks) {
      if (block.needs.length) report(block, 'en espera', 'depende de ' + block.needs.map(id => byId.get(id).label).join(', '))
    }
    while (true) {
      const exhausted = [...failures.values()].some(error => error.reason === 'blocks-budget')
      if (!abort.signal.aborted && !exhausted) {
        for (const block of layout.blocks) {
          if (running.size >= workflow.blocks.maxWorkers) break
          if (!running.has(block.id) && !outputs.has(block.id) && !failures.has(block.id) &&
              block.needs.every(id => outputs.has(id))) start(block)
        }
      }
      if (!running.size) break
      await Promise.race(running.values())
    }
    control.signal.throwIfAborted()
    const errors = [...failures.values()]
    if (errors.length) throw errors.find(error => error.reason !== 'blocks-stopped') ?? errors[0]

    // Integration can be repeated, so a crash before it ends does not consume the parent attempt.
    state.integrating = true
    store.save(state)
    integrateOutputs(workspace, layout.blocks.map(({ id }) => outputs.get(id)))
    authorizeWorkerLaunch(reservation.receipt)
    dispatchWorker(reservation.receipt)
    state.integrations = (state.integrations ?? 0) + 1
    reservation.onDispatch()
  } finally {
    control.signal.removeEventListener('abort', onAbort)
  }
}
