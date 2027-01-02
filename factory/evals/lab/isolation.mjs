import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UsageError } from '../lib/harness.mjs'
import { removeSockets } from '../lib/sockets.mjs'

export const here = fileURLToPath(new URL('.', import.meta.url))
export const sha = value => createHash('sha256').update(value).digest('hex')
export const fingerprint = value => sha(JSON.stringify(value))
export const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n',
  { flag: 'wx', flush: true, mode: 0o600 })

export function executable(name) {
  for (const dir of process.env.PATH.split(delimiter)) {
    if (!dir.startsWith('/')) continue
    try {
      const path = realpathSync(join(dir, name))
      accessSync(path, constants.X_OK)
      if (lstatSync(path).isFile()) return path
    } catch {}
  }
  throw new UsageError('No está disponible ' + name)
}

function files(path) {
  return readdirSync(path, { recursive: true }).sort().filter(file => {
    const stat = lstatSync(join(path, file))
    if (stat.isSymbolicLink()) throw new UsageError('El laboratorio no admite enlaces')
    return stat.isFile()
  })
}

export function rubric(item) {
  return fingerprint(files(item.path).map(file => [file, sha(readFileSync(join(item.path, file)))]))
}

export function harnessInputs(item) {
  return ['../lab.mjs', '../chat.mjs', '../lib/harness.mjs', '../lib/sockets.mjs', 'report.css',
    // Only the registration (including data digests) enters the image.
    'learning/registration.json',
    ...files(here).filter(file => !file.includes('/') && file.endsWith('.mjs')),
    ...files(join(here, 'chat')).filter(file => /^[a-z-]+\.mjs$/.test(file)).map(file => 'chat/' + file),
    ...files(join(here, '../../src')).map(file => '../../src/' + file),
    ...files(item.path).map(file => join(relative(here, item.path), file)),
    ...(item.suite ? ['../../../core/report.mjs', 'evidence/source.mjs', 'evidence/validation.mjs'] : [])]
}

export function harness(item) {
  return fingerprint(harnessInputs(item).map(file => [file, sha(readFileSync(join(here, file)))]))
}

const gitEnv = {
  PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
}

