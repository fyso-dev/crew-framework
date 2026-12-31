// Validation of an existing pull request. The policy part is trusted
// configuration; the source part is what Crew read and pinned at start.
import { randomUUID } from 'node:crypto'
import { api, git, networkEnv, pushOrigin } from './github.js'
import { IssueScopeError, resolveFiles } from './issue-scope.js'

const maxContext = 12_000
const ticketKey = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]+-[0-9]+(?![0-9])/
const fetchTimeout = 120_000
const maxCriteria = 12
const maxTitle = 256
const policyFields = ['repository', 'push', 'commitTitle', 'criteria']

function fail(message) {
  throw new Error('pullRequest: ' + message)
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isLine = value => typeof value === 'string' && !!value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)

export function validatePullRequestPolicy(value) {
  if (!isRecord(value)) fail('debe ser un objeto')
  const unknown = Object.keys(value).filter(key => !policyFields.includes(key))
  if (unknown.length) fail('campos desconocidos: ' + unknown.join(', '))
  const { repository, push = false, commitTitle, criteria } = value
  if (typeof repository !== 'string' || /\s/.test(repository) ||
      !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(repository) ||
      ['/..', '/.'].some(suffix => repository.endsWith(suffix))) {
    fail('repository debe ser propietario/repo')
  }
  if (typeof push !== 'boolean') fail('push debe ser booleano')
  if (commitTitle === undefined) {
    if (push) fail('commitTitle es obligatorio con push: true')
  } else if (!isLine(commitTitle) || commitTitle.length > maxTitle) {
    fail('commitTitle debe ser una línea de hasta ' + maxTitle + ' caracteres')
  }
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > maxCriteria ||
      !Array.from(criteria).every(criterion => typeof criterion === 'string' && criterion.trim())) {
    fail('criteria debe tener entre 1 y ' + maxCriteria + ' criterios no vacíos')
  }
  return {
    repository, push, ...(commitTitle !== undefined && { commitTitle }),
    criteria: criteria.map(criterion => criterion.trim()),
  }
}

const objectId = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const sourceFields = ['number', 'url', 'branch', 'base', 'head', 'mergeBase', 'files']

// The contract of a run: the policy plus the exact pull request that Crew read.
export function validatePullRequest(value) {
  if (!isRecord(value)) fail('debe ser un objeto')
  const { source, ...policy } = value
  const resolved = validatePullRequestPolicy(policy)
  if (!isRecord(source) || Object.keys(source).some(key => !sourceFields.includes(key)) ||
      !Number.isSafeInteger(source.number) || source.number < 1 ||
      source.url !== 'https://github.com/' + resolved.repository.toLowerCase() + '/pull/' + source.number ||
      !isLine(source.branch) || !isLine(source.base) || source.branch === source.base ||
      !objectId(source.head) || !objectId(source.mergeBase) ||
      !Array.isArray(source.files) || !source.files.length ||
      !Array.from(source.files).every(file => typeof file === 'string' && file && !file.includes('\0'))) {
    fail('falta el PR fijado por Crew o no coincide con la política')
  }
  return { ...resolved, source: Object.fromEntries(sourceFields.map(key => [key, source[key]])) }
}

const validBranch = value => typeof value === 'string' && !value.startsWith('-') && !value.startsWith('refs/') &&
  !/[\x00-\x20\x7f~^:?*\[\\]/.test(value) && !value.includes('@{') && !value.includes('..') && !value.endsWith('.') &&
  value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))

const clean = value => (typeof value === 'string' ? value : '').replace(/\r\n?/g, '\n')
  .replace(/[\p{Cc}\p{Cf}]/gu, character => /[\n\t]/.test(character) ? character : '').trim()

// Fetches the exact commits into private refs, so no local branch or tag moves.
function fetchCommits(root, origin, branch, base, expected) {
  const prefix = 'refs/crew/fetch/' + randomUUID()
  const refs = [prefix + '-head', prefix + '-base']
  try {
    try {
      git(root, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', origin,
        'refs/heads/' + branch + ':' + refs[0], 'refs/heads/' + base + ':' + refs[1]],
      { env: networkEnv(), timeout: fetchTimeout })
    } catch {
      fail('no se pudieron traer las ramas del PR desde origin')
    }
    const [head, baseHead] = refs.map(ref => git(root, ['rev-parse', '--verify', ref + '^{commit}']))
    if (head !== expected) fail('la rama del PR cambió mientras se leía. Volvé a iniciar.')
    let mergeBase
    try {
      mergeBase = git(root, ['merge-base', head, baseHead])
    } catch {
      fail('la rama del PR no comparte historia con la base')
    }
    const files = git(root, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', mergeBase, head, '--'],
      { maxBuffer: Infinity }).split('\0').filter(Boolean)
    if (!files.length) fail('el PR no cambia ningún archivo')
    return { head, mergeBase, files }
  } finally {
    for (const ref of refs) git(root, ['update-ref', '-d', ref])
  }
}

