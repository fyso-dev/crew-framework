import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveTask } from './engine.js'
import { continueRun, hasEvents, latestPhase } from './events.js'
import { BusyError, runState, validateId, withRunBase } from './run-state.js'
import { recoverRuns, startRun } from './supervisor.js'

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
    const runId = 'queue-' + createHash('sha256').update(JSON.stringify([id, revision])).digest('hex').slice(0, 40)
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

function commit(root, ref) {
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

export function queueDirectory(directory) {
  return join(directory, '..', 'crew-queue')
}

function stores(directory) {
  const queue = queueDirectory(directory)
  return { state: runState(queue, 'state'), runner: runState(queue, 'runner') }
}

function phase(directory, entry, reservation, run) {
  if (!run) {
    const recorded = latestPhase(directory, entry.runId)
    return recorded === 'failed' ? 'failed' : undefined
  }
  const { architecture, ...task } = run.task
  if (reservation && (run.workspace.base !== reservation.base ||
      !isDeepStrictEqual(task, resolveTask(entry.task)))) return 'intervention'
  return run.phase
}

function matchesReview(root, sha, reservation, run) {
  const candidate = run.outcome?.candidate
  if (run.outcome?.type !== 'review' || !candidate?.tree || candidate.base !== reservation.base) return false
  const raw = execFileSync('git', ['--no-replace-objects', 'cat-file', 'commit', sha], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  const headers = raw.split('\n\n', 1)[0].split('\n')
  const parents = headers.filter(line => line.startsWith('parent '))
  return headers[0] === 'tree ' + candidate.tree &&
    parents.length === 1 && parents[0] === 'parent ' + candidate.base
}

function rows({ directory, root }, state, base) {
  const accepted = new Map()
  const { tasks } = state.manifest
  const phases = new Map()
  for (const entry of tasks) {
    const { id, runId } = entry
    const reservation = state.reserved[runId]
    const run = runState(directory, runId).read()
    const runPhase = phase(directory, entry, reservation, run)
    phases.set(id, runPhase)
    const sha = state.accepted[runId]
    if (sha && reservation && runPhase === 'review' && includesCommit(root, base, sha) &&
        matchesReview(root, sha, reservation, run)) accepted.set(id, sha)
  }
  return tasks.map(entry => {
    const { id, revision, runId, dependsOn } = entry
    const missing = dependsOn.filter(dependency => !accepted.has(dependency))
    const runPhase = phases.get(id)
    let status = runPhase ?? 'ready'
    let reason = ''
    if (!state.reserved[runId] && (runPhase || hasEvents(directory, runId))) {
      status = 'intervention'
      reason = 'El ID de ejecución ya existe fuera de la cola'
    } else if (accepted.has(id)) {
      status = 'accepted'
      reason = accepted.get(id)
    } else if (runPhase === 'intervention') {
      reason = 'La ejecución no coincide con la reserva'
    } else if (runPhase === 'review') {
      reason = state.accepted[runId]
        ? 'El commit registrado ya no está en la base o no coincide con el candidato revisado'
        : 'Requiere crew queue accept'
    } else if (!runPhase && hasEvents(directory, runId)) {
      status = 'intervention'
      reason = 'Reserva sin estado de ejecución. Inspeccioná la ejecución antes de continuar.'
    } else if (!runPhase && missing.length) {
      status = 'blocked'
      reason = 'Dependencias pendientes en la base: ' + missing.join(', ')
    }
    return { id, revision, runId, status, reason }
  })
}

function report(row, directory) {
  const message = row.id + '@' + row.revision + ' · ' + row.status + (row.reason ? ' · ' + row.reason : '')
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

export async function runQueue(options, manifest, { once = false } = {}) {
  const { directory, root, agent } = options
  const { state, runner } = stores(directory)
  const contract = validateManifest(manifest)
  return runner.withOwner(async () => {
    const reported = new Map()
    const tick = () => state.withOwner(async () => {
      const current = state.read() ?? { manifest: null, definitions: {}, reserved: {}, accepted: {} }
      if (current.manifest?.base !== contract.base) current.base = selectBase(root, contract.base)
      const base = commit(root, current.base)
      if (!isDeepStrictEqual(current.manifest, contract)) {
        const revisions = new Map(contract.tasks.map(entry => [entry.id, entry.revision]))
        for (const entry of contract.tasks) {
          const definition = {
            task: entry.task,
            dependencies: entry.dependsOn.map(id => [id, revisions.get(id)]),
          }
          const previous = current.definitions[entry.runId]
          if (previous && !isDeepStrictEqual(previous, definition)) {
            throw new Error('El contrato cambió. Actualizá la revisión de ' + entry.id)
          }
          current.definitions[entry.runId] = definition
        }
        current.manifest = contract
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
      const next = snapshot.find(row => row.status === 'ready')
      if (!next) return false
      if (commit(root, 'HEAD') !== base) throw new Error('HEAD debe coincidir con la base seleccionada')
      const entry = contract.tasks.find(candidate => candidate.runId === next.runId)
      current.reserved[entry.runId] = { base }
      state.save(current)
      report({ ...next, status: 'reserved', reason: base }, directory)
      await withRunBase(directory, entry.runId, base, () => startRun({ directory, root, task: entry.task, agent }))
      return true
    }, { wait: false })

    while (true) {
      try {
        const launched = await tick()
        if (!launched && once) return
        if (launched) continue
      } catch (error) {
        if (!(error instanceof BusyError) || once) throw error
      }
      await delay(250)
    }
  }, { wait: false })
}

export function queueStatus(options, {allowEmpty = false} = {}) {
  const store = stores(options.directory).state
  const state = allowEmpty ? store.read() : knownQueue(store)
  if (!state) return []
  return rows(options, state, commit(options.root, state.base))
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
    const base = commit(root, current.base)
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
    report({ id, revision: entry.revision, runId: entry.runId, status: 'accepted', reason: sha }, directory)
  }, { wait: false })
}

export function readManifest(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}
