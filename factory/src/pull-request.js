// Validation of an existing pull request. The policy part is trusted
// configuration; the source part is what Crew read and pinned at start.
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  assertUnchanged, buildCommit, captureDeliveryCandidate, hasOperatorApproval, hasReservation, recheckDelivery,
  requireOriginalMode, reserveCommit, verifyCommit,
} from './delivery.js'
import { controlCommands } from './engine.js'
import { events } from './events.js'
import { api, git, networkEnv, PushHookError, PushHookTimeout, pushCandidate, pushOrigin } from './github.js'
import { commitWithHooks, removeCommitRepository } from './hook-commit.js'
import { IssueScopeError, resolveFiles } from './issue-scope.js'
import { runState } from './run-state.js'

const maxContext = 12_000
const ticketKey = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]+-[0-9]+(?![0-9])/
const fetchTimeout = 120_000
const networkTimeout = 30_000
const maxCriteria = 12
const maxTitle = 256
const policyFields = ['repository', 'push', 'commitTitle', 'criteria', 'protectedBranches', 'commitHooks', 'prePush', 'ci']
const longLived = ['main', 'master']

function fail(message) {
  throw new Error('pullRequest: ' + message)
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isLine = value => typeof value === 'string' && !!value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)

// The stage whose onRejected and maxReturns a red CI of the published commit uses.
export const ciReturnStage = flow => flow?.stages.find(stage => stage.type === 'checks' && stage.onRejected)

// Whether to wait for the checks of the published commit, and for how long.
function validateCi(value, push) {
  if (!isRecord(value) || Object.keys(value).some(key => !['minutes', 'requiredChecks'].includes(key))) {
    fail('ci solo admite minutes y requiredChecks')
  }
  const { minutes, requiredChecks } = value
  if (!push) fail('ci requiere push: true')
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) fail('ci.minutes debe ser un entero entre 1 y 180')
  if (requiredChecks !== undefined && (!Array.isArray(requiredChecks) || requiredChecks.length > 20 ||
      new Set(requiredChecks).size !== requiredChecks.length ||
      !Array.from(requiredChecks).every(name => isLine(name) && name.trim() === name && name.length <= 150) ||
      Buffer.byteLength(JSON.stringify(requiredChecks)) > 2000)) {
    fail('ci.requiredChecks debe listar hasta 20 nombres de control sin repetir')
  }
  return { minutes, ...(requiredChecks !== undefined && { requiredChecks: [...requiredChecks] }) }
}

