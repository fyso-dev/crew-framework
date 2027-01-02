import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { recordedPublication } from './delivery.js'
import { requireFactorySpace } from './disk-space.js'
import { resolveTask } from './engine.js'
import { continueRun, events, hasEvents, inboxKey, latestPhase, queueDirectory, queueRunId } from './events.js'
import { BusyError, runState, validateId, withRunBase } from './run-state.js'
import { inspectionResult, publicationStatus } from './publication.js'
import { recoverRuns, refreshPublications, startRun } from './supervisor.js'

export function validateManifest(manifest) {
  if (!manifest || !Array.isArray(manifest.tasks) || !manifest.tasks.length) {
    throw new Error('La cola requiere un manifiesto con tareas')
  }
  const base = manifest.base ?? 'HEAD'
  if (base !== 'HEAD' && (typeof base !== 'string' || !base.startsWith('refs/heads/'))) {
    throw new Error('La base debe ser HEAD o una referencia local refs/heads/…')
  }
  const byId = new Map()
  for (const entry of manifest.tasks) {
    const { id, revision, priority = 0, dependsOn = [], task } = entry ?? {}
    validateId(id)
    validateId(revision)
    if (byId.has(id)) throw new Error('ID repetido: ' + id)
    if (!Number.isSafeInteger(priority) || !Array.isArray(dependsOn) ||
        new Set(dependsOn).size !== dependsOn.length) throw new Error('Prioridad o dependencias inválidas: ' + id)
    for (const dependency of dependsOn) validateId(dependency)
    if (task?.id !== undefined && task.id !== id) throw new Error('ID de contrato incompatible: ' + id)
    const runId = queueRunId(id, revision)
    resolveTask({ ...task, id: runId })
    byId.set(id, { id, revision, priority, dependsOn, task: { ...task, id: runId }, runId })
  }
  const visiting = new Set()
  const visited = new Set()
  function visit(id) {
    if (visiting.has(id)) throw new Error('Ciclo de dependencias: ' + id)
    if (visited.has(id)) return
    const entry = byId.get(id)
    if (!entry) throw new Error('Dependencia inexistente: ' + id)
    visiting.add(id)
    for (const dependency of entry.dependsOn) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of byId.keys()) visit(id)
  return { base, tasks: [...byId.values()].sort((a, b) => b.priority - a.priority) }
}

export function commit(root, ref) {
  return execFileSync('git', ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function selectBase(root, base) {
  if (base !== 'HEAD') return base
  const head = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: root, encoding: 'utf8' })
  if (head.error) throw head.error
  if (head.status === 0) return head.stdout.trim()
  if (head.status === 1) return commit(root, 'HEAD')
  throw new Error('No se pudo seleccionar HEAD como base')
}

function includesCommit(root, base, sha) {
  const result = spawnSync('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', sha, base], {
    cwd: root, encoding: 'utf8',
  })
  if (result.error) throw result.error
  if (result.status === 0) return true
  if (result.status === 1) return false
  throw new Error('No se pudo comprobar la ascendencia en Git: ' + result.stderr)
}

export { queueDirectory }

function queueRowDetails(row) {
  return [row.status, row.ci && 'CI: ' + row.ci, row.reason, row.url]
}

export function formatQueueRow(row) {
  const key = inboxKey(row)
  const label = key ? key + ' · ' + row.id + '@' + row.revision.slice(0, 12)
    : row.id + '@' + row.revision
  return [label, row.runId, ...queueRowDetails(row)].filter(Boolean).join(' · ')
}

function stores(directory) {
  const queue = queueDirectory(directory)
  return { state: runState(queue, 'state'), runner: runState(queue, 'runner') }
}

// A run recorded before the network option existed was approved without it.
function matchesDefinition(task, definition) {
  const expected = resolveTask(definition)
  if (isDeepStrictEqual(task, expected)) return true
  if ((definition.workflow?.worker ?? definition).network !== undefined) return false
  delete (expected.workflow?.worker ?? expected).network
  return isDeepStrictEqual(task, expected)
}

