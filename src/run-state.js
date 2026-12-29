import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { privateSocket, removeSocket, touchSocket } from './process-group.js'

export function validateId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw new Error('ID de tarea inválido')
  }
}

function read(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

function write(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

function reservationStatus({ path, record }, stored = read(path)) {
  for (const status of ['prepared', 'launching', 'dispatched', 'spawn-failed']) {
    if (isDeepStrictEqual(stored, { ...record, status })) return status
  }
  throw new Error('La reserva del worker falta o es inválida')
}

function transitionWorker(reservation, expected, status) {
  if (reservationStatus(reservation) !== expected) {
    throw new Error('La reserva del worker no está en el estado esperado')
  }
  write(reservation.path, { ...reservation.record, status })
}

export function authorizeWorkerLaunch(reservation) {
  transitionWorker(reservation, 'prepared', 'launching')
}

export function dispatchWorker(reservation) {
  transitionWorker(reservation, 'launching', 'dispatched')
}

export function recordWorkerSpawnFailure(reservation) {
  transitionWorker(reservation, 'launching', 'spawn-failed')
}

export class BusyError extends Error {
  constructor() {
    super('La ejecución sigue activa. Ya hay otro proceso supervisándola.')
  }
}

const launch = new AsyncLocalStorage()

// The supervisor plans from HEAD. Check its actual base before its first
// durable write, so a concurrent checkout cannot bypass the queue gate.
export function withRunBase(directory, id, base, task) {
  return launch.run({ directory, id, base }, task)
}

export function runState(directory, id) {
  validateId(id)
  const root = join(directory, id)
  const statePath = join(root, 'state.json')
  const initialPlanPath = join(root, 'initial-plan.json')
  const pausePath = attempt => join(root, 'pause-' + attempt + '.json')
  function reservation(attempt, supervisorAttempt, token) {
    if (!Number.isSafeInteger(attempt) || attempt < 1 ||
        !Number.isSafeInteger(supervisorAttempt) || supervisorAttempt < 1 ||
        typeof token !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token)) {
      throw new Error('El identificador de la reserva del worker es inválido')
    }
    return {
      path: join(root, 'worker-' + token + '.json'),
      record: { version: 1, id, attempt, supervisorAttempt, token },
    }
  }
  return {
    read: () => read(statePath),
    reserveWorker(attempt, supervisorAttempt, steering) {
      const receipt = reservation(attempt, supervisorAttempt, randomUUID())
      receipt.record.steering = steering
      write(receipt.path, { ...receipt.record, status: 'prepared' })
      return receipt
    },
    workerStatus(attempt, supervisorAttempt, token) {
      try {
        const receipt = reservation(attempt, supervisorAttempt, token)
        const stored = read(receipt.path)
        const { steering } = stored ?? {}
        if (steering !== undefined) receipt.record.steering = steering
        return { status: reservationStatus(receipt, stored), steering }
      } catch (error) {
        throw new Error('No se pudo verificar la reserva del worker.', { cause: error })
      }
    },
    readInitialPlan() {
      try {
        return read(initialPlanPath)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        return null
      }
    },
    save(state, { initial = false } = {}) {
      const expected = launch.getStore()
      if (expected?.directory === directory && expected.id === id && state.workspace?.base !== expected.base) {
        throw new Error('HEAD cambió antes de reservar la ejecución')
      }
      // Under the run owner, write independent authorization before exposing
      // the initial state. A retry without state supersedes any orphan record.
      if (initial) {
        const { task, workspace } = state
        write(initialPlanPath, { task, workspace })
      }
      write(statePath, state)
    },
    isPauseRequested: attempt => existsSync(pausePath(attempt)),
    requestPause: attempt => write(pausePath(attempt), { attempt }),
    steer: instruction => write(join(root, 'steer-' + Date.now() + '-' + randomUUID() + '.json'), { instruction }),
    steeringEntries(names = readdirSync(root).filter(name => /^steer-.*\.json$/.test(name)).sort()) {
      return names.map(name => {
        if (typeof name !== 'string' || !/^steer-[^/\\]*\.json$/.test(name)) {
          throw new Error('Nombre inválido de indicación del operador')
        }
        return { name, instruction: read(join(root, name))?.instruction }
      })
    },
    async withOwner(task, { wait = true } = {}) {
      mkdirSync(root, { recursive: true, mode: 0o700 })
      const socket = privateSocket('owner')
      const server = createServer(connection => connection.end())
      const claim = join(root, 'owner-' + randomUUID() + '.json')
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(socket, resolve)
        })
        // A published claim remains present for the whole ownership interval.
        // In a simultaneous race the lower name waits for the other to yield.
        write(claim, { socket })
        for (let round = 0; ; round++) {
          const live = []
          for (const name of readdirSync(root)) {
            const other = join(root, name)
            if (other === claim || !/^owner-.*\.json$/.test(name)) continue
            const lease = read(other)
            if (!lease) continue
            if (await touchSocket(lease.socket)) live.push(other)
            else {
              removeSocket(lease.socket)
              rmSync(other, { force: true })
            }
          }
          if (!live.length) break
          if (!wait || round === 10 || live.some(other => other < claim)) throw new BusyError()
          await delay(30)
        }
        return await task()
      } finally {
        rmSync(claim, { force: true })
        server.close()
        removeSocket(socket)
      }
    },
  }
}
