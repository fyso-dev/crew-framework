import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

export class ProcessGroupInterrupted extends Error {}

const guard = fileURLToPath(new URL('./process-guard.js', import.meta.url))

export function privateSocket(kind) {
  // Unix socket names are limited to about 100 bytes, including the directory.
  return join(mkdtempSync('/tmp/crew-' + kind + '-', { encoding: 'utf8' }), 'socket')
}

export function removeSocket(socket) {
  if (/^\/tmp\/crew-(?:owner|group)-[a-zA-Z0-9]{6}\/socket$/.test(socket)) {
    rmSync(dirname(socket), { recursive: true, force: true })
  }
}

export async function touchSocket(socket) {
  // Linux resets a connection that was waiting when the listener closed. The next probe finds
  // the socket gone, or another live owner. A reset alone never counts as gone.
  for (let retries = 5; ; retries--) {
    try {
      return await probeSocket(socket)
    } catch (error) {
      if (error.code !== 'ECONNRESET' || !retries) throw error
      await delay(20)
    }
  }
}

function probeSocket(socket) {
  return new Promise((resolve, reject) => {
    const connection = createConnection(socket)
    connection.setTimeout(1000, () => {
      connection.destroy()
      reject(new Error('No se pudo comprobar el estado del proceso supervisor'))
    })
    connection.once('connect', () => {
      connection.destroy()
      resolve(true)
    })
    connection.once('error', error => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) resolve(false)
      else reject(error)
    })
  })
}

/** Whether one of these process groups has a member that can still run: a zombie cannot. It throws when unreadable. */
export function liveGroups(groups) {
  if (!groups.length) return false
  const table = execFileSync('/bin/ps', ['-ax', '-o', 'pgid=,stat='], { encoding: 'utf8', timeout: 1000 })
  const rows = table.trim().split('\n').map(row => /^(\d+)\s+(\S+)$/.exec(row.trim()))
  if (rows.some(row => !row)) throw new Error('No se pudo verificar la salida del grupo anterior')
  return rows.some(([, group, status]) => groups.includes(Number(group)) && !status.startsWith('Z'))
}

// Only inspects: whether the processes of a recorded group may still be running.
export async function groupAlive(group) {
  const { socket, pid, launcher } = typeof group === 'string' ? { socket: group } : group
  return await touchSocket(socket) || liveGroups([pid, launcher].filter(Number.isSafeInteger))
}

export async function stopOrphan(group) {
  const { socket, pid, launcher } = typeof group === 'string' ? { socket: group } : group
  if (!/^\/tmp\/crew-group-[a-zA-Z0-9]{6}\/socket$/.test(socket)) {
    throw new Error('El identificador del proceso de la ejecución es inválido')
  }
  const groups = [pid, launcher].filter(value => value !== undefined)
  if (groups.some(value => !Number.isSafeInteger(value) || value <= 1)) {
    throw new Error('El identificador del proceso de la ejecución es inválido')
  }
  for (let attempts = 0; attempts < 20; attempts++) {
    // These persisted group IDs are only used to inspect the process table.
    if (!await touchSocket(socket) && !liveGroups(groups)) {
      removeSocket(socket)
      return
    }
    await delay(50)
  }
  throw new Error('El proceso anterior sigue activo')
}

export function spawnGroup(command, args, { cwd, env, withStdin = false, withStderr = false, control, reservation } = {}) {
  control?.signal.throwIfAborted()
  if (reservation && !control) throw new Error('Falta el supervisor del despacho del worker')
  const socket = privateSocket('group')
  try {
    control?.setGroup(socket)
  } catch (error) {
    removeSocket(socket)
    throw error
  }
  const proof = reservation && randomUUID()
  const child = spawn(process.execPath, [guard, socket], {
    cwd, env, detached: true,
    stdio: [withStdin ? 'pipe' : 'ignore', 'pipe', withStderr ? 'pipe' : 'ignore', 'ipc', reservation ? 'pipe' : 'ignore'],
  })
  const group = { socket, pid: child.pid }
  // The guard forwards the child end of this anonymous channel to its launcher.
  const handoff = child.stdio[4]
  handoff?.once('error', () => stop())
  handoff?.end(JSON.stringify({ supervisor: process.pid, guard: child.pid, proof }), () => handoff.destroy())
  let outcome
  let dispatchError
  let closePipes
  const dispatchReady = reservation && Promise.withResolvers()
  function finish(action) {
    if (child.connected) child.send({ action }, () => {})
    closePipes ??= setTimeout(() => {
      child.stdout.destroy()
      child.stderr?.destroy()
    }, 1000)
  }
  const stop = () => finish('stop')
  const completion = new Promise((resolve, reject) => {
    child.once('error', error => { outcome = { error: error.code } })
    child.once('exit', () => {
      handoff?.destroy()
      finish('stop')
    })
    child.on('message', message => {
      if (message.ready) {
        try {
          if (!child.connected || control?.signal.aborted) return
          control?.setGroup({ ...group })
          child.send({ command, args, withStdin, withStderr, reservation: reservation?.receipt, proof }, error => {
            if (error) stop()
          })
        } catch (error) {
          dispatchError = error
          stop()
        }
      } else if (message.launcher) {
        try {
          if (!Number.isSafeInteger(message.launcher) || message.launcher <= 1 || group.launcher !== undefined) {
            throw new Error('El identificador del lanzador es inválido')
          }
          group.launcher = message.launcher
          // Recovery must be able to inspect both groups before the guard
          // can authorize a spawn, even if neither IPC endpoint survives.
          control.setGroup({ ...group })
          if (child.connected && !control?.signal.aborted) {
            child.send({ action: 'authorize' }, error => {
              if (error) stop()
            })
          }
        } catch (error) {
          dispatchError = error
          stop()
        }
      } else if (message.dispatched) {
        try {
          reservation.onDispatch()
        } catch (error) {
          dispatchError = error
          stop()
        } finally {
          dispatchReady.resolve()
        }
      } else {
        outcome = message
        finish('finish')
      }
    })
    child.once('close', async (code, signal) => {
      dispatchReady?.resolve()
      control?.signal.removeEventListener('abort', stop)
      clearTimeout(closePipes)
      try {
        await stopOrphan(group)
        control?.setGroup(null)
        if (dispatchError) throw dispatchError
        if (outcome?.interrupted) throw new ProcessGroupInterrupted(outcome.error)
        if (!outcome && group.launcher !== undefined) {
          throw new ProcessGroupInterrupted('Se interrumpió el guard del worker')
        }
        resolve(outcome ?? { code, signal })
      } catch (error) {
        reject(error)
      }
    })
  })
  control?.signal.addEventListener('abort', stop, { once: true })
  return { child, completion, stop, dispatchReady: dispatchReady?.promise }
}
