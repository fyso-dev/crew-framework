import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

import { resolveProjectAdapter } from './launch.mjs'
import { createAdapterRegistry } from './launch-adapters.mjs'
import { identityPattern, ticketPattern } from './operator.mjs'
import { within } from './placement.mjs'
import { readsSecrets, redact } from './redact.mjs'
import { ticketRepoNames } from './ticket-settings.mjs'

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const maxPolicySize = 64 * 1024
const execute = promisify(execFile)
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const repoName = /^[\w-][\w.-]*\/[\w-][\w.-]*$/
const relativePath = path => typeof path === 'string' && (path === '.' || path.length <= 300 &&
  path.split('/').every(part => /^[\w. @+-]+$/.test(part) && !['.', '..', '.git'].includes(part.toLowerCase())))
const branchName = branch => typeof branch === 'string' && branch.length <= 250 && branch !== '@' &&
  !branch.startsWith('-') && !branch.endsWith('.') && !branch.includes('..') &&
  branch.split('/').every(part => /^[\w@+.-]+$/.test(part) && !part.startsWith('.') && !part.endsWith('.lock'))
const policyError = (file, reason) => Object.assign(Error(`${reason} Revisa ${file}.`), {code:'repository_policy', status:400})

// Etendo's worktree layout is also used for its ticket settings. Other legacy
// PR policies have no checkout inside the ticket root.
const etendoPaths = new Map(['core', 'forge', 'sfcore', 'go'].map((key, index) => [key, ticketRepoNames[index] || '.']))

async function plainDirectory(root, path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || !within(root, path)) throw Error('unsafe directory')
  let current = root
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part)
    if (!(await lstat(current)).isDirectory()) throw Error('not a plain directory')
  }
  if (await realpath(path) !== path) throw Error('unsafe directory')
  return path
}

async function readSmallFile(path, maxSize) {
  const file = await open(path, readFlags)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxSize) throw Error('invalid file')
    const buffer = Buffer.alloc(maxSize + 1)
    const {bytesRead} = await file.read(buffer)
    if (bytesRead > maxSize) throw Error('file too large')
    return buffer.toString('utf8', 0, bytesRead)
  } finally { await file.close() }
}

async function policyFile(root, name) {
  const file = join(root, name)
  try {
    await plainDirectory(root, dirname(file))
    return JSON.parse(await readSmallFile(file, maxPolicySize))
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw policyError(name, 'No se pudo leer una configuración JSON segura.')
  }
}

async function workspaceRoot(workspace) {
  try { return await realpath(workspace) } catch {
    throw Object.assign(Error('No se pudo verificar el directorio del proyecto.'), {status:409})
  }
}

function validateDefinitions(rows, file) {
  if (!Array.isArray(rows) || rows.length > 32) throw policyError(file, 'Se esperaba una lista de hasta 32 repositorios.')
  const repos = new Set(), paths = new Set()
  return rows.map((row, index) => {
    const item = `El repositorio ${index + 1}`
    if (!record(row) || Object.keys(row).some(key => !['repo', 'path', 'base', 'requireCurrentBase'].includes(key)))
      throw policyError(file, `${item} tiene campos inválidos.`)
    const {repo, path, base, requireCurrentBase = true} = row
    if (typeof repo !== 'string' || repo.length > 200 || !repoName.test(repo) || (path !== null && !relativePath(path)) ||
        !branchName(base) || typeof requireCurrentBase !== 'boolean') throw policyError(file, `${item} tiene valores inválidos.`)
    if (repos.has(repo.toLowerCase()) || (path !== null && paths.has(path.toLowerCase())))
      throw policyError(file, `${item} repite el nombre o la ruta de otro repositorio.`)
    repos.add(repo.toLowerCase())
    if (path !== null) paths.add(path.toLowerCase())
    return {repo, path, base, requireCurrentBase}
  })
}

/** Validate a native repository policy without reading a workspace or invoking Git. */
export function parseRepositoryDefinitions(config, file = '.crew/repositories.json') {
  if (!record(config) || Object.keys(config).some(key => key !== 'repositories'))
    throw policyError(file, 'Se esperaba un objeto con una lista de repositorios.')
  return validateDefinitions(config.repositories, file)
}

