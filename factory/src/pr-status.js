import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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

// Use only contract names and recognized conclusions. The ordinary CI
// rollup remains authoritative for publication and dependency acceptance.
function assessRepair(rollup, requiredChecks, number, parent) {
  if (!Array.isArray(rollup)) return {}
  const contracts = new Map()
  for (const name of requiredChecks) {
    const expanded = name.replaceAll('{pr}', String(number)).replaceAll('{baseSha}', parent)
    if (contracts.has(expanded)) return {}
    contracts.set(expanded, { name, contextOnly: expanded !== name })
  }
  const seen = new Set()
  const failures = []
  let waiting = false
  for (const check of rollup) {
    const { name, result } = evaluateCheck(check, [...contracts.keys()])
    if (!isName(name) || seen.has(name)) return {}
    seen.add(name)
    const contract = contracts.get(name)
    if (contract?.contextOnly && check.__typename !== 'StatusContext') return {}
    if (result === 'pending') {
      const inFlight = check.__typename === 'CheckRun'
        ? ['QUEUED', 'IN_PROGRESS', 'REQUESTED', 'WAITING', 'PENDING'].includes(check.status)
        : ['PENDING', 'EXPECTED'].includes(check.state)
      if (!inFlight) return {}
      waiting = true
    }
    if (result === 'failed') {
      const conclusion = check.__typename === 'CheckRun' ? check.conclusion : check.state
      if (!contract || conclusion !== 'FAILURE' || contract.name.length > 256 || failures.length === 32) return {}
      failures.push({ name: contract.name, conclusion })
    }
  }
  if (waiting || [...contracts.keys()].some(name => !seen.has(name))) return { waiting: true }
  if (!failures.length) return { passed: true }
  return { facts: failures.sort((a, b) => a.name.localeCompare(b.name)) }
}

export const unavailable = 'No se pudo consultar el PR en GitHub.'
export const closed = 'El PR no está abierto.'

export function repairFacts(rollup, requiredChecks, number, parent) {
  return assessRepair(rollup, requiredChecks, number, parent).facts ?? null
}

const maxReceiptBytes = 256 * 1024
const llmlintReceiptVersion = 1
const llmlintAdvisoryRules = new Set([
  'docs_match_implementation',
  'architecture_covers_main_components',
  'vision_status_is_current',
  'user_facing_changes_are_documented',
  'plans_match_the_change',
])

function validFailureTotals(totals, failures) {
  if (typeof totals !== 'string') return false
  const match = /^T(\d{1,8}) A(\d{1,8}) F(\d{1,8}) O(\d{1,8}) N(\d{1,8}) I(\d{1,8})$/.exec(totals)
  if (!match) return false
  const [total, ...counts] = match.slice(1).map(Number)
  return total === counts.reduce((sum, count) => sum + count, 0) && counts[1] === failures
}

