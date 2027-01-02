import {
  constants as fsConstants,
  chmodSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  closeSync,
  fchmodSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { lessonQuarantine } from './queue-quarantine.mjs'
import { journal } from './queue-journal.mjs'
import { evidence } from './queue-memory.mjs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const coreInstructionsPath = fileURLToPath(new URL('../core/AGENTS.md', import.meta.url))
const privateIgnoreRules = ['/history/', '/memory/', '/debug/', '/live.log', '/sessions/', '/proposals/', '/backups/',
  '/operator-chat/', '/recovery/', '/optimization/', '/scheduler/', '/flows/', '/flows-archive/', '/delivery-chains/', '/approvals/', '/human-actions/', '/new-tasks/',
  '/pr-feed/', '/board-monitor.json', '/board-evidence.json', '/board-state.md', '/.board-state.md.*.tmp',
  '/board-state-archive.md', '/.board-state-archive.md.*.tmp',
  '/roles-imported.json', '/.roles-imported-*.tmp']

function parseVersion(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    throw new Error('Version must be a stable semantic version (MAJOR.MINOR.PATCH)')
  }
  const [major, minor, patch] = value.split('.').map(Number)
  return { major, minor, patch }
}

function compareVersions(left, right) {
  for (const part of ['major', 'minor', 'patch']) {
    if (left[part] !== right[part]) return left[part] < right[part] ? -1 : 1
  }
  return 0
}

