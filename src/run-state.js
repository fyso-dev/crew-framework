import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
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
  const pausePath = attempt => join(root, 'pause-' + attempt + '.json')
  return {
    read: () => read(statePath),
    save(state) {
      const expected = launch.getStore()
      if (expected?.directory === directory && expected.id === id && state.workspace?.base !== expected.base) {
        throw new Error('HEAD cambió antes de reservar la ejecución')
      }
      write(statePath, state)
    },
    isPauseRequested: attempt => existsSync(pausePath(attempt)),
    requestPause: attempt => write(pausePath(attempt), { attempt }),
    steer: instruction => write(join(root, 'steer-' + Date.now() + '-' + randomUUID() + '.json'), { instruction }),
    instructions: () => readdirSync(root).filter(name => /^steer-.*\.json$/.test(name)).sort()
      .map(name => read(join(root, name)).instruction),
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