// The standalone Crew auditor publishes a summary remotely and keeps its
// structured verdict in a private, revision-keyed local receipt.
export function llmlintAdvisories(root, pr, parent, facts, files, home = homedir()) {
  const name = 'Crew llmlint #{pr} · {baseSha}'
  if (typeof pr.repository !== 'string' || !repositoryPattern.test(pr.repository) ||
      !Number.isSafeInteger(pr.number) || pr.number < 1 ||
      !isSha(parent) || !isSha(pr.sha) || !facts.some(fact => fact.name === name && fact.conclusion === 'FAILURE')) return null

  const repository = pr.repository.toLowerCase()
  const repositoryKey = createHash('sha256').update(repository).digest('hex')
  const filename = `${pr.number}-${parent}-${pr.sha}.json`
  return readAdvisories(join(home, '.crew-audit-prs-' + repositoryKey, filename), false) ??
    readAdvisories(join(home, '.crew-audit-prs-' + repository.replace('/', '-'), filename), true)

  function readAdvisories(file, requireRepository) {
    const isPrivate = info => info.uid === process.getuid() && !(info.mode & 0o077)
    try {
      const dir = lstatSync(dirname(file))
      if (!dir.isDirectory() || !isPrivate(dir)) return null
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      let receipt
      try {
        const info = fstatSync(fd)
        if (!info.isFile() || !isPrivate(info) || info.size > maxReceiptBytes) return null
        const bytes = Buffer.alloc(Math.min(info.size + 1, maxReceiptBytes))
        const length = readSync(fd, bytes)
        if (length !== info.size || fstatSync(fd).size !== info.size) return null
        receipt = JSON.parse(bytes.subarray(0, length))
      } finally {
        closeSync(fd)
      }
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null
      const versioned = Object.hasOwn(receipt, 'version')
      if (versioned && receipt.version !== llmlintReceiptVersion) return null
      // Only a legacy unversioned receipt in the repository-hashed directory
      // may omit the repository field.
      if ((versioned || requireRepository || Object.hasOwn(receipt, 'repository')) &&
          (typeof receipt?.repository !== 'string' || receipt.repository.toLowerCase() !== repository)) return null
      const result = receipt?.result
      const ids = result?.failed
      if (receipt?.posted !== true || receipt.context !== `Crew llmlint #${pr.number} · ${parent}` ||
          result?.state !== 'failure' || !Array.isArray(ids) || ids.length < 1 || ids.length > 64 ||
          !validFailureTotals(result.totals, ids.length) || new Set(ids).size !== ids.length ||
          ids.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) ||
          ids.every(id => llmlintAdvisoryRules.has(id))) return null

      const prefix = repository === 'fyso-dev/crew-framework' ? 'factory/' : ''
      const policy = ['llmlint.pr.yml', 'llmlint.yml', 'oneharness.toml'].map(file => [
        file, execFileSync('git', ['--no-replace-objects', 'show', parent + ':' + prefix + file], {
          cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024, timeout: 5_000,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
        }).toString('base64'),
      ])
      const digest = createHash('sha256').update(JSON.stringify(policy)).digest('hex')
      if (receipt.policy !== digest) return null
      const locations = []
      const seen = new Set()
      for (const rule of ids) {
        const references = result.locations?.[rule]
        if (!Array.isArray(references)) continue
        for (const reference of references) {
          const { file, line } = reference ?? {}
          if (typeof file !== 'string' || file.length > 200 || /[^a-zA-Z0-9_./-]/.test(file) ||
              file.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part)) ||
              !files.includes(file) || !Number.isSafeInteger(line) || line < 1 || line > 1_000_000) continue
          const key = JSON.stringify([rule, file, line])
          if (seen.has(key)) continue
          seen.add(key)
          locations.push({ rule, file, line })
          if (locations.length === 20) return { ids, locations }
        }
      }
      return { ids, locations }
    } catch {
      return null
    }
  }
}

