import { execFile, fork, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const run = promisify(execFile)
export const account = 'crew-lab'
export const forgeError = message => { throw new Error('Forja local: ' + message) }
const nonce = () => randomBytes(32).toString('hex')
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const moduleFile = fileURLToPath(import.meta.url)

function appConfig(port, socket, marker) {
  return `APP_NAME = ${marker}
RUN_MODE = prod

[server]
PROTOCOL = http+unix
DOMAIN = 127.0.0.1
HTTP_ADDR = ${socket}
UNIX_SOCKET_PERMISSION = 0600
HTTP_PORT = ${port}
ROOT_URL = http://127.0.0.1:${port}/
OFFLINE_MODE = true
DISABLE_SSH = true
START_SSH_SERVER = false
APP_DATA_PATH = data

[database]
DB_TYPE = sqlite3
PATH = data/gitea.db

[repository]
ROOT = repositories
DEFAULT_BRANCH = main

[security]
INSTALL_LOCK = true
DISABLE_GIT_HOOKS = true

[service]
DISABLE_REGISTRATION = true
REQUIRE_SIGNIN_VIEW = false
ENABLE_NOTIFY_MAIL = false

[openid]
ENABLE_OPENID_SIGNIN = false
ENABLE_OPENID_SIGNUP = false

[picture]
DISABLE_GRAVATAR = true
ENABLE_FEDERATED_AVATAR = false

[actions]
ENABLED = false

[mailer]
ENABLED = false

[metrics]
ENABLED = false

[federation]
ENABLED = false

[cron.update_checker]
ENABLED = false

[log]
LEVEL = Error
`
}


export const gitEnvironment = home => ({
  PATH: '/usr/bin:/bin', LANG: 'C', HOME: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
  GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'http', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
})

async function privateDirectory(path) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    forgeError('el directorio de instancia debe ser privado (0700)')
  }
}

async function privateText(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 ||
        info.size > 16 * 1024) forgeError('el registro de instancia no es privado')
    return await file.readFile('utf8')
  } finally { await file.close() }
}

async function readRecord(home) {
  let text
  try { text = await privateText(join(home, 'instance.json')) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const row = JSON.parse(text)
  if (row?.version !== 1 || row.home !== home || !hex(row.identity) || !Number.isSafeInteger(row.pid) || row.pid < 1 ||
      !Number.isSafeInteger(row.port) || row.port < 1024 || row.port > 65535 ||
      typeof row.binary !== 'string' || typeof row.runtime !== 'string' || !/^\/tmp\/crew-gitea-[A-Za-z0-9]{6}$/.test(row.runtime)) {
    forgeError('la identidad de la instancia no se pudo verificar')
  }
  return row
}

async function locked(home, operation) {
  const lock = join(home, 'startup.lock')
  const deadline = Date.now() + 30000
  while (true) {
    try {
      await mkdir(lock, { mode: 0o700 })
      break
    } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error
      await delay(100)
    }
  }
  try { return await operation() } finally { await rmdir(lock) }
}

export async function unixRequest(socketPath, path, { method = 'GET', headers, body, timeout = 30000 } = {}) {
  const response = await new Promise((resolve, reject) => {
    const client = request({ socketPath, path, method, headers, agent: false, signal: AbortSignal.timeout(timeout) }, resolve)
    client.once('error', reject)
    client.end(body)
  })
  const chunks = []
  let bytes = 0
  for await (const chunk of response) {
    bytes += chunk.length
    if (bytes > 4 * 1024 * 1024) forgeError('la respuesta local de Gitea excede el límite')
    chunks.push(chunk)
  }
  return { status: response.statusCode, payload: Buffer.concat(chunks).toString('utf8') }
}

async function control(row, method = 'GET') {
  try { await privateDirectory(row.runtime) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const result = await unixRequest(join(row.runtime, 'control.sock'), '/', {
      method, timeout: 7000, headers: { authorization: 'Bearer ' + row.identity, 'x-crew-home': Buffer.from(row.home).toString('base64') },
    })
    if (result.status !== 200 || result.payload !== row.identity) forgeError('la instancia local no coincide con su registro')
    return row
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return null
    throw error
  }
}

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

