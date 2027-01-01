import { execFileSync, spawn } from 'node:child_process'
import { closeSync } from 'node:fs'
import { createServer, Socket } from 'node:net'
import { authorizeWorkerLaunch, dispatchWorker, recordWorkerSpawnFailure } from './run-state.js'

function send(message) {
  if (process.connected) process.send(message, () => {})
}

function onShutdown(stop) {
  process.on('disconnect', stop)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  if (!process.connected) stop()
}

function launchProvider({ command, args, withStdin, withStderr, reservation }) {
  function spawnFailed(error) {
    if (reservation) {
      try {
        recordWorkerSpawnFailure(reservation)
      } catch {
        send({ error: 'No se pudo registrar el fallo de despacho del worker' })
        return
      }
    }
    send({ error: error.code })
  }
  let child
  try {
    child = spawn(command, args, {
      stdio: [withStdin ? 'inherit' : 'ignore', 'inherit', withStderr ? 'inherit' : 'ignore'],
    })
  } catch (error) {
    if (error.syscall !== 'spawn') throw error
    spawnFailed(error)
    return
  }
  child.on('error', error => {
    if (child.pid === undefined) spawnFailed(error)
    else send({ error: error.code })
  })
  child.on('exit', (code, signal) => send({ code, signal }))
  if (reservation && child.pid !== undefined) {
    try {
      dispatchWorker(reservation)
      send({ dispatched: true })
    } catch {
      send({ error: 'No se pudo registrar el despacho del worker' })
    }
  }
}

function sweepLauncherGroup(group, complete) {
  // Node has reaped our child. A process with its PID now is a replacement.
  let rows
  try {
    const table = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,pgid=,stat='], {
      encoding: 'utf8', timeout: 1000,
    })
    rows = table.trim().split('\n').map(row => /^(\d+)\s+(\d+)\s+(\S+)$/.exec(row.trim()))
    if (rows.some(row => !row) || !rows.some(([, pid]) => Number(pid) === process.pid)) {
      throw new Error('No se pudo identificar el grupo del lanzador')
    }
  } catch {
    // Keep the recovery socket open and only one table check pending.
    setTimeout(() => sweepLauncherGroup(group, complete), 50)
    return
  }
  const replaced = rows.some(([, pid]) => Number(pid) === group)
  const live = rows.some(([, , pgid, status]) => Number(pgid) === group && !status.startsWith('Z'))
  if (!replaced && live) {
    try {
      process.kill(-group, 'SIGKILL')
    } catch (error) {
      if (error.code !== 'ESRCH') {
        setTimeout(() => sweepLauncherGroup(group, complete), 50)
        return
      }
    }
  }
  complete()
}

function guardGroup(socket, group) {
  let launcher
  let authorize
  let mayHaveProvider = false
  let stopping = false
  function stopGroup() {
    if (stopping) return
    stopping = true
    // Keep the recovery socket alive until the launcher exits and we sweep its group.
    if (launcher) {
      if (launcher.connected) launcher.disconnect()
      return
    }
    process.kill(-group, 'SIGKILL')
  }
  onShutdown(stopGroup)
  const server = createServer(connection => {
    connection.end()
    stopGroup()
  })
  server.on('error', error => send({ error: error.code }))
  server.listen(socket, () => send({ ready: true }))

  let started = false
  process.on('message', request => {
    if (request.action === 'stop' || request.action === 'finish') {
      stopGroup()
      return
    }
    if (request.action === 'authorize') {
      const dispatch = authorize
      authorize = undefined
      if (!stopping) dispatch?.()
      return
    }
    if (started || stopping) return
    started = true
    if (!request.reservation) {
      launchProvider(request)
      return
    }

    // The intermediary has no provider arguments until the receipt is updated.
    // After authorization, only a confirmed spawn or spawn failure resolves it.
    try {
      launcher = spawn(process.execPath, [process.argv[1], '--launch', String(group)], {
        detached: true,
        stdio: ['inherit', 'inherit', 'inherit', 'ipc', 4],
      })
    } catch (error) {
      send({ error: error.code ?? 'No se pudo iniciar el lanzador del worker' })
      return
    } finally {
      try { closeSync(4) } catch (error) {
        if (error.code !== 'EBADF') throw error
      }
    }
    launcher.on('error', error => send({ error: error.code }))
    const launcherGroup = launcher.pid
    if (launcherGroup === undefined) {
      launcher = undefined
      return
    }
    launcher.once('exit', () => {
      // Keep the child handle until cleanup completes so stopGroup keeps
      // serving the recovery socket while the process table is unavailable.
      const complete = () => {
        launcher = undefined
        if (stopping) process.kill(-group, 'SIGKILL')
        else send({ interrupted: true, error: 'Se interrumpió el lanzador del worker' })
      }
      if (mayHaveProvider) sweepLauncherGroup(launcherGroup, complete)
      else complete()
    })
    launcher.send({ proof: request.proof }, error => {
      if (error) stopGroup()
    })
    launcher.once('message', message => {
      if (message?.ready !== true || stopping || !launcher?.connected) return
      launcher.on('message', result => send(result))
      authorize = () => {
        if (!launcher?.connected) return
        try {
          authorizeWorkerLaunch(request.reservation)
          mayHaveProvider = true
          launcher.send(request, error => {
            if (error) send({ error: 'No se pudo autorizar el lanzamiento del worker' })
          })
        } catch {
          send({ error: 'No se pudo registrar la autorización del worker' })
        }
      }
      send({ launcher: launcher.pid })
    })
  })
}