export function inspectPR(root, pr, parent, requiredChecks = [], { repair = false, validateCI = false, previousHead } = {}) {
  const validRepository = typeof pr?.repository === 'string' && repositoryPattern.test(pr.repository)
  const validNumber = Number.isSafeInteger(pr?.number) && pr.number > 0
  const url = validRepository && validNumber && matchesUrl(pr.url, pr.repository, pr.number)
    ? pr.url : null
  let validatedCI = false
  const report = (status, ci, reason) => ({
    status, ci, reason, url, ...(validateCI && validatedCI && { invalidCI: false }),
  })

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
    return report('blocked', 'pending', unavailable)
  }

  const staleHead = repair && isSha(previousHead) && data?.headRefOid === previousHead && previousHead !== pr.sha
  const headRepository = data?.headRepository?.nameWithOwner
  if (!matchesUrl(data?.url, pr.repository, pr.number)
      || (data.headRefOid !== pr.sha && !staleHead)
      || typeof headRepository !== 'string'
      || headRepository.toLowerCase() !== pr.repository.toLowerCase()
      || data.isCrossRepository !== false
      || data.headRefName !== pr.branch || data.baseRefName !== pr.base) {
    return report('blocked', 'pending', 'La identidad del PR no coincide.')
  }

  const ci = evaluateCI(data.statusCheckRollup, requiredChecks, pr.number, parent)
  if (!staleHead && data.state === 'MERGED') {
    const mergeSha = data.mergeCommit?.oid
    if (!isSha(mergeSha)) return report('blocked', ci, 'El PR no tiene un commit de merge verificable.')
    const actor = data.mergedBy
    if (actor?.is_bot !== false || typeof actor.login !== 'string' ||
        !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/i.test(actor.login)) {
      return report('blocked', ci, 'GitHub no confirmó que una cuenta humana hizo el merge.')
    }
    if ((repair || validateCI) && ci === 'passed' &&
        !assessRepair(data.statusCheckRollup, requiredChecks, pr.number, parent).passed) {
      return {
        ...report('merged', 'pending', 'La evidencia de CI es inválida o ambigua.'),
        mergeSha, humanMergeVerified: true, invalidCI: true,
      }
    }
    validatedCI = ci !== 'pending' || (validateCI &&
      assessRepair(data.statusCheckRollup, requiredChecks, pr.number, parent).waiting === true)
    return { ...report('merged', ci, 'Merge verificado.'), mergeSha, humanMergeVerified: true }
  }

  if (data.state !== 'OPEN') return report('blocked', ci, closed)
  if (data.baseRefOid !== parent) return report('blocked', ci, 'La base del PR cambió.')
  if (data.isDraft !== false) return report('blocked', ci, 'El PR es un borrador o su estado no está disponible.')
  if (data.mergeable === 'CONFLICTING') return report('blocked', ci, 'El PR tiene conflictos.')
  if (data.reviewDecision === 'CHANGES_REQUESTED') return report('blocked', ci, 'La revisión solicitó cambios.')
  if (repair && ![null, '', 'APPROVED', 'REVIEW_REQUIRED'].includes(data.reviewDecision)) {
    return report('blocked', ci, 'GitHub no confirmó el estado de la revisión.')
  }
  if (staleHead) {
    return { ...report('pending', 'pending', 'GitHub aún no confirma el nuevo head del PR.'), headPending: true }
  }
  validatedCI = ci !== 'pending'
  if ((repair && ci === 'failed') || ((repair || validateCI) && (ci === 'pending' || ci === 'passed'))) {
    const { facts, waiting, passed } = assessRepair(data.statusCheckRollup, requiredChecks, pr.number, parent)
    if ((ci === 'pending' && !waiting) || (ci === 'passed' && !passed)) {
      return { ...report('blocked', ci, 'La evidencia de CI es inválida o ambigua.'), invalidCI: true, ...(repair && { open: true }) }
    }
    if (waiting) validatedCI = true
    if (data.mergeable === 'UNKNOWN' && ci === 'failed' && (facts || waiting)) {
      return {
        ...report('blocked', ci, 'Falló la CI requerida y GitHub aún no confirmó si hay conflictos.'),
        mergeabilityPending: true, open: true,
      }
    }
    if (data.mergeable === 'MERGEABLE' && ci === 'failed') {
      if (facts) return { ...report('blocked', ci, 'Fallaron controles requeridos de CI.'), facts, open: true }
      if (waiting) return { ...report('blocked', ci, 'Hay controles de CI pendientes.'), waiting, open: true }
    }
  }
  if (ci === 'failed') return {
    ...report('blocked', ci, 'Fallaron los controles de CI.'), ...(repair && { open: true }),
  }
  if (ci === 'pending') return {
    ...report('pending', ci, 'Hay controles de CI pendientes.'),
    ...(repair && { open: true }),
  }
  if (data.mergeable !== 'MERGEABLE') return {
    ...report('pending', ci, 'GitHub aún no confirmó si hay conflictos.'),
    ...(repair && data.mergeable === 'UNKNOWN' && { open: true }),
  }
  return { ...report('ready', ci, 'Listo para revisión humana.'), ...(repair && { open: true }) }
}
