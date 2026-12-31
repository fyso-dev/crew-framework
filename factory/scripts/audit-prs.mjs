import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, chmodSync, closeSync, constants, fstatSync, mkdirSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = fileURLToPath(new URL('..', import.meta.url))
const repository = 'fyso-dev/crew-framework'
const repo = 'repos/' + repository
const remote = 'https://github.com/' + repository + '.git'
const policy = ['llmlint.pr.yml', 'llmlint.yml', 'oneharness.toml']
const shaPattern = /^[a-f0-9]{40}$/
const maxOutput = 16 * 1024 * 1024
const rulePattern = /^[a-zA-Z0-9_-]{1,80}$/
const receiptVersion = 1
const maxReceiptBytes = 256 * 1024
const advisoryRules = new Set([
  'docs_match_implementation',
  'architecture_covers_main_components',
  'vision_status_is_current',
  'user_facing_changes_are_documented',
  'plans_match_the_change',
])
const counters = ['total', 'passed', 'failed', 'skipped', 'not_relevant', 'ignored', 'errored']
const outcomes = new Map([
  ['pass', 'passed'], ['fail', 'failed'], ['skipped', 'skipped'],
  ['not_relevant', 'not_relevant'], ['ignored', 'ignored'],
])

// Allow only the environment needed by Git and the local judge.
const judgeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LC_[A-Z_]+|TERM|CODEX_HOME|XDG_(CONFIG|DATA|CACHE|STATE)_HOME)$/.test(key)))
judgeEnv.PATH = (judgeEnv.PATH ?? '/usr/bin:/bin').split(delimiter).filter(isAbsolute).join(delimiter) ||
  '/usr/bin:/bin'
// Resolve trusted local paths before the judge gets its temporary HOME.
const judgePaths = {
  CODEX_HOME: resolve(process.env.CODEX_HOME || join(homedir(), '.codex')),
  npm_config_cache: resolve(process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || join(homedir(), '.npm')),
}
const gitEnv = {
  ...judgeEnv,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TEMPLATE_DIR: '',
  GIT_TERMINAL_PROMPT: '0',
}

class AuditError extends Error {}

function run(command, args, { cwd = root, env, codes = [0], input, timeout = 120_000 } = {}) {
  const result = spawnSync(command, args, { cwd, env, input, timeout, maxBuffer: 16 * 1024 * 1024 })
  if (result.error || !codes.includes(result.status)) {
    throw new AuditError(`Falló ${command} (${result.status ?? 'sin código de salida'}).`)
  }
  return result
}

function decode(buffer) {
  try {
    return JSON.parse(buffer.toString())
  } catch {
    throw new AuditError('Respuesta JSON inválida.')
  }
}

function gh(endpoint, ...args) {
  return decode(run('gh', ['api', '--hostname', 'github.com', endpoint, ...args], {
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  }).stdout)
}

function git(cwd, args, options = {}) {
  return run('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
    '-c', 'http.followRedirects=false', ...args,
  ], { cwd, env: gitEnv, ...options }).stdout
}

function auditLayout() {
  const prefix = git(root, ['rev-parse', '--show-prefix']).toString().trim()
  if (prefix && prefix !== 'factory/') throw new AuditError('Ruta de la Factory inesperada.')
  const workflows = prefix
    ? ['.github/workflows/factory-llmlint.yml', '.github/workflows/factory-tests.yml']
    : ['.github/workflows/llmlint.yml', '.github/workflows/tests.yml']
  return { prefix, workflows }
}

function prNumber(value) {
  return Number.isSafeInteger(value) && value > 0
}

function revision(pr, number) {
  if (pr?.number !== number || !['open', 'closed'].includes(pr.state)) {
    throw new AuditError('Respuesta de PR inválida.')
  }
  if (pr.state === 'closed') return null
  const base = pr.base?.sha
  const head = pr.head?.sha
  if (typeof base !== 'string' || !shaPattern.test(base) ||
      typeof head !== 'string' || !shaPattern.test(head) ||
      pr.base?.repo?.full_name !== repository) {
    throw new AuditError('Repositorio base o SHA del PR inválido.')
  }
  return { number, base, head, key: `${number}-${base}-${head}` }
}

