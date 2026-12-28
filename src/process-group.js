import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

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

export function touchSocket(socket) {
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

export async function stopOrphan(socket) {
  if (!/^\/tmp\/crew-group-[a-zA-Z0-9]{6}\/socket$/.test(socket)) {
    throw new Error('El identificador del proceso de la ejecución es inválido')
  }
  for (let attempts = 0; attempts < 20; attempts++) {
    if (!await touchSocket(socket)) {
      removeSocket(socket)
      return
    }
    await delay(50)
  }
  throw new Error('El proceso anterior sigue activo')
}

export function spawnGroup(command, args, { cwd, env, withStdin = false, withStderr = false, control } = {}) {
  control?.signal.throwIfAborted()
  const socket = privateSocket('group')
  try {
    control?.setGroup(socket)
  } catch (error) {
    removeSocket(socket)
    throw error
  }
  const child = spawn(process.execPath, [guard, socket], {
    cwd, env, detached: true,
    stdio: [withStdin ? 'pipe' : 'ignore', 'pipe', withStderr ? 'pipe' : 'ignore', 'ipc'],
  })
  let outcome
  let closePipes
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
    child.on('message', message => {
      if (message.ready) {
        if (child.connected) child.send({ command, args, withStdin, withStderr }, error => {
          if (error) stop()
        })
      } else {
        outcome = message
        finish('finish')
      }
    })
    child.once('close', (code, signal) => {
      control?.signal.removeEventListener('abort', stop)
      clearTimeout(closePipes)
      try {
        control?.setGroup(null)
        removeSocket(socket)
        resolve(outcome ?? { code, signal })
      } catch (error) {
        reject(error)
      }
    })
  })
  control?.signal.addEventListener('abort', stop, { once: true })
  return { child, completion, stop }
}
