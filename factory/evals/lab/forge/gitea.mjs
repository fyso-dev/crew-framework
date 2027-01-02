import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { account, acquireInstance, forgeError as fail, gitEnvironment, gitRelay, stopInstance, unixRequest } from './gitea-instance.mjs'

const run = promisify(execFile)
const context = 'crew-lab/acceptance'
const oid = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
const safeText = (value, max) => typeof value === 'string' && Buffer.byteLength(value) <= max && !value.includes('\0')
const repositoryName = value => typeof value === 'string' && /^inventario-[a-f0-9]{12}$/.test(value)
const within = (path, base) => path === base || path.startsWith(base + sep)
const absolutePath = async path => {
  const absolute = resolve(path)
  return join(await realpath(dirname(absolute)), basename(absolute))
}

async function outsideCheckout(path) {
  let directory = path
  while (true) {
    const metadata = await lstat(join(directory, '.git')).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (metadata) fail('la forja debe estar fuera de los checkouts Git')
    const parent = dirname(directory)
    if (parent === directory) return
    directory = parent
  }
}

export async function stopLocalForge({ home }) {
  return await stopInstance(await absolutePath(home))
}

export async function startLocalForge({ binary, directory, home, repository }) {
  const shared = home !== undefined
  if ((shared && repository === undefined) || (repository !== undefined && !repositoryName(repository))) {
    fail('indicá un home privado y un repositorio inventario con 12 dígitos hexadecimales')
  }
  const executable = await realpath(resolve(binary))
  await access(executable, constants.X_OK)
  if (!(await lstat(executable)).isFile()) fail('el binario de Gitea debe ser un archivo ejecutable')
  const root = await absolutePath(directory)
  const instanceHome = shared ? await absolutePath(home) : root
  if (shared && (within(root, instanceHome) || within(instanceHome, root))) fail('el home y la prueba deben quedar separados')
  await outsideCheckout(root)
  if (shared) await outsideCheckout(instanceHome)
  await mkdir(root, { mode: 0o700 })
  if (shared) await mkdir(instanceHome, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const instance = await acquireInstance({ home: instanceHome, binary: executable })
  const name = repository ?? 'delivery'
  const url = instance.origin + '/' + account + '/' + name
  const endpoint = '/repos/' + account + '/' + name
  const close = async () => { if (!shared) await stopInstance(instanceHome) }
  const transport = join(root, 'transport.git')
  const env = gitEnvironment(root)
  const options = { cwd: root, env, timeout: 30000, maxBuffer: 4 * 1024 * 1024 }
  const git = async (args, { objects, relay } = {}) => {
    const commandEnv = { ...env }
    if (objects) commandEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects
    if (relay) {
      commandEnv.GIT_CONFIG_COUNT = '1'
      commandEnv.GIT_CONFIG_KEY_0 = 'http.' + relay.origin + '/.extraHeader'
      commandEnv.GIT_CONFIG_VALUE_0 = 'Authorization: Bearer ' + relay.key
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
    const { status, payload } = await unixRequest(instance.socket, '/api/v1' + path, {
      method,
      headers: {
        host: instance.host, authorization: instance.authorization, accept: 'application/json',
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
  try {
    await git(['init', '--bare', '--template=', '--object-format=sha1'])
    const repo = await api('POST', '/user/repos', { name, private: false, auto_init: false, default_branch: 'main' })
    if (repo?.full_name !== account + '/' + name || repo.private !== false || repo.empty !== true) {
      fail('no se confirmó el repositorio público vacío')
    }
  } catch (error) {
    await close()
    throw error
  }

  let seeded
  let delivery
  let pull
  const checkNumber = number => {
    if (!Number.isSafeInteger(number) || number < 1 || number !== pull?.number) fail('PR ajeno a esta entrega')
  }
  async function inspect(number) {
    checkNumber(number)
    const row = await api('GET', endpoint + '/pulls/' + number)
    if (!['open', 'closed'].includes(row?.state) || typeof row.merged !== 'boolean' ||
        !oid(row.head?.sha) || !oid(row.base?.sha) || row.head?.repo?.full_name !== account + '/' + name ||
        row.base?.repo?.full_name !== account + '/' + name || row.head.ref !== 'delivery' || row.base.ref !== 'main') {
      fail('Gitea no confirmó la identidad del PR')
    }
    if (row.merged && !oid(row.merge_commit_sha)) fail('Gitea no confirmó el SHA del merge')
    return { state: row.state, merged: row.merged, mergeable: row.mergeable === true,
      head: row.head.sha, base: row.base.sha, mergeCommit: row.merge_commit_sha || null,
      baseRef: row.base.ref, headRef: row.head.ref }
  }

  async function sourceObjects(project) {
    const source = await realpath(resolve(project))
    if ([root, instanceHome].some(directory => within(source, directory) || within(directory, source))) {
      fail('la forja debe estar fuera del proyecto')
    }
    const gitDir = join(source, '.git')
    const objects = join(gitDir, 'objects')
    if (objects.includes(':') || !(await lstat(gitDir)).isDirectory() || !(await lstat(objects)).isDirectory() ||
        await lstat(join(objects, 'info', 'alternates')).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) {
      fail('el proyecto debe tener objetos Git locales propios')
    }
    return objects
  }

  async function transportGit(command, before, after, objects) {
    const relay = await gitRelay(instance, name)
    try {
      return await git([command, ...before, relay.origin + '/' + account + '/' + name + '.git', ...after], { objects, relay })
    } finally {
      await relay.close()
    }
  }
  const publish = (objects, refspecs) => transportGit('push', refspecs.length > 1 ? ['--atomic'] : [], refspecs, objects)
  const refs = () => transportGit('ls-remote', ['--refs'], ['refs/heads/main', 'refs/heads/delivery'])

  async function protectMain() {
    const protection = await api('POST', endpoint + '/branch_protections', {
      branch_name: 'main', rule_name: 'main', enable_push: false, enable_status_check: true,
      status_check_contexts: [context], block_on_outdated_branch: true,
    })
    if (protection?.enable_status_check !== true || protection.enable_push !== false ||
        protection.block_on_outdated_branch !== true || protection.status_check_contexts?.length !== 1 || protection.status_check_contexts[0] !== context) {
      fail('Gitea no confirmó la protección de main')
    }
  }

  async function seedRepository(objects, seed) {
    if (seeded || await refs()) fail('el repositorio ya tiene una semilla')
    if (!oid(seed) || await git(['rev-parse', '--verify', seed + '^{commit}'], { objects }) !== seed) fail('SHA Git no verificable')
    await publish(objects, [seed + ':refs/heads/main'])
    if (await refs() !== seed + '\trefs/heads/main') fail('la rama main no coincide con la semilla')
    await protectMain()
    seeded = { seed, objects }
  }

  return {
    url,
    async seed({ project, seed }) {
      await seedRepository(await sourceObjects(project), seed)
    },
    async push({ project, seed, head }) {
      if (delivery || !oid(seed) || !oid(head) || head === seed) fail('se requieren dos SHA nuevos y distintos')
      const objects = await sourceObjects(project)
      for (const sha of [seed, head]) {
        if (await git(['rev-parse', '--verify', sha + '^{commit}'], { objects }) !== sha) fail('SHA Git no verificable')
      }
      await git(['merge-base', '--is-ancestor', seed, head], { objects })
      const deliveryRef = head + ':refs/heads/delivery'
      const main = seed + '\trefs/heads/main'
      if (!seeded) {
        if (shared) fail('publicá primero la semilla de esta prueba')
        if (await refs()) fail('el repositorio ya tiene una semilla')
        await publish(objects, [seed + ':refs/heads/main', deliveryRef])
        await protectMain()
      } else {
        if (seeded.seed !== seed || seeded.objects !== objects || await refs() !== main) {
          fail('la rama main difiere de la semilla publicada')
        }
        await publish(objects, [deliveryRef])
      }
      if (await refs() !== head + '\trefs/heads/delivery\n' + main) fail('las referencias publicadas no coinciden')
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
      await transportGit('fetch', ['--no-tags'], ['refs/heads/main'])
      const [commit, tree, parentLine] = (await git(['show', '-s', '--format=%H%n%T%n%P', 'FETCH_HEAD'])).split('\n')
      const parents = parentLine ? parentLine.split(' ') : []
      if (![commit, tree, ...parents].every(oid)) fail('Git no confirmó el árbol final de main')
      return { commit, tree, parents }
    },
    close,
    detach() {},
  }
}