function approvedPolicy() {
  const commit = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim()
  const { prefix, workflows } = auditLayout()
  const approved = new Map(policy.map(file => {
    const name = prefix + file
    const entry = git(root, ['ls-tree', '--full-tree', commit, '--', name]).toString()
    if (!/^100644 blob [a-f0-9]{40}\t/.test(entry)) {
      throw new AuditError('Falta un archivo regular de política aprobada en HEAD.')
    }
    return [name, git(root, ['show', `${commit}:${name}`])]
  }))
  const settings = approved.get(prefix + 'oneharness.toml').toString().split('\n')
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  if (settings.length !== 1 || !/^mode\s*=\s*"read-only"$/.test(settings[0])) {
    throw new AuditError('La política aprobada debe fijar el modo de solo lectura.')
  }
  return { files: approved, prefix, workflows, digest: createHash('sha256').update(
    JSON.stringify([...approved].map(([name, content]) => [name.slice(prefix.length), content.toString('base64')])),
  ).digest('hex') }
}

function fetchRevision(snapshot, { number, base, head }) {
  git(snapshot, [
    '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
    remote, `+${base}:refs/audit/base`, `+refs/pull/${number}/head:refs/audit/head`,
  ], { env: { ...gitEnv, GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
    GH_PROMPT_DISABLED: '1' } })
  const refs = git(snapshot, ['rev-parse', 'refs/audit/base^{commit}', 'refs/audit/head^{commit}'])
    .toString().trim().split('\n')
  if (refs[0] !== base || refs[1] !== head) throw new AuditError('Las referencias del PR cambiaron.')
  git(snapshot, ['merge-base', base, head])
}

function prepare(snapshot, rev, approved) {
  git(snapshot, ['init', '--quiet', '--object-format=sha1', '--template='])
  fetchRevision(snapshot, rev)
  const { prefix, workflows } = approved
  for (const [name, content] of approved.files) {
    const entry = git(snapshot, ['ls-tree', rev.base, '--', name]).toString()
    if (!/^100644 blob [a-f0-9]{40}\t/.test(entry) ||
        !git(snapshot, ['show', `${rev.base}:${name}`]).equals(content)) {
      throw new AuditError('La política de la base difiere de la política aprobada en HEAD.')
    }
  }

  // Materialize source files and inert inputs for committed rules. Keep the complete Git
  // objects and index for history, without installing head-side configuration.
  const tree = git(snapshot, ['ls-tree', '-rz', rev.head])
  const entries = new TextDecoder('utf-8', { fatal: true }).decode(tree).split('\0')
  const paths = []
  for (const entry of entries.slice(0, -1)) {
    const match = /^(100644|100755) blob [a-f0-9]{40}\t([^\x00-\x1f\x7f\\:]+)$/.exec(entry)
    if (!match) throw new AuditError('El PR contiene enlaces, submódulos o rutas incompatibles.')
    const path = match[2]
    const parts = path.split('/')
    if (parts.some(part => !part || part === '.' || part === '..' ||
        /^(\.git|\.gitattributes)$/i.test(part))) {
      throw new AuditError('El PR contiene rutas o atributos Git incompatibles.')
    }
    if (workflows.includes(path)) {
      paths.push(path)
      continue
    }
    if (parts.some(part =>
        /^\.(agents|claude|codex|cursor|gemini|github|vscode|config|npmrc|mcp\.json|env(?:\..*)?)$/i.test(part) ||
        /^(AGENTS(?:\.override)?|CLAUDE|GEMINI)\.md$/i.test(part) ||
        /^(llmlint(?:\.pr)?\.ya?ml|oneharness\.toml)$/i.test(part))) continue
    if (!path.startsWith(prefix)) continue
    const local = path.slice(prefix.length)
    if (/^(bin|src|test|tasks|scripts|evals|docs\/changes)\//.test(local) ||
        local.endsWith('.md') || local === 'package.json') {
      paths.push(path)
    }
  }

  git(snapshot, ['update-ref', '--no-deref', 'HEAD', rev.head])
  git(snapshot, ['read-tree', rev.head])
  if (paths.length) {
    git(snapshot, ['checkout-index', '-z', '--stdin'], { input: paths.join('\0') + '\0' })
  }
  for (const name of workflows.filter(name => paths.includes(name))) {
    chmodSync(join(snapshot, name), 0o644)
  }
  if (prefix) mkdirSync(join(snapshot, prefix), { recursive: true })
  for (const [name, content] of approved.files) {
    writeFileSync(join(snapshot, name), content, { flag: 'wx', mode: 0o400 })
  }
}

