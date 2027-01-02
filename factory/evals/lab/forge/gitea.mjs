import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const run = promisify(execFile)
const account = 'crew-lab'
const repository = 'delivery'
const context = 'crew-lab/acceptance'
const oid = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
const fail = message => { throw new Error('Forja local: ' + message) }
const safeText = (value, max) => typeof value === 'string' && Buffer.byteLength(value) <= max && !value.includes('\0')

async function freePort() {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return port
}

function appConfig(port, marker) {
  return `APP_NAME = ${marker}
RUN_MODE = prod

[server]
PROTOCOL = http
DOMAIN = 127.0.0.1
HTTP_ADDR = 127.0.0.1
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

async function localRequest(port, path, { method = 'GET', headers, body, timeout = 30000 } = {}) {
  // An explicit direct socket keeps this transport independent of host proxy configuration.
  const response = await new Promise((resolve, reject) => {
    const client = request({
      hostname: '127.0.0.1', port, path, method, headers, agent: false, signal: AbortSignal.timeout(timeout),
    }, resolve)
    client.once('error', reject)
    client.end(body)
  })
  const chunks = []
  let bytes = 0
  for await (const chunk of response) {
    bytes += chunk.length
    if (bytes > 4 * 1024 * 1024) fail('la respuesta local de Gitea excede el límite')
    chunks.push(chunk)
  }
  return { status: response.statusCode, payload: Buffer.concat(chunks).toString('utf8') }
}

async function ready(child, port, marker) {
  const expires = Date.now() + 30000
  while (child.exitCode === null && child.signalCode === null && Date.now() < expires) {
    try {
      const response = await localRequest(port, '/user/login', { timeout: 1000 })
      if (response.status === 200 && response.payload.includes(marker)) return
    } catch {}
    await delay(100)
  }
  fail('Gitea no inició en la interfaz de loopback')
}

export async function startLocalForge({ binary, directory }) {
  const executable = await realpath(resolve(binary))
  await access(executable, constants.X_OK)
  if (!(await lstat(executable)).isFile()) fail('el binario de Gitea debe ser un archivo ejecutable')
  const absolute = resolve(directory)
  const root = join(await realpath(dirname(absolute)), basename(absolute))
  await mkdir(root, { mode: 0o700 })
  const home = join(root, 'home')
  const config = join(root, 'app.ini')
  const transport = join(root, 'transport.git')
  await mkdir(home, { mode: 0o700 })
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'C', HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    TMPDIR: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'http', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
  }
  const serverEnv = { ...env, GIT_CONFIG_GLOBAL: join(home, 'gitea.gitconfig'), GIT_ALLOW_PROTOCOL: 'file' }
  const port = await freePort()
  const origin = 'http://127.0.0.1:' + port
  const url = origin + '/' + account + '/' + repository
  const endpoint = '/repos/' + account + '/' + repository
  const marker = 'Crew Lab ' + randomBytes(12).toString('hex')
  const password = randomBytes(32).toString('hex')
  const authorization = 'Basic ' + Buffer.from(account + ':' + password).toString('base64')
  await writeFile(config, appConfig(port, marker), { mode: 0o600 })
  const common = ['--work-path', root, '--custom-path', join(root, 'custom'), '--config', config]
  const options = { cwd: root, env, timeout: 30000, maxBuffer: 4 * 1024 * 1024 }
  const git = async (args, { objects, authenticated = false } = {}) => {
    const commandEnv = { ...env }
    if (objects) commandEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects
    if (authenticated) {
      commandEnv.GIT_CONFIG_COUNT = '1'
      commandEnv.GIT_CONFIG_KEY_0 = 'http.' + origin + '/.extraHeader'
      commandEnv.GIT_CONFIG_VALUE_0 = 'Authorization: ' + authorization
    }
    try {
      const { stdout } = await run('git', [
        '--git-dir=' + transport, '-c', 'core.hooksPath=/dev/null', '-c', 'http.followRedirects=false',
        '-c', 'credential.helper=', '-c', 'maintenance.auto=false', '-c', 'core.fsmonitor=false', ...args,
      ], { ...options, env: commandEnv })
      return stdout.trim()
    } catch {
      fail('falló Git al ejecutar ' + args[0])
    }
  }
  const api = async (method, path, body) => {
    const payloadBody = body === undefined ? undefined : JSON.stringify(body)
    const { status, payload } = await localRequest(port, '/api/v1' + path, {
      method,
      headers: {
        authorization, accept: 'application/json',
        ...(payloadBody === undefined ? {} : {
          'content-type': 'application/json', 'content-length': Buffer.byteLength(payloadBody),
        }),
      },
      body: payloadBody,
    })
    if (status < 200 || status >= 300) fail('Gitea rechazó la operación (' + method + ' ' + status + ')')
    try {
      return payload ? JSON.parse(payload) : null
    } catch {
      fail('respuesta de Gitea inválida (' + method + ' ' + status + ')')
    }
  }
  await git(['init', '--bare', '--template=', '--object-format=sha1'])
  const log = await open(join(root, 'server.log'), 'wx', 0o600)
  const child = spawn(executable, [...common, 'web'], {
    cwd: root, env: serverEnv, detached: true, stdio: ['ignore', log.fd, log.fd],
  })
  await log.close()
  const ended = new Promise(resolve => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    child.kill('SIGTERM')
    const result = await Promise.race([ended.then(() => true), delay(3000, false, { ref: false })])
    if (!result) {
      child.kill('SIGKILL')
      await ended
    }
  }
  try {
    await ready(child, port, marker)
    try {
      const createUser = run(executable, [...common, 'admin', 'user', 'create', '--username', account,
        '--email', 'crew-lab@example.invalid', '--password-file', '-', '--must-change-password=false'], { ...options, env: serverEnv })
      createUser.child.stdin.on('error', () => {})
      createUser.child.stdin.end(password + '\n')
      await createUser
    } catch {
      fail('Gitea no pudo crear la cuenta efímera')
    }
    const repo = await api('POST', '/user/repos', {
      name: repository, private: false, auto_init: false, default_branch: 'main',
    })
    if (repo?.full_name !== account + '/' + repository || repo.private !== false || repo.empty !== true) {
      fail('no se confirmó el repositorio público vacío')
    }
  } catch (error) {
    await close()
    throw error
  }

  let delivery
  let pull
  const gitURL = url + '.git'
  const checkNumber = number => {
    if (!Number.isSafeInteger(number) || number < 1 || number !== pull?.number) fail('PR ajeno a esta entrega')
  }
  async function inspect(number) {
    checkNumber(number)
    const row = await api('GET', endpoint + '/pulls/' + number)
    if (!['open', 'closed'].includes(row?.state) || typeof row.merged !== 'boolean' ||
        !oid(row.head?.sha) || !oid(row.base?.sha) || row.head?.repo?.full_name !== account + '/' + repository ||
        row.base?.repo?.full_name !== account + '/' + repository || row.head.ref !== 'delivery' || row.base.ref !== 'main') {
      fail('Gitea no confirmó la identidad del PR')
    }
    if (row.merged && !oid(row.merge_commit_sha)) fail('Gitea no confirmó el SHA del merge')
    return { state: row.state, merged: row.merged, mergeable: row.mergeable === true,
      head: row.head.sha, base: row.base.sha, mergeCommit: row.merge_commit_sha || null,
      baseRef: row.base.ref, headRef: row.head.ref }
  }

  return {
    url,
    async push({ project, seed, head }) {
      if (delivery || !oid(seed) || !oid(head) || head === seed) fail('se requieren dos SHA nuevos y distintos')
      const source = await realpath(resolve(project))
      if (source === root || source.startsWith(root + sep) || root.startsWith(source + sep)) {
        fail('la forja debe estar fuera del proyecto')
      }
      const gitDir = join(source, '.git')
      const objects = join(gitDir, 'objects')
      if (objects.includes(':') || !(await lstat(gitDir)).isDirectory() || !(await lstat(objects)).isDirectory() ||
          await lstat(join(objects, 'info', 'alternates')).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) {
        fail('el proyecto debe tener objetos Git locales propios')
      }
      for (const sha of [seed, head]) {
        if (await git(['rev-parse', '--verify', sha + '^{commit}'], { objects }) !== sha) fail('SHA Git no verificable')
      }
      await git(['merge-base', '--is-ancestor', seed, head], { objects })
      await git(['push', '--atomic', gitURL, seed + ':refs/heads/main', head + ':refs/heads/delivery'],
        { objects, authenticated: true })
      const refs = await git(['ls-remote', '--refs', gitURL, 'refs/heads/main', 'refs/heads/delivery'])
      if (refs !== head + '\trefs/heads/delivery\n' + seed + '\trefs/heads/main') fail('las referencias publicadas no coinciden')
      const protection = await api('POST', endpoint + '/branch_protections', {
        branch_name: 'main', rule_name: 'main', enable_push: false, enable_status_check: true,
        status_check_contexts: [context], block_on_outdated_branch: true,
      })
      if (protection?.enable_status_check !== true || protection.enable_push !== false ||
          protection.block_on_outdated_branch !== true || protection.status_check_contexts?.length !== 1 || protection.status_check_contexts[0] !== context) {
        fail('Gitea no confirmó la protección de main')
      }
      delivery = { seed, head }
    },
    async open({ title, body }) {
      if (!delivery || !safeText(title, 256) || !title.trim() || !safeText(body, 32768)) fail('faltan los datos del PR')
      if (pull) return { ...pull }
      const result = await api('POST', endpoint + '/pulls', { title, body, head: 'delivery', base: 'main' })
      if (!Number.isSafeInteger(result?.number) || result.number < 1) fail('Gitea no confirmó el PR creado')
      pull = { number: result.number, url: url + '/pulls/' + result.number }
      return { ...pull }
    },
    inspect,
    async status(head, state, description) {
      if (!delivery || head !== delivery.head || !['pending', 'success', 'failure', 'error'].includes(state) ||
          !safeText(description, 140)) fail('estado de aceptación inválido')
      const result = await api('POST', endpoint + '/statuses/' + head, { state, context, description })
      if (result?.status !== state || result.context !== context) fail('Gitea no confirmó el estado de aceptación')
    },
    async merge(number, head) {
      if (!delivery || head !== delivery.head) fail('el SHA del merge difiere del SHA publicado')
      const row = await inspect(number)
      if (row.merged) {
        if (row.head !== head) fail('el PR se integró con otro SHA')
        return row
      }
      if (row.state !== 'open' || !row.mergeable || row.head !== head || row.base !== delivery.seed) {
        fail('el PR cambió o tiene conflictos')
      }
      const combined = await api('GET', endpoint + '/commits/' + head + '/status')
      if (combined?.sha !== head || combined.state !== 'success' ||
          !combined.statuses?.some(status => status.context === context && status.status === 'success')) {
        fail('la aceptación del SHA publicado todavía no pasó')
      }
      await api('POST', endpoint + '/pulls/' + number + '/merge', {
        Do: 'merge', head_commit_id: head, force_merge: false, delete_branch_after_merge: false,
      })
      const merged = await inspect(number)
      if (!merged.merged || merged.head !== head) fail('Gitea no confirmó el merge esperado')
      return merged
    },
    async proof() {
      await git(['fetch', '--no-tags', gitURL, 'refs/heads/main'])
      const [commit, tree, parentLine] = (await git(['show', '-s', '--format=%H%n%T%n%P', 'FETCH_HEAD'])).split('\n')
      const parents = parentLine ? parentLine.split(' ') : []
      if (![commit, tree, ...parents].every(oid)) fail('Git no confirmó el árbol final de main')
      return { commit, tree, parents }
    },
    close,
    detach() {
      child.unref()
    },
  }
}
