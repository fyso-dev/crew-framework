import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readStateFile, stateDirectory } from './state-root.mjs'

const day = 86_400_000
const retention = { short: 7 * day, medium: 30 * day }
const nextTier = { short: 'medium', medium: 'long' }
const noteId = /^[a-f0-9-]{36}$/
const usage = `Usage: crew memory [--state-root <path>] <command>
  add <task> <title> <markdown-file>
  promote <id> <evidence>
  search [--task <task>] [--hybrid] <query>
  close <task>
  archive <id>
  prune [--apply]`

function content(metadata, markdown) {
  return '---\nqmd: ' + JSON.stringify({ metadata }) + '\n---\n\n' + markdown
}

function readNote(active, id) {
  if (!noteId.test(id ?? '')) throw Error('Expected a memory ID')
  const path = join(active, id + '.md')
  const raw = readStateFile(path)
  const header = /^---\nqmd: (.+)\n---\n\n/.exec(raw)
  if (!header) throw Error('Invalid memory header: ' + id)
  const { metadata } = JSON.parse(header[1])
  if (metadata.id !== id || !['short', 'medium', 'long'].includes(metadata.tier) ||
      !Number.isFinite(metadata.expiresAt) || typeof metadata.task !== 'string') {
    throw Error('Invalid memory metadata: ' + id)
  }
  return { path, metadata, markdown: raw.slice(header[0].length) }
}

function writeAtomically(directory, filename, contents) {
  const target = join(directory, filename)
  const temp = join(directory, '.' + randomUUID() + '.tmp')
  try {
    writeFileSync(temp, contents, { mode: 0o600, flag: 'wx' })
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
}

function writeNote(active, metadata, markdown) {
  writeAtomically(active, metadata.id + '.md', content(metadata, markdown))
}

function listNotes(active) {
  if (!active) return []
  return readdirSync(active).map(file => file.endsWith('.md') && file.slice(0, -3))
    .filter(id => noteId.test(id || '')).map(id => readNote(active, id))
}

function archive(memory, notes, reason) {
  if (!notes.length) return
  const directory = stateDirectory(join(memory, 'archive'), { create: true })
  const destination = stateDirectory(join(directory, reason), { create: true })
  for (const { path, metadata } of notes) {
    renameSync(path, join(destination, metadata.id + '.md'))
  }
}

function condition(field, operator, value) {
  return { field, operator, value }
}

function search(memory, active, query, task, hybrid, now) {
  const index = stateDirectory(join(memory, 'index'), { create: true })
  const config = JSON.stringify({ collections: { memory: { path: active, pattern: '*.md' } } })
  // Always use Crew's collection configuration, even when launched from a worktree with its own QMD setup.
  writeAtomically(index, 'crew-memory.yml', config)
  const env = { ...process.env, QMD_CONFIG_DIR: index, XDG_CACHE_HOME: index,
    INDEX_PATH: join(index, 'memory.sqlite') }
  // Only local defaults are used, even if the operator's shell has remote model overrides.
  for (const name of ['QMD_EMBED_MODEL', 'QMD_GENERATE_MODEL', 'QMD_RERANK_MODEL']) delete env[name]
  function qmd(...args) {
    const result = spawnSync('qmd', ['--index', 'crew-memory', ...args], {
      cwd: index, env, encoding: 'utf8', timeout: 300_000,
    })
    if (result.error?.code === 'ENOENT') throw Error('Install QMD and make qmd available on PATH')
    if (result.error) throw result.error
    if (result.status !== 0) throw Error('QMD ' + args[0] + ' failed: ' + result.stderr.trim())
    return result.stdout.trim()
  }
  const shared = condition('tier', 'in', ['medium', 'long'])
  const scope = task
    ? { operator: 'or', operands: [shared, { operator: 'and', operands: [
      condition('tier', 'eq', 'short'), condition('task', 'eq', task),
    ] }] }
    : shared
  const filter = { operator: 'and', operands: [scope, condition('expiresAt', 'gt', now)] }
  qmd('update')
  if (hybrid) qmd('embed')
  return JSON.parse(qmd(hybrid ? 'query' : 'search', '--json', '-n', '3', '--filter', JSON.stringify(filter), '--', query) || '[]')
}

export function memoryCommand(root, [command, ...args]) {
  if (!command || ['--help', '-h'].includes(command)) {
    console.log(usage)
    return
  }
  const fields = {
    add: [3, {}], promote: [2, {}], archive: [1, {}], close: [1, {}],
    prune: [0, { apply: { type: 'boolean' } }],
    search: [1, { task: { type: 'string' }, hybrid: { type: 'boolean' } }],
  }
  if (!Object.hasOwn(fields, command)) throw Error(usage)
  const [count, options] = fields[command]
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true })
  if (positionals.length !== count || positionals.some(value => !value.trim()) ||
      (values.task !== undefined && !values.task.trim())) throw Error(usage)
  const [first, second, third] = positionals
  if (command === 'add' && /[\r\n]/.test(second)) throw Error('Expected a one-line memory title')
  const now = Date.now()
  const memory = stateDirectory(join(root, '.crew', 'memory'), { create: command === 'add', optional: true })

  const lock = memory && join(memory, '.operation')
  if (lock) {
    try {
      mkdirSync(lock, { mode: 0o700 })
    } catch (error) {
      if (error.code === 'EEXIST') throw Error('Another memory command is active for this project')
      throw error
    }
  }
  try {
    runMemoryCommand(memory, command, first, second, third, values, now)
  } finally {
    if (lock) rmdirSync(lock)
  }
}

function runMemoryCommand(memory, command, first, second, third, values, now) {
  const active = memory && stateDirectory(join(memory, 'active'), { create: command === 'add', optional: true })
  if (command === 'add') {
    const markdown = readFileSync(third, 'utf8').trim()
    if (!markdown) throw Error('Expected non-empty Markdown')
    const id = randomUUID()
    writeNote(active, { id, tier: 'short', task: first, expiresAt: now + retention.short }, '# ' + second + '\n\n' + markdown + '\n')
    console.log(id)
    return
  }
  if (command === 'search') {
    const results = active ? search(memory, active, first, values.task ?? process.env.CREW_TASK, values.hybrid, now) : []
    console.log(JSON.stringify(results, null, 2))
    return
  }
  if (command === 'prune' || command === 'close') {
    const notes = listNotes(active).filter(({ metadata }) => command === 'prune'
      ? metadata.tier !== 'long' && metadata.expiresAt <= now
      : metadata.tier === 'short' && metadata.task === first)
    if (command === 'close' || values.apply) archive(memory, notes, command === 'close' ? 'closed-task' : 'expired')
    console.log(JSON.stringify(notes.map(({ metadata }) => metadata.id)))
    return
  }
  if (!active) throw Error('No active memory')
  const note = readNote(active, first)
  if (command === 'archive') {
    archive(memory, [note], 'manual')
    return
  }
  const tier = Object.hasOwn(nextTier, note.metadata.tier) ? nextTier[note.metadata.tier] : undefined
  if (!tier || note.metadata.expiresAt <= now) throw Error('Only an active short or medium memory can be promoted')
  const evidence = second.trim()
  if (note.metadata.verification === evidence) throw Error('Long-term promotion requires evidence of successful reuse')
  const reference = tier === 'medium' ? { verification: evidence } : { reuse: evidence }
  writeNote(active, { ...note.metadata, ...reference, tier,
    expiresAt: tier === 'long' ? Number.MAX_SAFE_INTEGER : now + retention.medium }, note.markdown)
  console.log(tier)
}