function phase(directory, entry, reservation, run) {
  if (!run) {
    const recorded = latestPhase(directory, entry.runId)
    return recorded === 'failed' ? 'failed' : undefined
  }
  const { architecture, ...task } = run.task
  if (reservation && (run.workspace.base !== reservation.base ||
      !matchesDefinition(task, entry.task))) return 'intervention'
  return run.phase
}

function matchesReview(root, sha, reservation, run, deliveredHead) {
  const candidate = run.outcome?.candidate
  if (run.outcome?.type !== 'review' || !candidate?.tree || candidate.base !== reservation.base) return false
  const raw = execFileSync('git', ['--no-replace-objects', 'cat-file', 'commit', sha], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  const headers = raw.split('\n\n', 1)[0].split('\n')
  const parents = headers.filter(line => line.startsWith('parent '))
  return headers[0] === 'tree ' + candidate.tree &&
    parents[0] === 'parent ' + candidate.base &&
    (parents.length === 1 ||
      (parents.length === 2 && deliveredHead && parents[1] === 'parent ' + deliveredHead))
}

function entryBase(state, runId) {
  return state.retainedBases?.[runId] ?? state.base
}

function matchesInspection(root, directory, runId, reservation, run, publication) {
  const history = events(directory, runId)
  const inspection = history.findLast(event => event.type === 'publication-inspection')
  const review = history.findLast(event => event.type === 'review-verdict')
  const candidate = run.outcome?.candidate
  const attempt = run.workerAttempts
  const pr = run.delivery?.pr
  if (history.some(event => event.type === 'repair-reserved')) {
    try {
      const recorded = recordedPublication(root, run, history)
      if (recorded.needsVerificationReceipt || !isDeepStrictEqual(recorded.pr, pr)) return false
    } catch {
      return false
    }
  }
  return publication.stage === 'inspected' && review?.verdict === 'approved' &&
    review.attempt === attempt && isDeepStrictEqual(review.candidate, candidate) &&
    isDeepStrictEqual(run.delivery?.identity, {
      candidate, attempt, target: { ...run.task.delivery, branch: pr?.branch },
    }) &&
    isDeepStrictEqual(inspection?.inspected, {
      pr,
      parent: reservation.base,
      requiredChecks: run.task.delivery.requiredChecks ?? [],
      candidate,
      attempt,
    }) &&
    isDeepStrictEqual(inspection.result, inspectionResult(publication))
}

function rows({ directory, root }, state, selectedBase, {
  includeRunConflict = false, allowUnreadableReservations = false,
} = {}) {
  const bases = new Map()
  function resolveBase(ref) {
    if (!bases.has(ref)) {
      try {
        bases.set(ref, commit(root, ref))
      } catch {
        bases.set(ref, null)
      }
    }
    return bases.get(ref)
  }
  const base = selectedBase ?? resolveBase(state.base)
  const accepted = new Map()
  const { tasks } = state.manifest
  const phases = new Map()
  const unreadable = new Set()
  const publications = new Map()
  const blockedByCI = new Set()
  const needsInspection = new Set()
  for (const entry of tasks) {
    const { id, runId } = entry
    const baseRef = entryBase(state, runId)
    const reservation = state.reserved[runId]
    let runPhase, publication, acceptedSha
    let ciBlocked = false
    let inspectionMissing = false
    try {
      const run = runState(directory, runId).read()
      runPhase = phase(directory, entry, reservation, run)
      if (reservation && runPhase === 'review') {
        publication = publicationStatus(run)
        if (publication?.status === 'merged') {
          const { base: target, requiredChecks } = run.task.delivery
          const pr = run.delivery?.pr
          ciBlocked = publication.ci !== 'passed' &&
            (publication.ci !== 'none' || Boolean(requiredChecks?.length))
          inspectionMissing = !matchesInspection(root, directory, runId, reservation, run, publication)
          if (!inspectionMissing && publication.humanMergeVerified === true &&
              pr?.sha && pr.sha === run.delivery.sha && pr.base === target &&
              baseRef === 'refs/heads/' + target &&
              !ciBlocked &&
              /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(publication.mergeSha ?? '')) {
            let merge
            try {
              merge = commit(root, publication.mergeSha)
            } catch {
              // The configured local base may still need to be updated.
            }
            const historicalBase = resolveBase(baseRef)
            if (historicalBase && merge === publication.mergeSha?.toLowerCase() &&
                includesCommit(root, historicalBase, merge) &&
                matchesReview(root, merge, reservation, run, pr.sha)) acceptedSha = merge
          }
        } else if (!publication) {
          const sha = state.accepted[runId]
          const historicalBase = sha && resolveBase(baseRef)
          if (historicalBase && includesCommit(root, historicalBase, sha) &&
              matchesReview(root, sha, reservation, run)) acceptedSha = sha
        }
      }
    } catch (error) {
      if (!allowUnreadableReservations || !reservation) throw error
      unreadable.add(id)
      phases.set(id, 'intervention')
      continue
    }
    phases.set(id, runPhase)
    if (publication) publications.set(id, publication)
    if (ciBlocked) blockedByCI.add(id)
    if (inspectionMissing) needsInspection.add(id)
    if (acceptedSha) accepted.set(id, acceptedSha)
  }
  return tasks.map(entry => {
    const { id, revision, runId, dependsOn } = entry
    const runPhase = phases.get(id)
    const publication = publications.get(id)
    let status = runPhase ?? 'ready'
    let reason = ''
    const collision = !state.reserved[runId] && Boolean(runPhase || hasEvents(directory, runId))
    if (collision) {
      status = 'intervention'
      reason = 'El ID de ejecución ya existe fuera de la cola'
    } else if (publication) {
      status = publication.status
      reason = publication.reason
      if (blockedByCI.has(id)) {
        reason += ' CI debe estar aprobada para liberar dependencias. Actualizá la inspección con crew publish ' + runId + '.'
      } else if (status === 'merged' && publication.humanMergeVerified !== true) {
        reason += ' Falta verificar quién hizo el merge. Actualizá la inspección con crew publish ' + runId + '.'
      } else if (needsInspection.has(id)) {
        reason += ' Falta evidencia de inspección que coincida con la entrega. Actualizala con crew publish ' + runId + '.'
      } else if (status === 'merged' && !accepted.has(id)) {
        reason += ' El merge aún no está verificado en la base local configurada.'
      }
    } else if (accepted.has(id)) {
      status = 'accepted'
      reason = accepted.get(id)
    } else if (runPhase === 'intervention') {
      reason = unreadable.has(id)
        ? 'No se pudo leer el estado de la ejecución reservada'
        : 'La ejecución no coincide con la reserva'
    } else if (runPhase === 'review') {
      reason = state.accepted[runId]
        ? 'El commit registrado ya no está en la base o no coincide con el candidato revisado'
        : runState(directory, runId).read()?.outcome?.noChange ? 'Terminó sin cambios: no hay commit para aceptar'
          : 'Requiere crew queue accept'
    } else if (!runPhase && state.reserved[runId]) {
      status = 'intervention'
      reason = 'Reserva sin estado de ejecución. Inspeccioná la ejecución antes de continuar.'
    } else if (!runPhase && !base) {
      status = 'blocked'
      reason = 'La base seleccionada no apunta a un commit válido'
    } else if (!runPhase) {
      const missing = dependsOn.filter(dependency => {
        const sha = accepted.get(dependency)
        return !sha || !includesCommit(root, base, sha)
      })
      if (missing.length) {
        status = 'blocked'
        reason = 'Dependencias pendientes en la base: ' + missing.join(', ')
      }
    }
    const { key, url } = entry.task
    return { id, revision, runId, task: { key, url }, status, reason,
      ...(includeRunConflict && (collision || runPhase === 'intervention') && { runConflict: true }),
      ...(publication && { ci: publication.ci, url: publication.url }) }
  })
}

function report(row, directory) {
  const message = [row.id + '@' + row.revision, ...queueRowDetails(row)].filter(Boolean).join(' · ')
  continueRun(queueDirectory(directory), row.runId)({ type: 'queue-' + row.status, message })
}

function knownQueue(store) {
  const state = store.read()
  if (!state) throw new Error('Iniciá la cola con crew queue run <manifiesto.json>')
  return state
}

// CLI approval/resume of a queued task shares the execution slot. Ordinary
// standalone runs retain their existing supervision and locking.
export function withQueueSlot(directory, id, action) {
  const { state } = stores(directory)
  if (!id.startsWith('queue-') || !Object.hasOwn(state.read()?.reserved ?? {}, id)) return action()
  return state.withOwner(action, { wait: false })
}

export async function runQueue(options, manifest, { once = false, signal, retainEntries = false, pinnedBase, inspectedBase, reportFailure = false } = {}) {
  const { directory, root, agent } = options
  const { state, runner } = stores(directory)
  const contract = validateManifest(manifest)
  const eligible = new Map(contract.tasks.map(entry => [entry.runId, entry]))
  const revisions = new Map(contract.tasks.map(entry => [entry.id, entry.revision]))
  return runner.withOwner(async () => {
    const inboxBase = retainEntries ? selectBase(root, contract.base) : undefined
    const reported = new Map()
    let failed = false
    // Why the last pass could not start a task for lack of disk space.
    let shortage
    const tick = () => state.withOwner(async () => {
      const current = state.read() ?? { manifest: null, definitions: {}, reserved: {}, accepted: {} }
      const selectedBase = inboxBase ?? (current.manifest?.base === contract.base
        ? current.base : selectBase(root, contract.base))
      const base = commit(root, selectedBase)
      function checkPinnedBase() {
        if (pinnedBase && (base !== pinnedBase.sha || selectBase(root, 'HEAD') !== pinnedBase.ref ||
            commit(root, 'HEAD') !== pinnedBase.sha)) {
          throw new Error('La base cambió durante la pasada')
        }
      }
      checkPinnedBase()
      const retained = retainEntries
        ? (current.manifest?.tasks ?? []).filter(entry => !revisions.has(entry.id))
        : []
      const visible = { ...contract, tasks: [...contract.tasks, ...retained] }
      if (current.base !== selectedBase || !isDeepStrictEqual(current.manifest, visible)) {
        // Capture legacy entry identities before superseding the manifest.
        for (const { id, revision, runId } of current.manifest?.tasks ?? []) {
          const previous = current.definitions[runId]
          if (previous && previous.id === undefined) Object.assign(previous, { id, revision })
        }
        for (const entry of contract.tasks) {
          const definition = {
            id: entry.id,
            revision: entry.revision,
            task: entry.task,
            dependencies: entry.dependsOn.map(id => [id, revisions.get(id)]),
          }
          const previous = current.definitions[entry.runId]
          if (previous && (!isDeepStrictEqual(previous.task, definition.task) ||
              !isDeepStrictEqual(previous.dependencies, definition.dependencies))) {
            throw new Error('El contrato cambió. Actualizá la revisión de ' + entry.id)
          }
          current.definitions[entry.runId] = definition
        }
        if (retainEntries) {
          const retainedBases = current.retainedBases ??= {}
          for (const { id, runId } of current.manifest?.tasks ?? []) {
            if (!revisions.has(id) || current.reserved[runId]) {
              retainedBases[runId] ??= current.base
            }
          }
        }
        current.base = selectedBase
        current.manifest = visible
        state.save(current)
      }
      const reserved = Object.keys(current.reserved)
      for (const id of reserved) await recoverRuns(directory, id)
      const snapshot = rows(options, current, base)
      for (const row of snapshot) {
        const previous = reported.get(row.runId)
        if (!isDeepStrictEqual(previous, row)) report(row, directory)
        reported.set(row.runId, row)
      }
      if (reserved.some(id => ['active', 'starting'].includes(runState(directory, id).read()?.phase))) {
        return false
      }
      const next = snapshot.find(row => eligible.has(row.runId) && row.status === 'ready' && !row.ci)
      if (!next) return false
      // File scopes were checked against that commit. The next pass checks them again.
      if (inspectedBase && base !== inspectedBase) {
        console.log('Inbox: la base cambió. El alcance se valida de nuevo en la próxima pasada.')
        return false
      }
      if (commit(root, 'HEAD') !== base) throw new Error('HEAD debe coincidir con la base seleccionada')
      // Let Node deliver signals received during the synchronous Git and state reads.
      if (signal) await nextTurn()
      if (signal?.aborted) return false
      checkPinnedBase()
      // Before reserving: the task stays ready until there is room.
      try {
        requireFactorySpace(root)
      } catch (error) {
        if (error.code !== 'low_disk') throw error
        if (!shortage && !once) console.log(error.message)
        shortage = error
        return false
      }
      shortage = undefined
      const entry = eligible.get(next.runId)
      if (current.retainedBases) delete current.retainedBases[entry.runId]
      current.reserved[entry.runId] = { base }
      state.save(current)
      report({ ...next, status: 'reserved', reason: base }, directory)
      const result = await withRunBase(directory, entry.runId, base, () => startRun({
        directory, root, task: entry.task, agent, deferInspection: true, spaceChecked: true,
      }))
      failed ||= result !== 0
      return entry.runId
    }, { wait: false })

    // Inspect under run ownership after tick releases the queue slot.
    const initialInspections = new Set()
    let polling
    let refreshError
    const refresh = ids => refreshPublications({ directory, root, ids }).catch(error => {
      refreshError = error
    })
    while (true) {
      if (refreshError) throw refreshError
      try {
        const launched = await tick()
        if (launched) {
          const inspection = refresh([launched]).finally(() => initialInspections.delete(inspection))
          initialInspections.add(inspection)
          continue
        }
        if (once || signal?.aborted) {
          await Promise.all(initialInspections)
          await refresh(Object.keys(state.read()?.reserved ?? {}))
          if (refreshError) throw refreshError
          if (shortage && once) throw shortage
          return pinnedBase || reportFailure ? failed : undefined
        }
        polling ??= refresh(Object.keys(state.read()?.reserved ?? {})).finally(() => { polling = undefined })
      } catch (error) {
        if (!(error instanceof BusyError) || once || signal?.aborted) throw error
      }
      await delay(250)
    }
  }, { wait: false })
}

export async function refreshQueueStatus(options, { allowMissing = false } = {}) {
  const { state } = stores(options.directory)
  const current = allowMissing ? state.read() : knownQueue(state)
  if (!current) return
  const ids = Object.keys(current.reserved)
  for (const id of ids) await recoverRuns(options.directory, id)
  await refreshPublications({ ...options, ids, force: true })
}

export function queueStatus(options, {
  allowMissing = false, includeRunConflict = false, allowUnreadableReservations = false,
} = {}) {
  const store = stores(options.directory).state
  const state = allowMissing ? store.read() : knownQueue(store)
  return state ? rows(options, state, undefined, { includeRunConflict, allowUnreadableReservations }) : []
}

export async function acceptQueue({ directory, root }, id, sha) {
  const { state } = stores(directory)
  return state.withOwner(() => {
    const current = knownQueue(state)
    const entry = current.manifest.tasks.find(task => task.id === id)
    const reservation = entry && current.reserved[entry.runId]
    const run = reservation && runState(directory, entry.runId).read()
    if (!reservation || phase(directory, entry, reservation, run) !== 'review') {
      throw new Error('La tarea no está disponible para aceptar: ' + id)
    }
    if (run.task.delivery) throw new Error('La entrega requiere un merge verificado del PR')
    const base = commit(root, entryBase(current, entry.runId))
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || commit(root, sha) !== sha ||
        !includesCommit(root, base, sha) || includesCommit(root, reservation.base, sha)) {
      throw new Error('El commit debe ser nuevo para la ejecución y estar en la base seleccionada')
    }
    if (!matchesReview(root, sha, reservation, run)) {
      throw new Error('El commit debe coincidir con el árbol revisado y tener la base reservada como único padre')
    }
    if (current.accepted[entry.runId] === sha) return
    current.accepted[entry.runId] = sha
    state.save(current)
    report({ ...entry, status: 'accepted', reason: sha }, directory)
  }, { wait: false })
}

export function readManifest(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}