const maxRuleLocations = 20
const verdictFields = new Set(['state', 'totals', 'failed', 'locations'])

function validLocation({ file, line }) {
  return typeof file === 'string' && file.length <= 200 && !/[^a-zA-Z0-9_./-]/.test(file) &&
    file.split('/').every(part => part && part !== '.' && part !== '..' && !/^\.git$/i.test(part)) &&
    Number.isSafeInteger(line) && line >= 1 && line <= 1_000_000
}

function ruleLocations(violations, scope, prefix) {
  const locations = []
  for (const { file, line } of violations ?? []) {
    if (!validLocation({ file, line })) continue
    const path = join(scope, file)
    try {
      if (!lstatSync(path).isFile() || realpathSync(path) !== path) continue
    } catch {
      continue
    }
    locations.push({ file: prefix + file, line })
    if (locations.length === maxRuleLocations) break
  }
  return locations
}

function classify(failed) {
  return failed.some(id => !advisoryRules.has(id)) ? 'failure' : 'success'
}

function validReceiptLocations(locations, failed) {
  if (locations === undefined) return true
  if (!locations || typeof locations !== 'object' || Array.isArray(locations)) return false
  const entries = Object.entries(locations)
  const failedRules = new Set(failed)
  return entries.length > 0 && entries.every(([id, references]) =>
    failedRules.has(id) && Array.isArray(references) &&
    references.length > 0 && references.length <= maxRuleLocations &&
    references.every(reference => reference && typeof reference === 'object' &&
      !Array.isArray(reference) && Object.keys(reference).length === 2 && validLocation(reference)))
}

function validVerdict(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      Object.keys(result).some(key => !verdictFields.has(key)) ||
      typeof result.totals !== 'string' || !Array.isArray(result.failed) ||
      result.failed.some(id => typeof id !== 'string' || !rulePattern.test(id)) ||
      new Set(result.failed).size !== result.failed.length) return false
  const totals = /^T(\d{1,8}) A(\d{1,8}) F(\d{1,8}) O(\d{1,8}) N(\d{1,8}) I(\d{1,8})$/.exec(result.totals)
  if (!totals) return false
  const [total, ...counts] = totals.slice(1).map(Number)
  return total === counts.reduce((sum, count) => sum + count, 0) &&
    counts[1] === result.failed.length && result.state === classify(result.failed) &&
    validReceiptLocations(result.locations, result.failed)
}

const receiptFields = new Set(['version', 'repository', 'result', 'posted', 'context', 'policy'])

function validReceipt(record, context) {
  return record?.version === receiptVersion &&
    Object.keys(record).every(key => receiptFields.has(key)) &&
    record.repository === repository &&
    typeof record.posted === 'boolean' &&
    record.context === (record.posted ? context : undefined) &&
    typeof record.policy === 'string' && /^[a-f0-9]{64}$/.test(record.policy) &&
    validVerdict(record.result)
}

function plannedRules(plan) {
  const invalid = () => new AuditError('Plan de llmlint incompleto o inválido.')
  if (!Array.isArray(plan?.agents) ||
      (Object.hasOwn(plan, 'skipped') && !Array.isArray(plan.skipped))) throw invalid()
  const active = new Set()
  const skipped = new Set()
  const add = (ids, id) => {
    if (typeof id !== 'string' || !rulePattern.test(id)) throw invalid()
    ids.add(id)
  }
  for (const agent of plan.agents) {
    if (!Array.isArray(agent?.judges)) throw invalid()
    for (const judge of agent.judges) {
      if (!Array.isArray(judge?.batches)) throw invalid()
      for (const batch of judge.batches) {
        if (!Array.isArray(batch?.rules)) throw invalid()
        for (const id of batch.rules) add(active, id)
      }
    }
  }
  for (const skip of plan.skipped ?? []) {
    if (active.has(skip?.rule)) throw invalid()
    add(skipped, skip?.rule)
  }
  return { active, skipped }
}

