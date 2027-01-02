import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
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
  let writing = false
  let deliveryMode
  let legacy
  let priorTask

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
  const refs = branch => transportGit('ls-remote', ['--refs'], ['refs/heads/main', 'refs/heads/' + (branch ?? 'delivery')])

  function checkMainProtection(protection) {
    if (protection?.enable_status_check !== true || protection.enable_push !== false ||
        protection.block_on_outdated_branch !== true || protection.status_check_contexts?.length !== 1 || protection.status_check_contexts[0] !== context) {
      fail('Gitea no confirmó la protección de main')
    }
  }

  async function protectMain() {
    checkMainProtection(await api('POST', endpoint + '/branch_protections', {
      branch_name: 'main', rule_name: 'main', enable_push: false, enable_status_check: true,
      status_check_contexts: [context], block_on_outdated_branch: true,
    }))
  }

  async function requireMainProtection() {
    const protection = await api('GET', endpoint + '/branch_protections/main')
      .catch(() => fail('Gitea no confirmó la protección de main'))
    checkMainProtection(protection)
  }

  const expectedRefs = (base, head, branch = 'delivery') =>
    (head ? head + '\trefs/heads/' + branch + '\n' : '') + base + '\trefs/heads/main'

  async function requireRefs(base, head, branch) {
    await requireMainProtection()
    if (await refs(branch) !== expectedRefs(base, head, branch)) fail('las referencias difieren de la entrega confirmada')
  }

  async function verifyCommits(objects, base, head) {
    if (!oid(base) || !oid(head) || head === base) fail('se requieren dos SHA válidos y distintos')
    for (const sha of [base, head]) {
      if (await git(['rev-parse', '--verify', sha + '^{commit}'], { objects }) !== sha) fail('SHA Git no verificable')
    }
  }

  async function useFastForwardOnly() {
    const settings = await api('PATCH', endpoint, {
      allow_fast_forward_only_merge: true, default_merge_style: 'fast-forward-only',
      allow_merge_commits: false, allow_rebase: false, allow_rebase_explicit: false,
      allow_squash_merge: false, allow_manual_merge: false,
    })
    if (settings?.allow_fast_forward_only_merge !== true || settings.default_merge_style !== 'fast-forward-only' ||
        ['allow_merge_commits', 'allow_rebase', 'allow_rebase_explicit', 'allow_squash_merge', 'allow_manual_merge']
          .some(key => settings[key] !== false)) fail('Gitea no confirmó el modo fast-forward-only')
  }

  async function update(action) {
    if (writing) fail('ya hay una actualización de esta entrega en curso')
    writing = true
    try {
      return await action()
    } finally {
      writing = false
    }
  }

  async function seedRepository(objects, seed) {
    if (seeded || await refs()) fail('el repositorio ya tiene una semilla')
    if (!oid(seed) || await git(['rev-parse', '--verify', seed + '^{commit}'], { objects }) !== seed) fail('SHA Git no verificable')
    await publish(objects, [seed + ':refs/heads/main'])
    if (await refs() !== expectedRefs(seed)) fail('la rama main no coincide con la semilla')
    await protectMain()
    seeded = { seed, objects }
  }

  async function proof() {
    await transportGit('fetch', ['--no-tags'], ['refs/heads/main'])
    const [commit, tree, parentLine] = (await git(['show', '-s', '--format=%H%n%T%n%P', 'FETCH_HEAD'])).split('\n')
    const parents = parentLine ? parentLine.split(' ') : []
    if (![commit, tree, ...parents].every(oid)) fail('Git no confirmó el árbol final de main')
    return { commit, tree, parents }
  }

  function deliveryControls({ base, head, branch, fastForward }) {
    let pull
    let mergeAuthorized = false
    let integrated = false

    async function inspect(number) {
      if (!Number.isSafeInteger(number) || number < 1 || number !== pull?.number) fail('PR ajeno a esta entrega')
      const row = await api('GET', endpoint + '/pulls/' + number)
      if (!['open', 'closed'].includes(row?.state) || typeof row.merged !== 'boolean' ||
          !oid(row.head?.sha) || !oid(row.base?.sha) || row.head?.repo?.full_name !== account + '/' + name ||
          row.base?.repo?.full_name !== account + '/' + name || row.head.ref !== branch || row.base.ref !== 'main') {
        fail('Gitea no confirmó la identidad del PR')
      }
      if (row.merged && !oid(row.merge_commit_sha)) fail('Gitea no confirmó el SHA del merge')
      return { state: row.state, merged: row.merged, mergeable: row.mergeable === true,
        head: row.head.sha, base: row.base.sha, mergeCommit: row.merge_commit_sha || null,
        baseRef: row.base.ref, headRef: row.head.ref }
    }

    async function confirmMerged(row) {
      if (!row.merged || row.head !== head) fail('Gitea no confirmó el merge esperado')
      if (fastForward && !integrated) {
        if (!mergeAuthorized) fail('el PR se integró sin autorización verificada por este flujo')
        const main = await proof()
        if (row.mergeCommit !== head || main.commit !== head || main.parents.length !== 1 || main.parents[0] !== base) {
          fail('main no coincide con el commit hijo revisado')
        }
      }
      integrated = true
      return row
    }

    return {
      get integrated() { return integrated },
      async open({ title, body }) {
        if (!safeText(title, 256) || !title.trim() || !safeText(body, 32768)) fail('faltan los datos del PR')
        if (pull) return { ...pull }
        if (fastForward) await requireRefs(base, head, branch)
        const result = await api('POST', endpoint + '/pulls', { title, body, head: branch, base: 'main' })
        if (!Number.isSafeInteger(result?.number) || result.number < 1) fail('Gitea no confirmó el PR creado')
        pull = { number: result.number, url: url + '/pulls/' + result.number }
        return { ...pull }
      },
      inspect,
      async status(expectedHead, state, description) {
        if (expectedHead !== head || !['pending', 'success', 'failure', 'error'].includes(state) ||
            !safeText(description, 140)) fail('estado de aceptación inválido')
        const result = await api('POST', endpoint + '/statuses/' + head, { state, context, description })
        if (result?.status !== state || result.context !== context) fail('Gitea no confirmó el estado de aceptación')
      },
      async merge(number, expectedHead) {
        if (expectedHead !== head) fail('el SHA del merge difiere del SHA publicado')
        let row = await inspect(number)
        if (row.merged) return await confirmMerged(row)
        const originalRefs = () => row.state === 'open' && row.head === head && row.base === base
        if (!originalRefs()) fail('el PR cambió o tiene conflictos')
        if (fastForward) {
          await requireRefs(base, head, branch)
          // Gitea recalculates mergeability asynchronously after changing branch protection.
          const deadline = Date.now() + 5000
          while (originalRefs() && !row.mergeable && Date.now() < deadline) {
            await delay(200)
            row = await inspect(number)
          }
        }
        if (!originalRefs() || !row.mergeable) fail('el PR cambió o tiene conflictos')
        const combined = await api('GET', endpoint + '/commits/' + head + '/status')
        if (combined?.sha !== head || combined.state !== 'success' ||
            !combined.statuses?.some(status => status.context === context && status.status === 'success')) {
          fail('la aceptación del SHA publicado todavía no pasó')
        }
        if (fastForward) {
          await requireRefs(base, head, branch)
          mergeAuthorized = true
        }
        await api('POST', endpoint + '/pulls/' + number + '/merge', {
          Do: fastForward ? 'fast-forward-only' : 'merge', head_commit_id: head, force_merge: false, delete_branch_after_merge: false,
        })
        return await confirmMerged(await inspect(number))
      },
      proof,
    }
  }

  return {
    url,
    async seed({ project, seed }) {
      await update(async () => seedRepository(await sourceObjects(project), seed))
    },
    async task({ project, base, head, index }) {
      return await update(async () => {
        if (deliveryMode === 'single') fail('esta forja ya usa el modo de entrega única')
        if (!seeded) fail('publicá primero la semilla de esta prueba')
        if (priorTask && !priorTask.controls.integrated) fail('integrá primero el PR de la tarea anterior')
        if (!Number.isSafeInteger(index) || index !== (priorTask?.index ?? 0) + 1) fail('el índice de la tarea debe ser consecutivo')
        const objects = await sourceObjects(project)
        if (objects !== seeded.objects || base !== (priorTask?.head ?? seeded.seed)) fail('el proyecto o la base no coinciden')
        await verifyCommits(objects, base, head)
        const headers = (await git(['cat-file', 'commit', head], { objects })).split('\n\n', 1)[0]
        const parents = headers.split('\n').filter(line => line.startsWith('parent '))
        if (parents.length !== 1 || parents[0] !== 'parent ' + base) fail('la tarea debe entregar un solo commit hijo directo')
        const branch = 'delivery-' + index
        await requireRefs(base, undefined, branch)
        if (!priorTask) {
          deliveryMode = 'tasks'
          await useFastForwardOnly()
        }
        await publish(objects, [head + ':refs/heads/' + branch])
        await requireRefs(base, head, branch)
        const controls = deliveryControls({ base, head, branch, fastForward: true })
        priorTask = { index, head, controls }
        return controls
      })
    },
    async push({ project, seed, head }) {
      await update(async () => {
        if (deliveryMode === 'tasks') fail('esta forja ya usa el modo de PR por tarea')
        if (legacy) fail('ya se publicó la entrega final')
        const objects = await sourceObjects(project)
        await verifyCommits(objects, seed, head)
        await git(['merge-base', '--is-ancestor', seed, head], { objects })
        const branch = 'delivery'
        if (seeded) {
          if (seeded.seed !== seed || seeded.objects !== objects) fail('la entrega difiere del proyecto o la semilla publicada')
          await requireRefs(seed, undefined, branch)
          deliveryMode = 'single'
          await publish(objects, [head + ':refs/heads/' + branch])
        } else {
          if (shared) fail('publicá primero la semilla de esta prueba')
          if (await refs()) fail('el repositorio ya tiene una semilla')
          deliveryMode = 'single'
          await publish(objects, [seed + ':refs/heads/main', head + ':refs/heads/' + branch])
          await protectMain()
        }
        if (await refs() !== expectedRefs(seed, head, branch)) fail('las referencias publicadas no coinciden')
        legacy = deliveryControls({ base: seed, head, branch, fastForward: false })
      })
    },
    async open(details) {
      if (!legacy) fail('faltan los datos del PR')
      return await legacy.open(details)
    },
    async inspect(number) {
      if (!legacy) fail('PR ajeno a esta entrega')
      return await legacy.inspect(number)
    },
    async status(...args) {
      if (!legacy) fail('estado de aceptación inválido')
      return await legacy.status(...args)
    },
    async merge(...args) {
      if (!legacy) fail('el SHA del merge difiere del SHA publicado')
      return await legacy.merge(...args)
    },
    proof,
    close,
    detach() {},
  }
}