function ensureDirectory(path) {
  try {
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe directory: ${path}`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    mkdirSync(path, { mode: 0o700 })
  }
}

function readJsonFile(path, { optional = false } = {}) {
  let stat
  try { stat = lstatSync(path) } catch (error) {
    if (optional && error.code === 'ENOENT') return null
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unsafe file: ${path}`)
  let value
  try { value = JSON.parse(readFileSync(path, 'utf8')) } catch {
    throw new Error(`Invalid JSON file: ${path}`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid project config: ${path}`)
  return value
}

// Limits the scheduler applies to its finished jobs and logs.
export const retentionDefaults = Object.freeze({doneJobs:500, doneDays:30, logBytes:16 * 1024 * 1024,
  backupCopies:10, backupDays:30})

export function validateConfig(config, path) {
  if (typeof config.name !== 'string' || !config.name.trim()) throw new Error(`Project config needs a name: ${path}`)
  parseVersion(config.framework)
  if (config.purpose !== undefined && typeof config.purpose !== 'string') throw new Error(`Project purpose must be text: ${path}`)
  if (config.retention !== undefined) {
    const retention = config.retention
    if (!retention || typeof retention !== 'object' || Array.isArray(retention)) {
      throw new Error(`Project retention settings must be an object: ${path}`)
    }
    for (const [field, value] of Object.entries(retention)) {
      if (!Object.hasOwn(retentionDefaults, field) || !Number.isSafeInteger(value) || value < 1) {
        throw new Error(`Invalid retention.${field}: ${path}`)
      }
    }
  }
  if (config.evolution !== undefined) {
    const evolution = config.evolution
    if (!evolution || typeof evolution !== 'object' || Array.isArray(evolution)) {
      throw new Error(`Project evolution settings must be an object: ${path}`)
    }
    for (const field of ['model', 'visualQaModel']) {
      if (evolution[field] !== undefined &&
          (typeof evolution[field] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(evolution[field]))) {
        throw new Error(`Invalid evolution.${field}: ${path}`)
      }
    }
  }
  return config
}

function projectPaths(root = process.cwd()) {
  const crew = join(root, '.crew')
  return {
    root,
    crew,
    config: join(crew, 'config.json'),
    legacyConfig: join(crew, 'project.json'),
    purpose: join(crew, 'purpose.md'),
    oldHistory: join(crew, 'tasks.jsonl'),
    rootHistory: join(root, 'tasks.jsonl'),
    historyDirectory: join(crew, 'history'),
    history: join(crew, 'history', 'tasks.jsonl'),
  }
}

function loadProject(paths, { allowLegacy = false } = {}) {
  const config = readJsonFile(paths.config, { optional: true })
  if (config) return validateConfig(config, paths.config)
  const legacy = allowLegacy ? readJsonFile(paths.legacyConfig, { optional: true }) : null
  if (legacy) return validateConfig(legacy, paths.legacyConfig)
  throw new Error('Project is not initialized; run init first')
}

// Historical acceptance is distinct from rechecking today's worktree. Only
// the runner can revalidate the files, using the operator reference on replay.
export function acceptedEvolution(record) {
  const receipt = record.evolution?.acceptance
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  return record.status === 'resolved' && record.evolution?.status === 'complete' &&
    receipt?.kind === 'operator-reference' && receipt.attempt === record.id &&
    hash(receipt.proof) && hash(receipt.revision) && hash(record.evolution.goal)
}

// Revocation is a project decision. Keep historical outcomes intact while
// excluding retired lessons from recall and new reuse claims.
export function revokedLessons(root, records) {
  const restrictions = lessonRestrictions(root,records)
  const history = projectPaths(root).historyDirectory
  const cache = new Map()
  const load = name => {
    if (!cache.has(name)) cache.set(name,journal(history,name).events)
    return cache.get(name)
  }
  // Recall and simple evolution have no proposed task. Verify the original
  // queue receipt and its current vetoes without exposing unverified text.
  for (const row of records) {
    if (!row?.lesson || !row.queue || restrictions.has(row.id)) continue
    const {reason} = evidence(row,row.queue.scope,undefined,restrictions,load,history)
    if (reason) restrictions.set(row.id,reason)
  }
  return new Set(restrictions.keys())
}

export function lessonRestrictions(root,records,identity) {
  const paths = projectPaths(root)
  const config = readJsonFile(paths.config, { optional: true })
  const ids = config?.evolution?.queue?.revokedLessons ?? []
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.trim())) throw Error('Invalid revoked lessons')
  const inactive = lessonQuarantine(paths.historyDirectory,records,identity)
  for (const id of ids) inactive.set(id,'revoked')
  for (const row of records) {
    const retired = row?.queue?.retired
    if (retired && Array.isArray(row.reuses) && row.reuses.includes(retired)) inactive.set(retired,'revoked')
  }
  return inactive
}

export function loadProjectConfig(root, options) {
  return loadProject(projectPaths(root), options)
}

function writeNewFile(path, contents, mode = 0o600) {
  try {
    const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, mode)
    try {
      fchmodSync(fd, mode)
      writeFileSync(fd, contents)
    } finally { closeSync(fd) }
    return true
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
}

function ensureLocalIgnore(path, rules = privateIgnoreRules) {
  let content = ''
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe file: ${path}`)
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      writeNewFile(path, rules.join('\n') + '\n', 0o600)
      return
    }
    throw error
  }
  const existing = new Set(content.split(/\r?\n/u).map(line => line.trim()))
  const missing = rules.filter(rule => !existing.has(rule))
  if (missing.length) {
    const separator = content && !content.endsWith('\n') ? '\n' : ''
    writeFileSync(path, content + separator + missing.join('\n') + '\n')
  }
}