function verdict(result, scope, prefix) {
  const { summary, rules, errors, plan } = decode(result.stdout) ?? {}
  if (!summary || !Array.isArray(rules) || !Array.isArray(errors) || errors.length ||
      counters.some(key => !Number.isSafeInteger(summary[key]) || summary[key] < 0) ||
      summary.errored || summary.total !== rules.length) {
    throw new AuditError('Informe llmlint incompleto o con errores.')
  }
  const counts = Object.fromEntries([...outcomes.values()].map(key => [key, 0]))
  const failed = []
  const locations = []
  const seen = new Set()
  for (const rule of rules) {
    const key = outcomes.get(rule?.outcome)
    if (!key || typeof rule.name !== 'string' || !rulePattern.test(rule.name) || seen.has(rule.name)) {
      throw new AuditError('Regla inválida o duplicada en el informe llmlint.')
    }
    if (Object.hasOwn(rule, 'violations') && (!Array.isArray(rule.violations) ||
        rule.violations.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry)))) {
      throw new AuditError('Lista de hallazgos inválida en el informe llmlint.')
    }
    seen.add(rule.name)
    counts[key]++
    if (key === 'failed') {
      failed.push(rule.name)
      const references = ruleLocations(rule.violations, scope, prefix)
      if (references.length) locations.push([rule.name, references])
    }
  }
  if (Object.entries(counts).some(([key, count]) => summary[key] !== count) ||
      result.status !== (failed.length ? 1 : 0)) {
    throw new AuditError('El código de salida y los totales de llmlint no coinciden.')
  }
  const { active, skipped } = plannedRules(plan)
  if (active.size + skipped.size !== seen.size || rules.some(rule =>
    !(rule.outcome === 'skipped' ? skipped : active).has(rule.name))) {
    throw new AuditError('Las reglas del informe de llmlint no coinciden con el plan.')
  }
  const totals = `T${summary.total} A${summary.passed} F${summary.failed} O${summary.skipped} N${summary.not_relevant} I${summary.ignored}`
  return { state: classify(failed), totals, failed,
    ...(locations.length ? { locations: Object.fromEntries(locations) } : {}) }
}

async function evaluate(rev, approved, lock, path) {
  // A later pass can recover this workspace after the owner and judge exit.
  const workspace = join(lock, 'workspace')
  try {
    const snapshot = join(workspace, 'snapshot')
    const home = join(workspace, 'home')
    mkdirSync(snapshot, { recursive: true })
    mkdirSync(home, { mode: 0o700 })
    prepare(snapshot, rev, approved)
    // oneharness resolves its config from the npx working directory.
    writeFileSync(join(home, 'oneharness.toml'), approved.files.get(approved.prefix + 'oneharness.toml'),
      { flag: 'wx', mode: 0o400 })
    return await judge(snapshot, rev, lock, home, path, approved.digest)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

function description(rev, result) {
  const prefix = `Base ${rev.base.slice(0, 12)} · `
  if (result.state === 'error') return prefix + 'Error reintentable · totales e IDs sin verificar'
  const blocking = result.failed.filter(id => !advisoryRules.has(id))
  const advisory = result.failed.filter(id => advisoryRules.has(id))
  const ordered = [...blocking, ...advisory]
  let message = prefix + result.totals
  if (advisory.length) message += ` · ${advisory.length} avisos`
  for (const [index, id] of ordered.entries()) {
    const next = message + (index ? ',' : ' · ') + id
    const remaining = ordered.length - index - 1
    if (next.length + (remaining ? String(remaining).length + 2 : 0) > 140) {
      return message + ` +${remaining + 1}`
    }
    message = next
  }
  return message
}

function readReceipt(path) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ELOOP') throw new AuditError('Registro local incompatible.')
    throw error
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > maxReceiptBytes) {
      throw new AuditError('Registro local incompatible o superior a 256 KiB.')
    }
    const bytes = Buffer.alloc(Math.min(info.size + 1, maxReceiptBytes))
    const length = readSync(fd, bytes)
    if (length !== info.size || fstatSync(fd).size !== info.size) {
      throw new AuditError('El registro local cambió durante la lectura.')
    }
    return decode(bytes.subarray(0, length))
  } finally {
    closeSync(fd)
  }
}

