import { execFileSync } from 'node:child_process'

const fields = [
  'url', 'state', 'headRefOid', 'baseRefOid', 'headRefName', 'baseRefName',
  'headRepository', 'isCrossRepository', 'isDraft', 'mergeable',
  'reviewDecision', 'statusCheckRollup', 'mergeCommit', 'mergedBy',
].join(',')

const shaPattern = /^[a-f0-9]{40}$/i
const repositoryPattern = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i
const checkFailures = new Set([
  'ACTION_REQUIRED', 'CANCELLED', 'FAILURE', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT',
])
const optionalCheckSuccesses = new Set(['NEUTRAL', 'SKIPPED'])

function isSha(value) {
  return typeof value === 'string' && shaPattern.test(value)
}

function isName(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function matchesUrl(url, repository, number) {
  if (typeof url !== 'string') return false
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]*)$/.exec(url)
  return match !== null && match[0] === url
    && match[1].toLowerCase() === repository.toLowerCase()
    && match[2] === String(number)
}

function evaluateCheck(check, requiredChecks) {
  if (check?.__typename === 'CheckRun') {
    let result = 'pending'
    if (check.status === 'COMPLETED') {
      if (checkFailures.has(check.conclusion)) result = 'failed'
      else if (check.conclusion === 'SUCCESS'
          || (!requiredChecks.includes(check.name) && optionalCheckSuccesses.has(check.conclusion))) result = 'passed'
    }
    return { name: check.name, result }
  }

  if (check?.__typename === 'StatusContext') {
    let result = 'pending'
    if (check.state === 'FAILURE' || check.state === 'ERROR') result = 'failed'
    else if (check.state === 'SUCCESS') result = 'passed'
    return { name: check.context, result }
  }

  return { result: 'pending' }
}

function evaluateCI(rollup, requiredChecks, number, parent) {
  if (!Array.isArray(rollup)) return 'pending'
  const staticNames = []
  const statusNames = []
  for (const name of requiredChecks) {
    const expanded = name.replaceAll('{pr}', String(number)).replaceAll('{baseSha}', parent)
    if (expanded === name) staticNames.push(name)
    else statusNames.push(expanded)
  }

  const checks = rollup.map((check) => evaluateCheck(check, staticNames))
  if (checks.some(({ result }) => result === 'failed')) return 'failed'
  if (checks.some(({ name, result }) => !isName(name) || result !== 'passed')) return 'pending'

  const names = new Set(checks.map(({ name }) => name))
  if (staticNames.some((name) => !names.has(name))) return 'pending'
  const successfulContexts = new Set(rollup
    .filter(check => check?.__typename === 'StatusContext' && check.state === 'SUCCESS')
    .map(check => check.context))
  if (statusNames.some((name) => !successfulContexts.has(name))) return 'pending'
  return checks.length === 0 ? 'none' : 'passed'
}

export function inspectPR(root, pr, parent, requiredChecks = []) {
  const validRepository = typeof pr?.repository === 'string' && repositoryPattern.test(pr.repository)
  const validNumber = Number.isSafeInteger(pr?.number) && pr.number > 0
  const url = validRepository && validNumber && matchesUrl(pr.url, pr.repository, pr.number)
    ? pr.url : null
  const report = (status, ci, reason) => ({ status, ci, reason, url })

  if (!isName(root) || root.includes('\0')
      || url === null
      || !isSha(pr.sha) || !isSha(parent) || !isName(pr.branch) || !isName(pr.base)
      || !Array.isArray(requiredChecks) || [...requiredChecks].some((name) => !isName(name))) {
    return report('blocked', 'pending', 'Argumentos de inspección inválidos.')
  }

  let data
  try {
    data = JSON.parse(execFileSync('gh', [
      'pr', 'view', String(pr.number), '--repo', `github.com/${pr.repository}`, '--json', fields,
    ], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }))
  } catch {
    return report('blocked', 'pending', 'No se pudo consultar el PR en GitHub.')
  }

  const headRepository = data?.headRepository?.nameWithOwner
  if (!matchesUrl(data?.url, pr.repository, pr.number)
      || data.headRefOid !== pr.sha
      || typeof headRepository !== 'string'
      || headRepository.toLowerCase() !== pr.repository.toLowerCase()
      || data.isCrossRepository !== false
      || data.headRefName !== pr.branch || data.baseRefName !== pr.base) {
    return report('blocked', 'pending', 'La identidad del PR no coincide.')
  }

  const ci = evaluateCI(data.statusCheckRollup, requiredChecks, pr.number, parent)
  if (data.state === 'MERGED') {
    const mergeSha = data.mergeCommit?.oid
    if (!isSha(mergeSha)) return report('blocked', ci, 'El PR no tiene un commit de merge verificable.')
    const actor = data.mergedBy
    if (actor?.is_bot !== false || typeof actor.login !== 'string' ||
        !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i.test(actor.login)) {
      return report('blocked', ci, 'GitHub no confirmó que una cuenta humana hizo el merge.')
    }
    return { ...report('merged', ci, 'Merge verificado.'), mergeSha, humanMergeVerified: true }
  }

  if (data.state !== 'OPEN') return report('blocked', ci, 'El PR no está abierto.')
  if (data.baseRefOid !== parent) return report('blocked', ci, 'La base del PR cambió.')
  if (data.isDraft !== false) return report('blocked', ci, 'El PR es un borrador o su estado no está disponible.')
  if (data.mergeable === 'CONFLICTING') return report('blocked', ci, 'El PR tiene conflictos.')
  if (data.reviewDecision === 'CHANGES_REQUESTED') return report('blocked', ci, 'La revisión solicitó cambios.')
  if (ci === 'failed') return report('blocked', ci, 'Fallaron los controles de CI.')
  if (ci === 'pending') return report('pending', ci, 'Hay controles de CI pendientes.')
  if (data.mergeable !== 'MERGEABLE') return report('pending', ci, 'GitHub aún no confirmó si hay conflictos.')
  return report('ready', ci, 'Listo para revisión humana.')
}