function ownGroup(parent) {
  const pid = process.pid
  if (!Number.isSafeInteger(pid) || pid <= 1 ||
      !Number.isSafeInteger(parent) || parent <= 1 || parent === pid ||
      process.connected !== true || typeof process.send !== 'function' || process.ppid !== parent) return
  try {
    const row = execFileSync('/bin/ps', ['-o', 'pid=,ppid=,pgid=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 1000,
    }).trim().split(/\s+/)
    if (row.length === 3 && row[0] === String(pid) && row[1] === String(parent) &&
        row[2] === String(pid) && process.connected === true && process.ppid === parent) return pid
  } catch {
    // Without kernel process-group evidence there is no safe cleanup target.
  }
}

function rejectStartup() {
  process.exitCode = 1
  if (process.connected && typeof process.disconnect === 'function') process.disconnect()
}

function guardSupervisor(parent) {
  try {
    const row = execFileSync('/bin/ps', ['-ww', '-o', 'pid=,ppid=,pgid=,command=', '-p', String(parent)], {
      encoding: 'utf8', timeout: 1000,
    }).trim()
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(row)
    const command = process.execPath + ' ' + process.argv[1] + ' '
    if (match?.[1] !== String(parent) || match[3] !== String(parent) || !match[4].startsWith(command)) return
    const socket = match[4].slice(command.length)
    const supervisor = Number(match[2])
    if (/^\/tmp\/crew-group-[a-zA-Z0-9]{6}\/socket$/.test(socket) &&
        Number.isSafeInteger(supervisor) && supervisor > 1 && supervisor !== parent &&
        supervisor !== process.pid) return supervisor
  } catch {
    // No independently observed guard.
  }
}

function authenticateGuard(parent, group) {
  const supervisor = guardSupervisor(parent)
  if (!supervisor) return rejectStartup()
  const timer = setTimeout(rejectStartup, 1000)
  process.once('message', ({ proof } = {}) => {
    clearTimeout(timer)
    if (typeof proof !== 'string' || !/^[a-f0-9-]{36}$/.test(proof)) return rejectStartup()
    let handoff
    try {
      handoff = new Socket({ fd: 4, readable: true, writable: false })
    } catch {
      return rejectStartup()
    }
    let payload = ''
    handoff.setEncoding('utf8')
    handoff.setTimeout(1000, () => handoff.destroy())
    handoff.on('data', chunk => {
      payload += chunk
      if (payload.length > 256) handoff.destroy()
    })
    handoff.on('error', () => handoff.destroy())
    handoff.once('end', () => handoff.destroy())
    handoff.once('close', () => {
      let identity
      try { identity = JSON.parse(payload) } catch { /* An invalid payload leaves no identity, rejected below. */ }
      if (!handoff.readableEnded || identity?.supervisor !== supervisor ||
          identity.guard !== parent || identity.proof !== proof ||
          !process.connected || process.ppid !== parent || guardSupervisor(parent) !== supervisor) {
        return rejectStartup()
      }
      runLauncher(parent, group, proof)
    })
  })
}

function runLauncher(parent, group, proof) {
  onShutdown(() => process.kill(-group, 'SIGKILL'))
  process.once('message', request => {
    if (process.connected && process.ppid === parent && request?.proof === proof) launchProvider(request)
    else rejectStartup()
  })
  send({ ready: true })
}

const mode = process.argv[2]
if (mode === '--launch') {
  const parentArg = process.argv[3]
  const parent = Number(parentArg)
  const group = String(parent) === parentArg ? ownGroup(parent) : undefined
  if (group === undefined) rejectStartup()
  else authenticateGuard(parent, group)
} else if (/^\/tmp\/crew-group-[a-zA-Z0-9]{6}\/socket$/.test(mode)) {
  const group = ownGroup(process.ppid)
  if (group === undefined) rejectStartup()
  else guardGroup(mode, group)
} else rejectStartup()