function receiptFits(record) {
  return Buffer.byteLength(JSON.stringify(record)) <= maxReceiptBytes
}

function fitVerdict(result, policy, context) {
  // Reserve space for both forms before saving a pending verdict or posting.
  const fits = result => receiptFits({ version: receiptVersion, repository, result, posted: true, context, policy })
  if (fits(result)) return result
  const { state, totals, failed } = result
  const compact = { state, totals, failed }
  if (fits(compact)) return compact
  throw new AuditError('El veredicto de llmlint excedió el límite de 256 KiB.')
}

function save(path, record) {
  const content = JSON.stringify(record)
  if (Buffer.byteLength(content) > maxReceiptBytes) throw new AuditError('El registro local excedió el límite de 256 KiB.')
  const temporary = path + '.tmp'
  // The directory and pass lock are shared across invocations of this repo.
  rmSync(temporary, { force: true })
  writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 })
  renameSync(temporary, path)
}

function* pendingRecords(state, number) {
  for (const name of readdirSync(state, { withFileTypes: true })) {
    if (!name.isFile()) continue
    const match = /^([1-9][0-9]*)-[a-f0-9]{40}-[a-f0-9]{40}[.]json$/.exec(name.name)
    if (!match || !prNumber(Number(match[1])) || (number !== undefined && Number(match[1]) !== number)) continue
    const path = join(state, name.name)
    let record
    try {
      record = readReceipt(path)
    } catch (error) {
      if (!(error instanceof AuditError) && error.code !== 'ENOENT') throw error
      continue
    }
    if (record?.posted === false) yield { number: Number(match[1]), name: name.name, path }
  }
}

function discardStalePending(state, number, currentKey) {
  for (const pending of pendingRecords(state, number)) {
    if (pending.name !== currentKey + '.json') rmSync(pending.path, { force: true })
  }
}

function latestStatus(rev, context) {
  const pages = gh(`${repo}/commits/${rev.head}/statuses?per_page=100`, '--paginate', '--slurp')
  if (!Array.isArray(pages) || !pages.every(page => Array.isArray(page) &&
      page.every(status => typeof status?.context === 'string' && typeof status.state === 'string'))) {
    throw new AuditError('Respuesta de estados inválida.')
  }
  // GitHub orders commit statuses newest first. Only the latest status for
  // this PR and base is visible as the current verdict.
  return pages.flat().find(status => status.context === context)
}

async function audit(number, state, approved, lock) {
  const endpoint = `${repo}/pulls/${number}`
  const rev = revision(gh(endpoint), number)
  discardStalePending(state, number, rev?.key)
  if (!rev) return
  const path = join(state, rev.key + '.json')
  const context = `Crew llmlint #${number} · ${rev.base}`
  let record
  try {
    record = readReceipt(path)
    if (!validReceipt(record, context)) {
      throw new AuditError('Veredicto local inválido.')
    }
  } catch (error) {
    if (error instanceof AuditError) {
      console.error(`PR #${number}: ${safeMessage(error)} Se vuelve a evaluar.`)
      record = undefined
    } else if (error.code !== 'ENOENT') {
      throw error
    }
  }
  const priorRecord = record
  if (record?.policy !== approved.digest) record = undefined
  const cachedVerdict = record?.result
  if (record?.posted) {
    report(rev, record.result, ' · revisión ya registrada')
    return record.result.state !== 'success'
  }
  let result
  try {
    result = record
      ? fitVerdict(record.result, approved.digest, context)
      : await evaluate(rev, approved, lock, path)
  } catch (error) {
    console.error(`PR #${number}: ${safeMessage(error)} Se puede reintentar.`)
    result = { state: 'error' }
  }
  // A prior POST may already be visible even if the local receipt was lost
  // or had to be replaced by a fresh evaluation.
  const isError = result.state === 'error'
  const latest = latestStatus(rev, context)
  const alreadyPublished = latest?.state === result.state && latest.description === description(rev, result)
  const current = revision(gh(endpoint), number)
  if (current?.key !== rev.key) {
    discardStalePending(state, number, current?.key)
    console.log(`PR #${number}: resultado obsoleto, se descartó la publicación.`)
    return
  }
  if (approvedPolicy().digest !== approved.digest) {
    throw new AuditError('Se omitió la publicación porque cambió la política aprobada.')
  }
  // After a failed evaluation, preserve success only with a matching receipt.
  const hasPublishedVerdict = latest?.state === 'failure' ||
    (latest?.state === 'success' && cachedVerdict?.state === 'success' &&
      latest.description === description(rev, cachedVerdict))
  if (isError && (hasPublishedVerdict || (!latest && cachedVerdict))) {
    report(rev, result, hasPublishedVerdict || record?.posted
      ? ' · se conservó el veredicto publicado' : ' · se conservó el veredicto local')
    return true
  }
  if (!alreadyPublished) {
    if (isError && latest?.state === 'success' && priorRecord?.posted &&
        priorRecord.result.state === 'success') {
      // If this policy is restored, its old verdict must be reconciled with GitHub.
      const { context: _context, ...pending } = priorRecord
      save(path, { ...pending, posted: false })
    }
    gh(`${repo}/statuses/${rev.head}`, '--method', 'POST', '-f', `state=${result.state}`,
      '-f', `context=${context}`, '-f', `description=${description(rev, result)}`)
  }
  if (!isError) save(path, { version: receiptVersion, repository, result, posted: true, context, policy: approved.digest })
  report(rev, result, alreadyPublished ? ' · revisión ya registrada' : '')
  return result.state !== 'success'
}