function forward(socketPath, incoming, outgoing, host, authorization) {
  const headers = { ...incoming.headers, host }
  delete headers.authorization
  delete headers.cookie
  if (authorization) headers.authorization = authorization
  const upstream = request({ socketPath, path: incoming.url, method: incoming.method, headers, agent: false }, reply => {
    outgoing.writeHead(reply.statusCode, reply.headers)
    reply.pipe(outgoing)
  })
  upstream.once('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502)
    outgoing.end()
  })
  outgoing.once('close', () => upstream.destroy())
  incoming.pipe(upstream)
}

export async function gitRelay(instance, repository) {
  const key = nonce()
  const path = '/' + account + '/' + repository + '.git/'
  const server = createServer((req, res) => {
    const supported = ['git-receive-pack', 'git-upload-pack'].some(service =>
      (req.method === 'GET' && req.url === path + 'info/refs?service=' + service) ||
      (req.method === 'POST' && req.url === path + service))
    if (req.headers.authorization !== 'Bearer ' + key || !supported) {
      res.writeHead(403).end()
      return
    }
    forward(instance.socket, req, res, instance.host, instance.authorization)
  })
  const port = await listen(server)
  return {
    origin: 'http://127.0.0.1:' + port, key,
    close: () => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    }),
  }
}

export async function acquireInstance({ home, binary }) {
  await privateDirectory(home)
  return await locked(home, async () => {
    const saved = await readRecord(home)
    if (saved && saved.binary !== binary) forgeError('el binario no coincide con el de esta instancia')
    let row = saved && await control(saved)
    if (!row) {
      const passwordFile = join(home, 'password')
      if (!saved) {
        const contents = await readdir(home)
        if (contents.some(name => name !== 'startup.lock')) forgeError('el directorio no contiene una instancia de Crew Lab')
        await writeFile(passwordFile, nonce() + '\n', { flag: 'wx', mode: 0o600 })
      } else {
        // A missing control socket must not cause a second process to open the same database.
        try {
          process.kill(saved.pid, 0)
          forgeError('la instancia registrada sigue activa sin control verificable')
        } catch (error) {
          if (error.code !== 'ESRCH') throw error
        }
        // The supervisor may have died before its Gitea child.
        try {
          await unixRequest(join(saved.runtime, 'gitea.sock'), '/user/login', { timeout: 1000 })
          forgeError('Gitea sigue activa sin su supervisor')
        } catch (error) {
          if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
        }
      }
      const runtime = await mkdtemp('/tmp/crew-gitea-')
      const identity = nonce()
      const log = await open(join(home, 'server.log'), constants.O_WRONLY | constants.O_APPEND |
        constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
      const info = await log.stat()
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
        await log.close()
        forgeError('el registro de Gitea no es privado')
      }
      const helper = fork(moduleFile, ['serve'], {
        detached: true, cwd: home, execArgv: [], env: gitEnvironment(home), stdio: ['ignore', log.fd, log.fd, 'ipc'],
      })
      const message = Promise.race([
        once(helper, 'message').then(([value]) => value),
        once(helper, 'exit').then(() => null),
        delay(35000, null, { ref: false }),
      ])
      await log.close()
      try {
        helper.send({ home, binary, runtime, identity, preferred: saved?.port })
        const port = await message
        if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) forgeError('Gitea no inició en loopback')
        row = { version: 1, home, binary, runtime, identity, port, pid: helper.pid }
        const pending = join(home, 'instance-' + identity + '.json')
        await writeFile(pending, JSON.stringify(row) + '\n', { flag: 'wx', mode: 0o600 })
        await rename(pending, join(home, 'instance.json'))
      } catch (error) {
        helper.kill('SIGTERM')
        throw error
      } finally {
        if (helper.connected) helper.disconnect()
        helper.unref()
      }
    }
    const password = (await privateText(join(home, 'password'))).trim()
    if (!hex(password)) forgeError('la cuenta local no se pudo verificar')
    return { socket: join(row.runtime, 'gitea.sock'), host: '127.0.0.1:' + row.port,
      origin: 'http://127.0.0.1:' + row.port, authorization: 'Basic ' + Buffer.from(account + ':' + password).toString('base64') }
  })
}