// Reads the pull request and refuses anything Crew must not check out or write to.
export function readPullRequest(root, { repository }, number) {
  const origin = pushOrigin(root, repository)
  const repo = api(root, ['--method', 'GET', 'repos/' + repository])
  const pr = api(root, ['--method', 'GET', 'repos/' + repository + '/pulls/' + number])
  const url = 'https://github.com/' + repository.toLowerCase() + '/pull/' + number
  const same = value => value?.full_name?.toLowerCase() === repository.toLowerCase()
  if (!same(repo) || !isLine(repo.default_branch)) fail('el repositorio de GitHub no coincide con la política')
  if (pr?.number !== number || pr.html_url?.toLowerCase() !== url || !same(pr.base?.repo)) {
    fail('GitHub no devolvió el PR #' + number + ' de ' + repository)
  }
  if (pr.state !== 'open') fail('el PR #' + number + ' está cerrado o mergeado')
  if (!same(pr.head?.repo)) fail('la rama del PR #' + number + ' está en otro repositorio (fork)')
  const branch = pr.head.ref
  const base = pr.base.ref
  if (!validBranch(branch) || !validBranch(base) || !objectId(pr.head.sha)) fail('GitHub devolvió una rama o un commit inválido')
  if (branch === base || branch === repo.default_branch) fail('la rama del PR es la base o la rama por defecto')
  if (pr.mergeable === false) fail('el PR #' + number + ' tiene conflictos con la base')
  return {
    number, url, branch, base, ...fetchCommits(root, origin, branch, base, pr.head.sha),
    title: clean(pr.title), body: clean(pr.body),
  }
}

function truncate(text, limit) {
  let size = 0
  let result = ''
  for (const character of text) {
    size += Buffer.byteLength(character, 'utf8')
    if (size > limit) break
    result += character
  }
  return result
}

// The task that validates a pull request. Its title and description are only
// reference text: the policy alone decides scope, checks, flow and permissions.
export function pullRequestContract({ root, policy, id, title, source }) {
  const { scope, pullRequest, context, ...fixed } = policy
  const { title: prTitle, body, ...pinned } = source
  let { commitTitle } = pullRequest
  if (commitTitle?.includes('{ticket}')) {
    const [ticket] = ticketKey.exec(source.branch) ?? ticketKey.exec(prTitle) ?? []
    if (!ticket) fail('commitTitle usa {ticket} y no hay una clave ABC-123 en la rama ni en el título del PR')
    commitTitle = commitTitle.replaceAll('{ticket}', ticket)
  }
  // Only the files of the pull request that the policy allows can be edited.
  const files = source.files.filter(file => {
    try {
      resolveFiles({ root, base: source.head, scope, checks: fixed.checks, files: [file] })
      return true
    } catch (error) {
      if (error instanceof IssueScopeError) return false
      throw error
    }
  })
  const reference = 'Pull request #' + source.number + ', title and description written by its author.\n' +
    'Title: ' + prTitle + '\nDescription:\n' + body
  return {
    ...structuredClone(fixed), id, title, files,
    context: truncate(context ? context + '\n\n' + reference : reference, maxContext),
    pullRequest: { ...pullRequest, ...(commitTitle !== undefined && { commitTitle }), source: pinned },
    workflow: { ...fixed.workflow, criteria: pullRequest.criteria },
  }
}

// Why the validated work is no longer what would be merged, or nothing. The page
// shows these messages as they are, so they use neutral Spanish.
export function pullRequestChange(root, { repository, source }) {
  const pr = api(root, ['--method', 'GET', 'repos/' + repository + '/pulls/' + source.number])
  if (pr?.number !== source.number || typeof pr.state !== 'string' || !objectId(pr.head?.sha)) {
    fail('GitHub no devolvió el PR')
  }
  const outcome = ' No se publicó nada: hay que iniciar otra validación.'
  if (pr.state !== 'open') return 'El PR #' + source.number + ' se cerró o se mergeó.' + outcome
  if (pr.head.sha !== source.head || pr.head.ref !== source.branch) {
    return 'La rama del PR #' + source.number + ' cambió desde que empezó la validación.' + outcome
  }
  if (pr.base?.ref !== source.base) return 'El PR #' + source.number + ' cambió de rama base.' + outcome
}