export function validatePullRequestPolicy(value) {
  if (!isRecord(value)) fail('debe ser un objeto')
  const unknown = Object.keys(value).filter(key => !policyFields.includes(key))
  if (unknown.length) fail('campos desconocidos: ' + unknown.join(', '))
  const { repository, push = false, commitTitle, criteria, protectedBranches, commitHooks, prePush, ci } = value
  if (typeof repository !== 'string' || /\s/.test(repository) ||
      !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(repository) ||
      ['/..', '/.'].some(suffix => repository.endsWith(suffix))) {
    fail('repository debe ser propietario/repo')
  }
  if (typeof push !== 'boolean') fail('push debe ser booleano')
  if (commitHooks !== undefined && typeof commitHooks !== 'boolean') fail('commitHooks debe ser booleano')
  if (commitHooks && !push) fail('commitHooks requiere push: true')
  if (prePush !== undefined && prePush !== 'ci') fail('prePush solo admite "ci"')
  if (prePush && !push) fail('prePush requiere push: true')
  if (commitTitle === undefined) {
    if (push) fail('commitTitle es obligatorio con push: true')
  } else if (!isLine(commitTitle) || commitTitle.length > maxTitle) {
    fail('commitTitle debe ser una línea de hasta ' + maxTitle + ' caracteres')
  }
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > maxCriteria ||
      !Array.from(criteria).every(criterion => typeof criterion === 'string' && criterion.trim())) {
    fail('criteria debe tener entre 1 y ' + maxCriteria + ' criterios no vacíos')
  }
  if (protectedBranches !== undefined && (!Array.isArray(protectedBranches) || !Array.from(protectedBranches)
    .every(pattern => typeof pattern === 'string' && validBranch(pattern.replace(/\/\*$/, ''))))) {
    fail('protectedBranches debe listar nombres de rama, exactos o terminados en /*')
  }
  return {
    repository, push, ...(commitTitle !== undefined && { commitTitle }),
    criteria: criteria.map(criterion => criterion.trim()),
    ...(protectedBranches !== undefined && { protectedBranches: [...protectedBranches] }),
    ...(commitHooks !== undefined && { commitHooks }),
    ...(prePush !== undefined && { prePush }),
    ...(ci !== undefined && { ci: validateCi(ci, push) }),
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
    if (head !== expected) fail('la rama del PR cambió mientras se leía. Hay que iniciar de nuevo.')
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

// Crew only pushes to the short-lived branch of a pull request, never to one that
// stays. When in doubt it does not push.
function requireWritableBranch(root, { repository, protectedBranches = [] }, { branch, base }, defaultBranch) {
  const refuse = reason => fail('con push: true no se publica en la rama ' + branch + ' porque ' + reason +
    '. Con push: false se puede validar.')
  if (longLived.includes(branch)) refuse('main y master son ramas permanentes')
  if (branch === base) refuse('es la base del PR')
  if (branch === defaultBranch) refuse('es la rama por defecto')
  if (protectedBranches.some(pattern => pattern.endsWith('/*')
    ? branch.startsWith(pattern.slice(0, -1)) : branch === pattern)) {
    refuse('está en protectedBranches')
  }
  let remote
  try {
    remote = api(root, ['--method', 'GET', 'repos/' + repository + '/branches/' + encodeURIComponent(branch)])
  } catch {
    remote = undefined
  }
  if (remote?.name !== branch || typeof remote.protected !== 'boolean') refuse('no se pudo leer si está protegida en GitHub')
  if (remote.protected) refuse('está protegida en GitHub')
}

function readRepository(root, repository) {
  const repo = api(root, ['--method', 'GET', 'repos/' + repository])
  if (repo?.full_name?.toLowerCase() !== repository.toLowerCase() || !isLine(repo.default_branch)) {
    fail('el repositorio de GitHub no coincide con la política')
  }
  return repo
}

// Reads the pull request and refuses anything Crew must not check out or write to.
export function readPullRequest(root, policy, number) {
  const { repository } = policy
  const origin = pushOrigin(root, repository)
  const repo = readRepository(root, repository)
  const pr = api(root, ['--method', 'GET', 'repos/' + repository + '/pulls/' + number])
  const url = 'https://github.com/' + repository.toLowerCase() + '/pull/' + number
  const same = value => value?.full_name?.toLowerCase() === repository.toLowerCase()
  if (pr?.number !== number || pr.html_url?.toLowerCase() !== url || !same(pr.base?.repo)) {
    fail('GitHub no devolvió el PR #' + number + ' de ' + repository)
  }
  if (pr.state !== 'open') fail('el PR #' + number + ' está cerrado o mergeado')
  if (!same(pr.head?.repo)) fail('la rama del PR #' + number + ' está en otro repositorio (fork)')
  const branch = pr.head.ref
  const base = pr.base.ref
  if (!validBranch(branch) || !validBranch(base) || !objectId(pr.head.sha)) fail('GitHub devolvió una rama o un commit inválido')
  if (branch === base) fail('la rama del PR es la base o la rama por defecto')
  if (pr.mergeable === false) fail('el PR #' + number + ' tiene conflictos con la base')
  if (policy.push) requireWritableBranch(root, policy, { branch, base }, repo.default_branch)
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
      resolveFiles({ root, base: source.head, scope, checks: controlCommands(fixed), files: [file] })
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

// The log has to show that this exact candidate passed every check and then the
// review, and that a person approved whatever a worker wrote in supervised mode.
function requireApproval(history, { task, outcome, lastReview, workerAttempts, plan }) {
  const { candidate } = outcome
  // Before its first worker the worktree is the pull request: any change there was made by nobody Crew knows.
  if (!workerAttempts) fail('la ejecución no lanzó ningún worker, así que no tiene un cambio para publicar')
  const same = isDeepStrictEqual
  const at = history.findLastIndex(event => event.type === 'review-verdict')
  const verdict = history[at]
  const round = history.slice(0, Math.max(at, 0)).findLastIndex(event => event.type === 'verifying')
  const checked = history.slice(round + 1, at).filter(event => event.type === 'checked')
  if (lastReview?.verdict !== 'approved' || !same(lastReview.candidate, candidate) ||
      verdict?.verdict !== 'approved' || !same(verdict.candidate, candidate) || round < 0 ||
      !same(history.findLast(event => event.type === 'review')?.candidate, candidate) ||
      !same(checked.map(event => event.command), task.checks) ||
      checked.some(event => !same(event.candidate, candidate))) {
    fail('el registro no muestra los controles y la revisión aprobada de este candidato')
  }
  if (requireOriginalMode(task, history) === 'supervised' && !hasOperatorApproval(history, plan)) {
    fail('falta la aprobación del plan de corrección')
  }
}

function remoteHead(root, { repository, source }) {
  const ref = 'refs/heads/' + source.branch
  return git(root, ['ls-remote', '--refs', '--', pushOrigin(root, repository), ref],
    { timeout: networkTimeout, env: networkEnv() })
    .split('\n').map(line => line.split('\t')).find(([, name]) => name === ref)?.[0]
}

// Whether the remote branch already holds the commit, even below later ones.
function published(root, pullRequest, sha) {
  const head = remoteHead(root, pullRequest)
  if (head === sha) return true
  if (!head || head === pullRequest.source.head) return false
  const fetched = 'refs/crew/fetch/' + randomUUID()
  try {
    git(root, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
      pushOrigin(root, pullRequest.repository), 'refs/heads/' + pullRequest.source.branch + ':' + fetched],
    { env: networkEnv(), timeout: fetchTimeout })
    git(root, ['merge-base', '--is-ancestor', sha, fetched])
    return true
  } catch {
    return false
  } finally {
    git(root, ['update-ref', '-d', fetched])
  }
}

const moved = 'La rama del PR cambió en el remoto. No se sobrescribió.'
export const delegatedPrePush = 'El hook pre-push no se ejecutó: se delegó al CI del PR.'

// Adds the approved fixes to the pull request branch as one commit on its
// validated head. The branch only advances: its history is never rewritten.
export async function publishToPullRequest({ root, state, save, log, control }) {
  const { task, workspace, outcome } = state
  const pullRequest = task.pullRequest
  const { repository, commitTitle, source } = pullRequest
  const candidate = outcome?.candidate
  const runs = join(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'crew-runs')
  const original = runState(runs, task.id).readInitialPlan()
  if (!pullRequest.push || state.phase !== 'review' || outcome?.type !== 'review' || !objectId(candidate?.tree) ||
      candidate.base !== source.head || workspace.base !== source.head || workspace.branch !== 'crew/' + task.id ||
      !original || !isDeepStrictEqual(original.task, task) || !isDeepStrictEqual(original.workspace, workspace)) {
    fail('falta la aprobación del candidato actual o el contrato original')
  }
  const history = events(runs, task.id)
  requireApproval(history, state)
  // A commit of hooks that was cut short leaves its private repository behind.
  removeCommitRepository(root, task.id)
  const delegated = pullRequest.prePush === 'ci'
  const publishedHead = sha => log({
    type: 'pr-head-verified', sha, branch: source.branch,
    ...(delegated && { prePush: 'ci', message: delegatedPrePush }),
  })
  const identity = {
    candidate, run: task.id, target: { repository, branch: source.branch, number: source.number },
  }
  const saved = state.pullRequestDelivery
  if (saved) {
    reserveCommit(root, workspace, identity, saved, history)
    verifyCommit(root, saved.sha, candidate)
    // The send can have arrived before Crew recorded it.
    if (published(root, pullRequest, saved.sha)) {
      publishedHead(saved.sha)
      return
    }
  }
  // Nothing is sent once the pull request is not the one that was validated.
  const requireSamePR = () => {
    if (remoteHead(root, pullRequest) !== source.head) throw new Error(moved)
    const changed = pullRequestChange(root, pullRequest)
    if (changed) throw new Error(changed)
    requireWritableBranch(root, pullRequest, source, readRepository(root, repository).default_branch)
  }
  requireSamePR()
  let expected = captureDeliveryCandidate(root, workspace)
  if (!isDeepStrictEqual(expected.candidate, candidate) || !isDeepStrictEqual(expected.files, outcome.files) ||
      expected.files.some(file => !task.files.includes(file))) {
    fail('el worktree difiere del candidato aprobado')
  }
  await recheckDelivery({ root, task, checks: task.checks, workspace, expected, control, log })
  const verifyCandidate = () => assertUnchanged(root, workspace, expected)
  // A recorded commit is sent as it is: a hook may stamp something else the next time.
  let hooked
  if (pullRequest.commitHooks && !saved && !hasReservation(root, identity)) {
    ({ sha: hooked, expected } = await commitWithHooks(
      { root, workspace, expected, head: source.head, title: commitTitle, run: task.id, control }))
  }
  const { sha } = saved ?? reserveCommit(root, workspace, identity, undefined, history, () => {
    const commit = hooked ?? buildCommit(root, workspace, candidate, expected.files, commitTitle)
    verifyCandidate()
    return { identity, sha: commit }
  })
  verifyCommit(root, sha, candidate)
  if (!saved) {
    state.pullRequestDelivery = { sha }
    save()
    log({ type: 'delivery-commit-saved', sha })
  }
  // The checks can take long enough for someone to push.
  requireSamePR()
  verifyCandidate()
  if (delegated) log({ type: 'pre-push-delegated', sha, branch: source.branch, message: delegatedPrePush })
  try {
    pushCandidate(root, { repository, branch: source.branch }, null, sha, `
import { assertUnchanged } from ${JSON.stringify(new URL('./delivery.js', import.meta.url).href)}
assertUnchanged(...${JSON.stringify([resolve(root), workspace, expected])})
`, source.head, { delegated })
  } catch (error) {
    if (error instanceof PushHookTimeout) {
      // The policy is pinned in the run, so the option only applies to a new validation.
      throw new PushHookError(error.message + ' Si el CI del PR ejecuta esa misma validación, inicia otra con ' +
        'task.pullRequest.prePush: "ci" en la política.')
    }
    if (error instanceof PushHookError) throw error
    if (!published(root, pullRequest, sha)) {
      if (remoteHead(root, pullRequest) !== source.head) throw new Error(moved)
      throw error
    }
  }
  if (!published(root, pullRequest, sha)) throw new Error('El envío no publicó el commit en la rama del PR')
  publishedHead(sha)
}
