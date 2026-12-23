import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {lstat,realpath,unlink} from 'node:fs/promises'
import {createServer} from 'node:net'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {daguKind,usePrivateDagu} from './dagu-external.mjs'
import {daguHome,requireDaguDirectory} from './dagu-local.mjs'
import {area,writeJson} from './operator.mjs'
import {acquireLock} from './task-locks.mjs'

const missing = error => {
  if (error.code !== 'ENOENT') throw error
  return null
}

async function probe(port,headers,signal) {
  const url = 'http://127.0.0.1:'+port+'/api/v1/dag-runs?limit=1'
  const timeout = AbortSignal.timeout(500)
  const response = await fetch(url,{headers,redirect:'manual',signal:AbortSignal.any([signal,timeout])})
  await response.body?.cancel()
  return response.status
}

async function authenticated(port,password,running,signal) {
  const authorization = 'Basic '+Buffer.from('crew:'+password).toString('base64')
  return await probe(port,undefined,signal) === 401 && running() && await probe(port,{authorization},signal) === 200
}

async function availablePort(signal) {
  const socket = createServer()
  socket.listen({port:0,host:'127.0.0.1',signal})
  await once(socket,'listening',{signal})
  const {port} = socket.address()
  await new Promise((resolve,reject) => socket.close(error => error ? reject(error) : resolve()))
  return port
}

const occupied = message => Object.assign(Error(message),{code:'dagu_owned'})

export async function startDagu(workspace,args) {
  let port = 55127
  if (args.length === 1 && args[0] === '--use-private') {
    usePrivateDagu(join(await realpath(workspace),'.crew'))
    console.log('This project uses the private Dagu service again. Open external runs wait until the external one returns.')
    return 0
  }
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--port' || !/^[1-9][0-9]{0,4}$/.test(args[1]) || Number(args[1]) > 65535)
      throw Error('Usage: crew dagu [--state-root <path>] [--port <1-65535> | --use-private]')
    port = Number(args[1])
  }

  if (daguKind(join(await realpath(workspace),'.crew')) === 'external')
    throw Error('This project uses an external Dagu (CREW_DAGU_URL). Crew does not start or stop it. ' +
      'After its server stops, "crew dagu --use-private" returns to the private service.')

  const controller = new AbortController()
  const interrupt = () => controller.abort('SIGINT')
  const terminate = () => controller.abort('SIGTERM')
  process.on('SIGINT',interrupt)
  process.on('SIGTERM',terminate)
  try {
    return await runService(workspace,{port,signal:controller.signal,
      ready:port => console.log('Dagu ready on 127.0.0.1:'+port)})
  } finally {
    process.removeListener('SIGINT',interrupt)
    process.removeListener('SIGTERM',terminate)
  }
}