function moveIfSafe(source, destination) {
  let sourceStat
  try { sourceStat = lstatSync(source) } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error(`Unsafe history file: ${source}`)
  try {
    lstatSync(destination)
    return false
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    linkSync(source, destination)
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
  chmodSync(destination, 0o600)
  unlinkSync(source)
  return true
}

function ensureHistory(paths, isLegacyCheckout) {
  let destination
  try { destination = lstatSync(paths.history) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (destination && (!destination.isFile() || destination.isSymbolicLink())) throw new Error(`Unsafe history file: ${paths.history}`)
  if (!destination && moveIfSafe(paths.oldHistory, paths.history)) return
  if (!destination && isLegacyCheckout) {
    if (moveIfSafe(paths.rootHistory, paths.history)) return
  }
  if (!destination) writeNewFile(paths.history, '', 0o600)
}

function ensureToolMaker(crew) {
  const agents = join(crew, 'agents')
  ensureDirectory(agents)
  const path = join(agents, 'tool-maker.md')
  const profile = readFileSync(new URL('../core/roles/tool-maker.md', import.meta.url), 'utf8')
  if (writeNewFile(path, profile, 0o600)) {
    // Keep only the generated copy local. A pre-existing custom profile
    // retains its original tracking policy.
    ensureLocalIgnore(join(crew,'.gitignore'), [...privateIgnoreRules, '/agents/tool-maker.md'])
    return
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe tool-maker profile')
}

function initialize(version, purpose = '', root = process.cwd()) {
  parseVersion(version)
  if (typeof purpose !== 'string') throw new Error('Purpose must be text')
  const paths = projectPaths(root)
  ensureDirectory(paths.crew)

  const existingConfig = readJsonFile(paths.config, { optional: true })
  const legacy = readJsonFile(paths.legacyConfig, { optional: true })
  let config = existingConfig
  if (config) validateConfig(config, paths.config)
  else if (legacy) {
    config = { ...validateConfig(legacy, paths.legacyConfig) }
    if (config.purpose === undefined) config.purpose = purpose
    writeNewFile(paths.config, JSON.stringify(config, null, 2) + '\n')
  } else {
    config = { name: basename(paths.root), framework: version, purpose }
    writeNewFile(paths.config, JSON.stringify(config, null, 2) + '\n')
  }

  const isLegacyCheckout = legacy?.framework === '0.1.0'
  writeNewFile(paths.purpose, config.purpose ?? purpose ? `${config.purpose ?? purpose}\n` : '')
  ensureToolMaker(paths.crew)
  ensureDirectory(join(paths.crew, 'skills'))
  ensureDirectory(join(paths.crew, 'knowledge'))
  ensureDirectory(paths.historyDirectory)
  ensureHistory(paths, isLegacyCheckout)
  ensureLocalIgnore(join(paths.crew, '.gitignore'))
  return status(version, root)
}

function status(version, root = process.cwd()) {
  parseVersion(version)
  const paths = projectPaths(root)
  const config = loadProject(paths, { allowLegacy: true })
  return {
    name: config.name,
    framework: config.framework,
    installed: version,
    compatible: config.framework === version,
    coreInstructionsPath,
  }
}

function update(version, root = process.cwd()) {
  const installed = parseVersion(version)
  const paths = projectPaths(root)
  ensureDirectory(paths.crew)
  let config = readJsonFile(paths.config, { optional: true })
  let path = paths.config
  if (!config) {
    config = readJsonFile(paths.legacyConfig, { optional: true })
    if (!config) throw new Error('Project is not initialized; run init first')
    path = paths.legacyConfig
  }
  validateConfig(config, path)
  const current = parseVersion(config.framework)
  if (installed.major !== current.major) throw new Error('Update cannot change the major version')
  if (compareVersions(installed, current) < 0) throw new Error('Update cannot downgrade the framework version')
  if (path === paths.config) {
    ensureLocalIgnore(join(paths.crew,'.gitignore'))
    ensureToolMaker(paths.crew)
  }
  if (config.framework === version && path === paths.config) return status(version, root)

  if (path === paths.legacyConfig) {
    initialize(version, config.purpose ?? '', root)
    config = readJsonFile(paths.config)
    path = paths.config
    validateConfig(config, path)
  }
  const next = { ...config, framework: version }
  const stat = lstatSync(paths.config)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unsafe file: ${paths.config}`)
  const temporary = join(paths.crew, `.config-${randomUUID()}.tmp`)
  if (!writeNewFile(temporary, JSON.stringify(next, null, 2) + '\n', stat.mode & 0o777)) throw new Error('Unable to prepare project update')
  try { renameSync(temporary, paths.config) } catch (error) {
    unlinkSync(temporary)
    throw error
  }
  return status(version, root)
}

export { ensureLocalIgnore, initialize, status, update }