/** PR policy and checkout definitions, including entries without a local checkout. */
export async function repositoryDefinitions({workspace, state, task, etendo = false}) {
  const root = await workspaceRoot(workspace)
  const file = '.crew/repositories.json'
  if (state !== undefined && (typeof state !== 'string' || ![join(root, '.crew'), resolve(workspace, '.crew')].includes(resolve(state))))
    throw policyError(file, 'El directorio de estado está fuera de la ubicación esperada del proyecto.')
  const config = await policyFile(root, file)
  if (config !== undefined) return parseRepositoryDefinitions(config, file)
  if (!etendo || typeof task !== 'string' || !ticketPattern.test(task)) return []
  const legacyFile = '.crew/tools/pr-batch.repos.json'
  const legacy = await policyFile(root, legacyFile)
  if (legacy === undefined) return []
  if (!record(legacy)) throw policyError(legacyFile, 'Se esperaba un objeto con políticas de repositorios.')
  return validateDefinitions(Object.entries(legacy).map(([key, row]) => ({
    repo:row?.repo, path:etendoPaths.get(key) ?? null, base:row?.expectedBase,
  })), legacyFile)
}

const gitEnv = {PATH:process.env.PATH, LC_ALL:'C', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_ATTR_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0', GIT_NO_REPLACE_OBJECTS:'1', GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:''}

function gitCommand(cwd, signal, args, maxBuffer) {
  return execute('git', ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.attributesFile=/dev/null', ...args], {cwd, signal, maxBuffer, env:gitEnv})
}

async function git(cwd, signal, args) {
  return (await gitCommand(cwd, signal, args, 256 * 1024)).stdout.trimEnd()
}

const optional = async (command, missingCode = 1) => {
  try { return await command } catch (error) {
    if (error.code === missingCode) return null
    throw error
  }
}

async function gitDirectory(workspace, dir) {
  const marker = join(dir, '.git')
  const entry = await lstat(marker)
  const gitdir = entry.isDirectory() ? marker : await readSmallFile(marker, 4096).then(value => {
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(value)
    if (!match) throw Error('invalid git directory')
    return resolve(dir, match[1])
  })
  await plainDirectory(workspace, gitdir)
  const common = await readSmallFile(join(gitdir, 'commondir'), 4096).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (common !== null) await plainDirectory(workspace, resolve(gitdir, common.trimEnd()))
  return gitdir
}

const originRepo = url => {
  // Compare owner/repository only. Remote URLs can contain private credentials.
  const match = /^(?:https:\/\/(?:[^/@\s]+@)?github\.com(?::443)?\/|ssh:\/\/git@(?:github\.com(?::22)?|ssh\.github\.com:443)\/|git@github\.com:)([\w.-]+)\/([\w.-]+)$/i.exec(url ?? '')
  return match && (match[1] + '/' + match[2].replace(/\.git$/, '')).toLowerCase()
}

async function disableFilters(run) {
  // Comparing a worktree may invoke a configured clean filter unless its driver is disabled.
  const keys = await optional(run('config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'))
  const drivers = new Set(keys?.split('\0').filter(Boolean).map(key => key.replace(/\.[^.]+$/, '')) ?? [])
  return [...drivers].flatMap(key => ['-c', `${key}.clean=`, '-c', `${key}.process=`, '-c', `${key}.required=false`])
}

async function inspectRepository(workspace, root, expectedBranch, definition, diff) {
  const {repo, path, base, requireCurrentBase} = definition
  const row = {repo, path, base, branch:null, head:null}
  const result = (status, reason, action) => ({...row, status, reason, action})
  const blocked = (reason, action) => result('blocked', reason, action)
  let dir
  try { dir = await plainDirectory(root, join(root, path)) } catch (error) {
    if (error.code === 'ENOENT') return result('missing', 'Falta el checkout en la ruta configurada.', 'Prepara el checkout de este repositorio dentro de la tarea.')
    return blocked('La ruta del repositorio no es un directorio seguro.', 'Revisa la ubicación configurada del repositorio.')
  }

  const signal = diff ? AbortSignal.any([diff.signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(5000)
  const run = (...args) => git(dir, signal, args)
  try {
    const gitdir = await gitDirectory(workspace, dir)
    if (await realpath(await run('rev-parse', '--show-toplevel')) !== dir)
      return blocked('La ruta no es la raíz de su propio checkout Git.', 'Revisa la ubicación configurada del repositorio.')
    const branch = await optional(run('symbolic-ref', '--quiet', 'HEAD'))
    const head = await run('rev-parse', '--verify', 'HEAD^{commit}')
    if (!commitId.test(head)) throw Error('invalid HEAD')
    row.head = head
    if (branch?.startsWith('refs/heads/') && branchName(branch.slice(11))) row.branch = branch.slice(11)
    const remote = await optional(run('remote', 'get-url', '--all', 'origin'), 2)
    if (originRepo(remote) !== repo.toLowerCase())
      return blocked('El origin del checkout no coincide con el repositorio configurado.', 'Verifica el remoto origin del checkout.')
    if (!row.branch || (expectedBranch && row.branch !== expectedBranch))
      return blocked('El checkout no está en la rama esperada de la tarea.', 'Confirma la rama de trabajo y preserva los cambios locales antes de cambiarla.')

    if (diff) return await repositoryDiff(row, dir, run, signal, diff.limit)

    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']) {
      const found = await lstat(join(gitdir, marker)).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (found) return blocked('Hay una operación Git en curso.', 'Revisa la operación y preserva los cambios locales.')
    }
    if (await run(...await disableFilters(run), 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all', '--no-renames')) return blocked('El checkout tiene cambios locales.', 'Revisa y preserva tu trabajo antes de preparar el repositorio.')
    if (requireCurrentBase) {
      const ref = `refs/remotes/origin/${base}`
      if (await optional(run('show-ref', '--verify', '--quiet', ref)) === null)
        return blocked(`No hay una referencia local de origin/${base}.`, 'Verifica y actualiza la referencia de la base antes de preparar el repositorio.')
      if (await optional(run('merge-base', '--is-ancestor', ref, row.head)) === null)
        return blocked(`La rama no contiene la referencia local de origin/${base}.`, 'Revisa cómo integrar la base preservando los cambios locales.')
    }
    return result('ready', requireCurrentBase ? `La rama contiene la referencia local de origin/${base}.` : 'El checkout y su rama local están verificados.', 'Continúa con este checkout.')
  } catch {
    return blocked('No se pudo verificar el checkout Git.', 'Revisa que sea un checkout completo y accesible.')
  }
}

/** Inspect each configured checkout without starting or changing a worktree. */
async function inspectRepositories({workspace, state, task, etendo = false, adapters = createAdapterRegistry({etendo})}, diffSignal) {
  if (typeof task !== 'string' || !identityPattern.test(task)) throw Object.assign(Error('Indica una tarea válida.'), {status:400})
  const definitions = (await repositoryDefinitions({workspace, state, task, etendo})).filter(row => row.path !== null)
  if (!definitions.length) return {task, repositories:[]}
  const workspaceReal = await workspaceRoot(workspace)
  let adapter, root, branch
  try {
    adapter = await resolveProjectAdapter({adapters, state:state ?? join(workspaceReal, '.crew'), session:task})
    await adapter.validateScope?.(task)
    const args = {workspace:workspaceReal, state:state ?? join(workspaceReal, '.crew'), scope:task}
    const target = adapter.repositoryTarget ? await adapter.repositoryTarget(args) : await adapter.target(args)
    branch = adapter.repositoryTarget ? target.branch : undefined
    if (branch !== undefined && !branchName(branch)) throw Error('invalid adapter branch')
    root = await plainDirectory(workspaceReal, target.root)
  } catch (error) {
    const missing = error.code === 'ENOENT'
    const reason = missing ? 'Falta el directorio de trabajo de la tarea.' : 'No se pudo verificar el directorio de trabajo de la tarea.'
    const action = missing && adapter?.id === 'etendo' ? 'Usa la acción de crear el worktree de la tarea.' : 'Revisa el directorio de trabajo del adaptador.'
    return {task, repositories:definitions.map(({repo, path, base}) => ({repo, path, base, branch:null, head:null,
      status:missing ? 'missing' : 'blocked', reason, action}))}
  }
  const diff = diffSignal && {signal:diffSignal, limit:Math.min(16 * 1024, Math.floor(256 * 1024 / definitions.length / 3))}
  const repositories = []
  for (let offset = 0; offset < definitions.length; offset += 4) {
    const batch = definitions.slice(offset, offset + 4)
    repositories.push(...await Promise.all(batch.map(definition => inspectRepository(workspaceReal, root, branch, definition, diff))))
  }
  return {task, repositories}
}

export const previewRepositoryPlan = options => inspectRepositories(options)

const commonDiff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
  '--no-relative', '--ignore-submodules=all', '--unified=3', '-O/dev/null']

async function limitedGit(cwd, signal, args, limit, delimiter) {
  try {
    const {stdout} = await gitCommand(cwd, signal, args, limit)
    return {text:stdout, truncated:false}
  } catch (error) {
    if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || Buffer.byteLength(error.stdout ?? '') < limit - 4) throw error
    // Drop the last partial line/name before exposing any of it.
    return {text:error.stdout.slice(0, error.stdout.lastIndexOf(delimiter) + 1), truncated:true}
  }
}

function displayPatch({text, truncated}, limit) {
  // With quoted Git paths, the header still contains a recognizable sensitive filename.
  // Suppress the full file section when it would expose a known credential file.
  const sections = text.split(/(?=^diff --git )/m).map(section =>
    readsSecrets(section.split('\n', 1)[0]) ? 'Archivo con credenciales omitido.\n' : section)
  const clean = redact(sections.join('')).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  const overLimit = clean.length > limit
  const patch = overLimit ? clean.slice(0, clean.lastIndexOf('\n', limit) + 1) : clean
  return {patch, truncated:truncated || overLimit}
}

async function repositoryDiff(row, dir, run, signal, limit) {
  const base = await optional(run('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${row.base}^{commit}`))
  if (!base) return {...row, status:'blocked', reason:`No hay una referencia local de origin/${row.base}.`}
  if (!commitId.test(base)) throw Error('invalid base commit')
  const mergeBase = await optional(run('merge-base', base, row.head))
  if (!mergeBase) return {...row, status:'blocked', reason:'La rama y su base no tienen historial común disponible.'}
  if (!commitId.test(mergeBase)) throw Error('invalid merge base')
  const filters = await disableFilters(run)
  const diff = (...revs) => limitedGit(dir, signal, [...filters, ...commonDiff, ...revs, '--'], limit, '\n')
  const committed = displayPatch(await diff(mergeBase, row.head), limit)
  const local = displayPatch(await diff(row.head), limit)
  const names = await limitedGit(dir, signal, ['ls-files', '--others', '--exclude-standard', '-z', '--'], limit, '\0')
  if (await run('rev-parse', '--verify', 'HEAD^{commit}') !== row.head ||
      await optional(run('symbolic-ref', '--quiet', 'HEAD')) !== `refs/heads/${row.branch}`) {
    return {...row, status:'blocked', reason:'La rama cambió durante la consulta. Vuelve a consultar.'}
  }
  const untracked = names.text.split('\0').filter(Boolean)
  return {...row, status:'ready', committed, local:{...local,
    untracked:untracked.slice(0, 100).map(name => readsSecrets(name) ? '[archivo sensible]' :
      redact(name).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300)),
    ...(names.truncated || untracked.length > 100 || untracked.some(name => name.length > 300) ? {untrackedTruncated:true} : {})}}
}

/** Read committed edits since the merge base, and the tracked worktree changes compared with HEAD. */
export async function inspectTaskDiff(options) {
  const {task, repositories} = await inspectRepositories(options, AbortSignal.timeout(8000))
  return {task, checkedAt:new Date().toISOString(), repositories:repositories.map(row => ({
    id:row.repo, name:row.repo.split('/').at(-1), base:row.base, branch:row.branch, status:row.status,
    ...(row.reason ? {reason:row.reason} : {}),
    committed:row.committed ?? {patch:null, truncated:false},
    local:row.local ?? {patch:null, truncated:false, untracked:[]},
  }))}
}