async function runService(workspace,{port,signal,ready}) {
  if (signal.aborted) return 0

  const state = join(await realpath(workspace),'.crew')
  const home = await daguHome(state,true)
  await requireDaguDirectory(area(state),0o022,true)
  const lock = await acquireLock(state,'dagu-service')
  if (!lock) throw occupied('Dagu already has a service for this project')

  const connection = join(home,'connection.json')
  let nativeLock,child,closed,killTimer,stopping,closedResult,published
  function stop(signal = 'SIGTERM') {
    if (!child || closedResult || stopping) return
    stopping = signal
    child.kill(signal)
    killTimer = setTimeout(() => child.kill('SIGKILL'),5000)
  }
  const abort = () => stop(signal.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM')
  try {
    nativeLock = await acquireLock(state,'dagu-native')
    if (!nativeLock) throw occupied('Dagu already has a process for this project')
    if (signal.aborted) return 0
    port ??= await availablePort(signal)
    if (await probe(port,undefined,signal).catch(() => false)) throw Error('Dagu loopback port is already in use')
    if (signal.aborted) return 0
    const existing = await lstat(connection).catch(missing)
    if (existing) {
      if (!existing.isFile() || existing.nlink !== 1 || existing.uid !== process.getuid() || (existing.mode & 0o7777) !== 0o600)
        throw Error('Unsafe Dagu connection file')
      await unlink(connection)
    }
    const password = randomBytes(32).toString('hex')
    if (signal.aborted) return 0
    child = spawn('dagu',['start-all','--host','127.0.0.1','--port',String(port)],{
      cwd:home, stdio:'ignore',
      env:{
        PATH:process.env.PATH, HOME:home, DAGU_HOME:home,
        DAGU_AUTH_MODE:'basic', DAGU_AUTH_BASIC_USERNAME:'crew', DAGU_AUTH_BASIC_PASSWORD:password,
        DAGU_SCHEDULER_PORT:'0', DAGU_COORDINATOR_ENABLED:'false', DAGU_CHECK_UPDATES:'false',
      },
    })
    signal.addEventListener('abort',abort,{once:true})
    let spawnError
    child.once('error',error => { spawnError = error })
    closed = new Promise(resolve => child.once('close',(code,signal) => {
      closedResult = {code,signal}
      resolve(closedResult)
    }))
    if (child.pid && !(await nativeLock.set(child.pid))) throw Error('Could not reserve the Dagu process')
    const deadline = Date.now()+15000
    const running = () => !stopping && !closedResult && child.exitCode === null && child.signalCode === null
    while (running() && Date.now() < deadline) {
      if (await authenticated(port,password,running,signal).catch(() => false)) {
        if (stopping || closedResult) break
        await writeJson(connection,{port,password})
        published = true
        if (stopping || closedResult) break
        ready?.(port)
        break
      }
      await delay(100)
    }
    if (stopping) return 0
    if (spawnError?.code === 'ENOENT')
      throw Object.assign(Error('Dagu binary not found on PATH'),{code:'dagu_missing'})
    if (!published || closedResult) throw Error('Dagu did not start an authenticated loopback API')
    await closed
    if (!stopping) throw Error('Dagu exited before Crew stopped it')
    return 0
  } finally {
    try {
      if (published) await unlink(connection).catch(missing)
    } finally {
      stop()
      try { await closed } finally {
        clearTimeout(killTimer)
        signal.removeEventListener('abort',abort)
        try { await nativeLock?.release() } finally { await lock.release() }
      }
    }
  }
}

const automaticServices = new Map()
let terminating = false
const signalHandlers = {
  SIGINT:() => shutdownAutomatic('SIGINT'),
  SIGTERM:() => shutdownAutomatic('SIGTERM'),
}

function watchAutomatic(method) {
  for (const [signal,handler] of Object.entries(signalHandlers)) process[method](signal,handler)
}

async function shutdownAutomatic(signal) {
  if (terminating) return
  terminating = true
  for (const controller of automaticServices.keys()) controller.abort(signal)
  await Promise.allSettled([...automaticServices.values()])
  watchAutomatic('removeListener')
  process.kill(process.pid,signal)
}

// The scheduler owns this background service only while its controller is active.
export function projectDagu(workspace) {
  let startup,controller,lastFailure,nextStart = 0
  return {
    ensure() {
      if (terminating || startup || Date.now() < nextStart || daguKind(join(workspace,'.crew')) === 'external') return
      controller = new AbortController()
      const owner = controller
      const {signal} = owner
      if (!automaticServices.size) watchAutomatic('on')
      startup = runService(workspace,{signal,ready:() => { lastFailure = undefined }}).catch(error => {
        if (signal.aborted || error.code === 'dagu_owned') return
        const missing = error.code === 'dagu_missing'
        const message = missing ? 'Crew: Dagu binary not found on PATH.' :
          'Crew: automatic Dagu unavailable. Check project state and loopback access.'
        if (lastFailure !== message) console.error(message)
        lastFailure = message
      }).finally(() => {
        nextStart = Date.now()+60000
        startup = undefined
        automaticServices.delete(owner)
        if (!automaticServices.size && !terminating) watchAutomatic('removeListener')
      })
      automaticServices.set(owner,startup)
    },
    async stop() {
      controller?.abort()
      await startup
      nextStart = 0
      lastFailure = undefined
    },
  }
}