function report(rev, result, suffix = '') {
  const label = { success: 'aprobado', failure: 'reglas incumplidas', error: 'error reintentable' }
  console.log(`PR #${rev.number}: ${label[result.state]} · ${description(rev, result)}${suffix}`)
}

function safeMessage(error) {
  return error instanceof AuditError ? error.message : 'Falló la operación local de auditoría.'
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'EPERM') return true
    if (error.code === 'ESRCH') return false
    throw error
  }
}

function acquire(state) {
  const lock = join(state, 'pass.lock')
  const candidate = mkdtempSync(join(state, `owner-${process.pid}-`))
  const owner = candidate.slice(state.length + 1)
  const ownerFile = join(lock, 'owner')
  try {
    writeFileSync(join(candidate, 'owner'), owner)
    for (;;) {
      try {
        // Both directories are nonempty. POSIX rename cannot replace a live lock.
        renameSync(candidate, lock)
        return { lock, candidate }
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error
      }

      let previous
      try {
        previous = readFileSync(ownerFile, 'utf8')
        const match = /^owner-([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/.exec(previous)
        if (!match || Number(match[1]) > 0x7fffffff) {
          throw new AuditError('Bloqueo local inválido.')
        }
        if ((Number(match[1]) !== process.pid && alive(Number(match[1]))) || liveJudge(lock)) return null
        if (readFileSync(ownerFile, 'utf8') !== previous) continue
        // Keep the retired directory as a tombstone. A second reclaimer of
        // this owner cannot rename a newer lock over a nonempty tombstone.
        const retired = join(state, `retired-${previous}`)
        renameSync(lock, retired)
        rmSync(join(retired, 'workspace'), { recursive: true, force: true })
      } catch (error) {
        if (!['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error
      }
    }
  } finally {
    rmSync(candidate, { recursive: true, force: true })
  }
}

function liveJudge(lock) {
  let value
  try {
    value = readFileSync(join(lock, 'judge'), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  const pid = Number(value)
  if (!/^[1-9][0-9]{0,9}$/.test(value) || pid > 0x7fffffff) {
    throw new AuditError('PID del juez inválido.')
  }
  return alive(pid)
}

function codexExecutable() {
  for (const directory of gitEnv.PATH.split(delimiter)) {
    const executable = join(directory, 'codex')
    try {
      accessSync(executable, constants.X_OK)
      return realpathSync(executable)
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error
    }
  }
  throw new AuditError('Codex CLI no está disponible.')
}

function restrictCodex(home, snapshot, executable) {
  const shim = join(home, 'codex')
  const config = [
    'default_permissions="crew-audit"',
    'permissions.crew-audit.filesystem={":minimal"="read",' +
      JSON.stringify(realpathSync(snapshot)) + '="read"}',
    'permissions.crew-audit.network.enabled=false',
    'approval_policy="never"',
    'forced_login_method="chatgpt"',
    'model_provider="openai"',
    'cli_auth_credentials_store="auto"',
    'web_search="disabled"',
  ].flatMap(setting => ['-c', setting])
  // oneharness selects the legacy read-only mode. Replace it with a profile
  // that also limits reads by model tools, while Codex itself manages login.
  writeFileSync(shim, `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const executable = ${JSON.stringify(executable)}
const args = process.argv.slice(2)
if (args[0] === 'exec') {
  const sandbox = args.indexOf('--sandbox')
  if (sandbox < 0 || args[sandbox + 1] !== 'read-only') process.exit(2)
  args.splice(sandbox, 2)
  args.splice(1, 0, '--ignore-user-config', '--ignore-rules', '--ephemeral', ...${JSON.stringify(config)})
} else if (!['--version', '-V'].includes(args[0]) && args.join(' ') !== 'login status') {
  process.exit(2)
}
const result = spawnSync(executable, args, { stdio: 'inherit' })
process.exitCode = result.status ?? 2
`, { flag: 'wx', mode: 0o700 })
  return shim
}

// This process is the detached group leader. It owns the deadline and is the
// only process that can abort the group, while its own PID still anchors it.
export async function superviseJudge(snapshot, base, timeout, home, path, policy, context) {
  // Flush the verdict before killing the entire group, including this leader.
  // The write callback also runs if the parent closed the result pipe.
  process.stdout.on('error', () => {})
  let finished = false
  let timer
  const finish = (result, error) => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    process.stdout.write(JSON.stringify({ result, error }), () => {
      process.kill(-process.pid, 'SIGKILL')
    })
  }
  const env = { ...gitEnv, ...judgePaths, HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local', 'state') }
  const deadline = Date.now() + timeout
  let shim
  try {
    const executable = codexExecutable()
    const login = spawnSync(executable, ['login', '-c', 'cli_auth_credentials_store="auto"', 'status'], {
      cwd: home, env, timeout: Math.min(timeout, 15_000), killSignal: 'SIGKILL',
      encoding: 'utf8', maxBuffer: 16_384,
    })
    if (login.error || login.status !== 0 ||
        ![login.stdout, login.stderr].some(output => output.split(/\r?\n/).includes('Logged in using ChatGPT'))) {
      throw new AuditError('La auditoría requiere iniciar sesión en Codex con una suscripción de ChatGPT.')
    }
    shim = restrictCodex(home, snapshot, executable)
  } catch (error) {
    finish(undefined, safeMessage(error))
    return
  }
  const { prefix } = auditLayout()
  const auditScope = realpathSync(join(snapshot, prefix))
  const child = spawn('npx', ['--yes', '@llmlint/cli@0.4.31', '--cwd', auditScope,
    '--config', 'llmlint.pr.yml', '--diff', '--diff-base', base, '--format', 'json', '--no-history'], {
    cwd: home,
    env: { ...env, PATH: home + delimiter + env.PATH, ONEHARNESS_BIN_CODEX: shim },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  timer = setTimeout(() => finish(undefined, 'El juez excedió el tiempo de evaluación.'), deadline - Date.now())
  const chunks = []
  let size = 0
  child.once('error', () => finish(undefined, 'El juez no pudo iniciarse.'))
  child.once('exit', (code, signal) => {
    if (signal || (code !== 0 && code !== 1)) finish(undefined, 'El juez no completó la evaluación.')
  })
  child.stdout.once('error', () => finish(undefined, 'No se pudo leer el informe del juez.'))
  child.stdout.on('data', chunk => {
    if (finished) return
    size += chunk.length
    if (size > maxOutput) finish(undefined, 'El informe del juez excedió el límite de salida.')
    else chunks.push(chunk)
  })
  child.once('close', status => {
    if (finished) return
    try {
      const result = fitVerdict(
        verdict({ stdout: Buffer.concat(chunks, size), status }, auditScope, prefix), policy, context)
      // Persist before notifying the parent, which may have closed its pipe.
      save(path, { version: receiptVersion, repository, result, posted: false, policy })
      finish(result)
    } catch (error) {
      finish(undefined, safeMessage(error))
    }
  })
}

async function judge(snapshot, rev, lock, home, path, policy) {
  const configured = Number(process.env.CREW_AUDIT_JUDGE_TIMEOUT_MS)
  const timeout = Number.isInteger(configured) && configured > 0 && configured <= 900_000
    ? configured : 900_000
  // EOF before the release line exits the gate without starting npx.
  const child = spawn('/bin/sh', ['-c', 'IFS= read -r release || exit 1; exec "$@"',
    'crew-audit', process.execPath, '--input-type=module', '-e',
    'const [url, snapshot, base, timeout, home, path, policy, context] = process.argv.slice(1)\n' +
      'await (await import(url)).superviseJudge(snapshot, base, Number(timeout), home, path, policy, context)',
    import.meta.url, snapshot, rev.base, String(timeout), home, path, policy, `Crew llmlint #${rev.number} · ${rev.base}`], {
    cwd: root, env: { ...gitEnv, ...judgePaths }, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const chunks = []
  const signal = await new Promise(resolve => {
    child.once('close', (_status, signal) => resolve(signal))
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    child.stdout.on('data', chunk => chunks.push(chunk))
    if (!child.pid) return
    try {
      save(join(lock, 'judge'), child.pid)
      child.stdin.end('start\n')
    } catch {
      child.stdin.destroy()
    }
  })
  rmSync(join(lock, 'judge'), { force: true })
  if (!chunks.length) throw new AuditError('El juez no pudo iniciarse o no completó la evaluación.')
  const { result, error } = decode(Buffer.concat(chunks))
  if (error) throw new AuditError(error)
  if (signal !== 'SIGKILL' || !validVerdict(result)) throw new AuditError('El juez no completó la evaluación.')
  return result
}

async function pass(target, state) {
  const claim = acquire(state)
  if (!claim) {
    console.log('Auditoría ocupada.')
    return false
  }
  const { lock, candidate } = claim
  try {
    const approved = approvedPolicy()
    const pages = target ? [[{ number: target }]] :
      gh(repo + '/pulls?state=open&per_page=100', '--paginate', '--slurp')
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
      throw new AuditError('Listado paginado de PR inválido.')
    }
    const numbers = new Set(pages.flat().map(pr => pr?.number))
    if (!target) {
      for (const pending of pendingRecords(state)) numbers.add(pending.number)
    }
    let failed = false
    for (const number of numbers) {
      try {
        if (!prNumber(number)) throw new AuditError('Número de PR inválido en el listado.')
        if (liveJudge(lock)) throw new AuditError('El grupo del juez anterior sigue activo.')
        if (await audit(number, state, approved, lock)) failed = true
      } catch (error) {
        const prefix = prNumber(number) ? `PR #${number}: ` : ''
        console.error(prefix + safeMessage(error) + ' Se puede reintentar.')
        failed = true
      }
    }
    return failed
  } finally {
    if (!liveJudge(lock)) {
      renameSync(lock, candidate)
      rmSync(candidate, { recursive: true, force: true })
    }
  }
}

async function main(args) {
  const watch = args[0] === '--watch'
  const target = /^[1-9][0-9]*$/.test(args[0]) ? Number(args[0]) : undefined
  if (args.length > 1 || (args.length && !watch && !prNumber(target))) {
    throw new AuditError('Uso: node scripts/audit-prs.mjs [--watch | número positivo de PR]')
  }
  const state = resolve(homedir(), '.crew-audit-prs-' + repository.replace('/', '-'))
  mkdirSync(state, { mode: 0o700, recursive: true })
  const info = lstatSync(state)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new AuditError('El directorio de estado debe ser privado y pertenecer al usuario actual.')
  }
  const interval = Number(process.env.CREW_AUDIT_WATCH_INTERVAL_MS)
  do {
    try {
      process.exitCode = await pass(target, state) ? 1 : 0
    } catch (error) {
      console.error(safeMessage(error) + ' Se puede reintentar.')
      process.exitCode = 1
    }
    if (watch) await delay(Number.isInteger(interval) && interval > 0 && interval <= 60_000 ? interval : 60_000)
  } while (watch)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(safeMessage(error))
    process.exitCode = 1
  })
}