export async function stopInstance(home) {
  await privateDirectory(home)
  return await locked(home, async () => {
    const row = await readRecord(home)
    if (!row || !await control(row, 'POST')) return
    const deadline = Date.now() + 7000
    while (Date.now() < deadline) {
      try { process.kill(row.pid, 0) }
      catch (error) {
        if (error.code === 'ESRCH') return
        throw error
      }
      await delay(50)
    }
    forgeError('Gitea no confirmó el cierre de la instancia')
  })
}

async function serve({ home, binary, runtime, identity, preferred }) {
  const socket = join(runtime, 'gitea.sock')
  const config = join(runtime, 'app.ini')
  let child, ended, host
  const browser = createServer((req, res) => {
    const gitRead = req.method === 'POST' && /^\/crew-lab\/(?:delivery|inventario-[a-f0-9]{12})\.git\/git-upload-pack$/.test(req.url)
    if (req.method !== 'GET' && req.method !== 'HEAD' && !gitRead) return res.writeHead(405).end()
    forward(socket, req, res, host)
  })
  const controller = createServer((req, res) => {
    if (req.url !== '/' || !['GET', 'POST'].includes(req.method) ||
        req.headers.authorization !== 'Bearer ' + identity ||
        req.headers['x-crew-home'] !== Buffer.from(home).toString('base64')) return res.writeHead(404).end()
    res.end(identity, req.method === 'POST' ? shutdown : undefined)
  })
  let closing = false
  async function shutdown() {
    if (closing) return
    closing = true
    browser.close()
    browser.closeAllConnections()
    controller.close()
    controller.closeAllConnections()
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      if (!await Promise.race([ended.then(() => true), delay(3000, false, { ref: false })])) child.kill('SIGKILL')
      await ended
    }
    await rm(runtime, { recursive: true, force: true })
    process.exit()
  }
  process.on('SIGTERM', shutdown)
  try {
    let port
    try { port = await listen(browser, preferred) }
    catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
      port = await listen(browser)
    }
    host = '127.0.0.1:' + port
    const marker = 'Crew Lab ' + identity.slice(0, 24)
    await writeFile(config, appConfig(port, socket, marker), { flag: 'wx', mode: 0o600 })
    const common = ['--work-path', home, '--custom-path', join(home, 'custom'), '--config', config]
    const env = { ...gitEnvironment(home), GIT_CONFIG_GLOBAL: join(home, 'gitea.gitconfig'), GIT_ALLOW_PROTOCOL: 'file' }
    child = spawn(binary, [...common, 'web'], { cwd: home, env, stdio: 'inherit' })
    ended = Promise.race([once(child, 'exit'), once(child, 'error').catch(() => {})])
    const password = (await privateText(join(home, 'password'))).trim()
    if (!hex(password)) forgeError('la cuenta local no se pudo verificar')
    const authorization = 'Basic ' + Buffer.from(account + ':' + password).toString('base64')
    const deadline = Date.now() + 30000
    let ready = false
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      try {
        const reply = await unixRequest(socket, '/user/login', { timeout: 1000 })
        if (reply.status === 200 && reply.payload.includes(marker)) {
          ready = true
          break
        }
      } catch {}
      await delay(100)
    }
    if (!ready) forgeError('Gitea no inició en el socket privado')
    const user = await unixRequest(socket, '/api/v1/user', { headers: { authorization } })
    if (user.status === 401) {
      const create = run(binary, [...common, 'admin', 'user', 'create', '--username', account,
        '--email', 'crew-lab@example.invalid', '--password-file', '-', '--must-change-password=false'], { cwd: home, env, timeout: 30000 })
      create.child.stdin.on('error', () => {})
      create.child.stdin.end(password + '\n')
      await create
    } else if (user.status !== 200 || JSON.parse(user.payload)?.login !== account) forgeError('la cuenta de Gitea no coincide')
    controller.listen(join(runtime, 'control.sock'))
    await once(controller, 'listening')
    await chmod(join(runtime, 'control.sock'), 0o600)
    process.send(port)
    ended.then(shutdown)
  } catch {
    await shutdown()
  }
}

if (process.argv[1] === moduleFile && process.argv[2] === 'serve') process.once('message', serve)