function git(cwd, ...args) {
  return execFileSync(executable('git'), ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
}

// Scripts and release metadata in package.json can change without touching the engine.
export function engineDigest(entries) {
  return fingerprint(entries.filter(entry => entry.file !== 'package.json')
    .map(({ file, bytes }) => [file, sha(bytes)]))
}

// Read raw blobs. Never use the source checkout's index, filters, hooks or working files.
export function revision(repo, commit) {
  try {
    if (!/^[0-9a-f]{40}$/.test(commit) || git(repo, 'cat-file', '-t', commit) !== 'commit') throw Error()
    const entries = git(repo, 'ls-tree', '-rz', commit, '--', 'factory/bin/crew.js', 'factory/package.json', 'factory/src')
      .split('\0').filter(Boolean).map(row => {
        const [, hash, file] = /^100(?:644|755) blob ([0-9a-f]{40})\tfactory\/(bin\/crew\.js|package\.json|src\/[\w-]+\.js)$/.exec(row)
        return { hash, file }
      })
    if (!entries.some(entry => entry.file === 'bin/crew.js') || !entries.some(entry => entry.file === 'package.json') ||
        !entries.some(entry => entry.file === 'src/supervisor.js')) throw Error()
    const bytes = execFileSync(executable('git'), ['cat-file', '--batch'], {
      cwd: repo, env: gitEnv, input: entries.map(entry => entry.hash + '\n').join(''), maxBuffer: 16 * 1024 * 1024,
    })
    let offset = 0
    for (const entry of entries) {
      const end = bytes.indexOf(10, offset)
      const [hash, kind, length] = bytes.toString('ascii', offset, end).split(' ')
      if (hash !== entry.hash || kind !== 'blob') throw Error()
      entry.bytes = bytes.subarray(end + 1, end + 1 + Number(length))
      offset = end + Number(length) + 2
    }
    if (offset !== bytes.length) throw Error()
    return { commit, entries, engine: engineDigest(entries) }
  } catch {
    throw new UsageError('Se requieren commits locales completos con una versión compatible de Factory')
  }
}

export function cleanup(box) {
  removeSockets(box.repo)
  rmSync(box.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

export function prepare(item, revision, inherited) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-lab-')))
  const repo = join(root, 'seed')
  const temp = join(root, 'tmp')
  const bin = join(root, 'tools')
  const box = { root, repo, temp, bin, cli: join(root, 'engine/bin/crew.js') }
  try {
    const tools = { node: process.execPath, git: executable('git'), ps: executable('ps') }
    for (const path of [temp, bin, repo, join(root, 'home')]) mkdirSync(path)
    for (const [name, file] of Object.entries(tools)) symlinkSync(file, join(bin, name))
    box.env = { ...gitEnv, PATH: bin, HOME: join(root, 'home'), TMPDIR: temp }
    for (const { file, bytes } of revision.entries) {
      const path = join(root, 'engine', file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes, { flag: 'wx' })
    }
    // A standalone one-commit repository. No history, remote, checkout of Crew or prior lessons.
    const seed = join(item.path, 'seed')
    const names = inherited ? Object.keys(inherited.files).sort() : files(seed)
    const startingEmpty = item.suite && item.id === 'T01'
    const scaffolding = ['AGENTS.md', ...item.task.checks.map(command => command[1])]
    if ((!startingEmpty && !item.task.files.every(file => names.includes(file))) ||
        (startingEmpty && (item.task.files.some(file => names.includes(file)) ||
          names.some(file => !scaffolding.includes(file)))) ||
        !item.task.checks.every(command => command.length === 2 && command[0] === 'node' &&
          names.includes(command[1]) && !item.task.files.includes(command[1]))) {
      throw new UsageError('Los checks deben pertenecer a la parte fija de la semilla')
    }
    for (const file of names) {
      if (!/^[\w.-]+$/.test(file) || file.startsWith('.')) throw new UsageError('Archivo de semilla inválido')
      const bytes = inherited ? inherited.files[file] : readFileSync(join(seed, file))
      writeFileSync(join(repo, file), bytes, { flag: 'wx', mode: 0o644 })
    }
    git(repo, 'init', '-q', '-b', 'main', '--object-format=sha1', '--template=')
    git(repo, 'config', 'core.hooksPath', '/dev/null')
    git(repo, 'add', '-f', '--', '.')
    const date = '2000-01-01T00:00:00Z'
    execFileSync(tools.git, ['commit', '-q', '-m', 'Seed ' + (inherited ? 'inventory-delivery' : item.id)], {
      cwd: repo, env: { ...box.env, GIT_AUTHOR_NAME: 'Crew', GIT_AUTHOR_EMAIL: 'crew@example.com',
        GIT_COMMITTER_NAME: 'Crew', GIT_COMMITTER_EMAIL: 'crew@example.com',
        GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    })
    box.seed = git(repo, 'rev-parse', 'HEAD')
    box.tree = git(repo, 'rev-parse', 'HEAD^{tree}')
    const expected = inherited ? box.tree === inherited.tree : box.seed === item.base
    if (!expected || git(repo, 'status', '--porcelain') || git(repo, 'remote')) {
      throw new UsageError('La semilla difiere del commit fijado o no está limpia')
    }
    return box
  } catch (error) {
    cleanup(box)
    throw error
  }
}

export function readFiles(cwd, names) {
  return Object.fromEntries(names.map(name => {
    const path = join(cwd, name)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) throw Error('Archivo inseguro')
    return [name, readFileSync(path, 'utf8')]
  }))
}

// Inventory inherits a flat 100644 tree. Check its exact byte representation
// against the previously accepted Git tree before releasing another session.
export function flatTree(entries) {
  const gitObject = (type, bytes) => createHash('sha1').update(type + ' ' + bytes.length + '\0').update(bytes).digest()
  const tree = Object.keys(entries).sort().map(name => {
    if (!/^[\w.-]+$/.test(name) || name.startsWith('.') || typeof entries[name] !== 'string') throw Error('Invalid seed entry')
    return Buffer.concat([Buffer.from('100644 ' + name + '\0'), gitObject('blob', Buffer.from(entries[name]))])
  })
  return gitObject('tree', Buffer.concat(tree)).toString('hex')
}
