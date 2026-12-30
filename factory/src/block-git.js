import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const namespace = 'refs/crew-blocks/'
const modes = ['100644', '100755', '120000']
const identity = {
  GIT_AUTHOR_NAME: 'Crew Factory',
  GIT_AUTHOR_EMAIL: 'crew@localhost',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Crew Factory',
  GIT_COMMITTER_EMAIL: 'crew@localhost',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
}

function gitAt(cwd, index) {
  const env = { ...process.env, ...identity, GIT_OPTIONAL_LOCKS: '0' }
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[key]
  if (index) env.GIT_INDEX_FILE = index
  return (args, input) => execFileSync('git', [
    '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
    '-c', 'i18n.commitEncoding=UTF-8', ...args,
  ], { cwd, env, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
}

function validatePath(path) {
  if (typeof path !== 'string' || /[\\\0]/.test(path) ||
      path.split('/').some(part => ['', '.', '..', '.git'].includes(part.toLowerCase()))) {
    throw new Error('Invalid block path: ' + JSON.stringify(path))
  }
}

function requireCommit(git, commit) {
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
      git(['cat-file', '-t', commit]).toString().trim() !== 'commit') {
    throw new Error('Invalid block commit')
  }
}

function verifyWorkspace(git, { cwd, branch, base }) {
  if (git(['rev-parse', '--show-prefix']).toString() !== '\n' ||
      git(['rev-parse', 'HEAD']).toString().trimEnd() !== base ||
      git(['symbolic-ref', '--quiet', 'HEAD']).toString().trimEnd() !== 'refs/heads/' + branch) {
    throw new Error('Unexpected block workspace: ' + cwd)
  }
}

function records(bytes) {
  const decoded = bytes.toString()
  if (!Buffer.from(decoded).equals(bytes)) throw new Error('Invalid UTF-8 block path')
  return decoded.split('\0').filter(Boolean)
}

function treeEntries(git, commit) {
  return new Map(records(git(['ls-tree', '-rz', commit])).map(record => {
    const tab = record.indexOf('\t')
    const [mode, , object] = record.slice(0, tab).split(' ')
    return [record.slice(tab + 1), { mode, object }]
  }))
}

function statPath(cwd, path) {
  let full = cwd
  const parts = path.split('/')
  for (const [i, part] of parts.entries()) {
    full = join(full, part)
    let stat
    try {
      stat = lstatSync(full, { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    if (i === parts.length - 1) return stat
    if (stat.isSymbolicLink()) throw new Error('Symlinked block ancestor: ' + full)
    if (!stat.isDirectory()) return null
  }
}

function workingEntry(cwd, path) {
  const stat = statPath(cwd, path)
  if (!stat || stat.isDirectory()) return null
  const full = join(cwd, path)
  const symlink = stat.isSymbolicLink()
  if (!symlink && !stat.isFile()) throw new Error('Unsupported block entry: ' + path)
  const bytes = symlink ? readlinkSync(full, { encoding: 'buffer' }) : readFileSync(full)
  const current = statPath(cwd, path)
  if (current?.ino !== stat.ino || current?.ctimeNs !== stat.ctimeNs) {
    throw new Error('Block entry changed while being read: ' + path)
  }
  const mode = symlink ? '120000' : stat.mode & 0o100n ? '100755' : '100644'
  return { mode, bytes }
}

function temporaryIndexDirectory(cwd) {
  const git = gitAt(cwd)
  const worktrees = records(git(['worktree', 'list', '--porcelain', '-z']))
    .filter(record => record.startsWith('worktree '))
    .map(record => record.slice('worktree '.length))
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']).toString().slice(0, -1)
  const roots = [...worktrees, common, cwd].map(root => resolve(root))
  const canonicalRoots = roots.flatMap(root => {
    try {
      return [root, realpathSync(root)]
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return [root]
    }
  })
  for (const parent of new Set([tmpdir(), '/tmp', '/var/tmp'])) {
    try {
      const canonical = realpathSync(parent)
      if (canonicalRoots.some(root => {
        const path = relative(root, canonical)
        return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
      })) continue
      return mkdtempSync(join(canonical, 'crew-block-'))
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error
    }
  }
  throw new Error('No temporary index directory outside the block repository')
}

function stagedTree(cwd, base, entries) {
  const directory = temporaryIndexDirectory(cwd)
  try {
    const git = gitAt(cwd, join(directory, 'index'))
    git(['read-tree', base])
    const expected = treeEntries(git, base)
    const removals = []
    const additions = []
    for (const [path, entry] of entries) {
      removals.push('0 ' + '0'.repeat(base.length) + '\t' + path + '\0')
      if (entry) {
        expected.set(path, entry)
        additions.push(entry.mode + ' ' + entry.object + '\t' + path + '\0')
      } else expected.delete(path)
    }
    for (const path of expected.keys()) {
      for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
        if (expected.has(parent)) throw new Error('Conflicting block paths: ' + parent + ' and ' + path)
      }
    }
    git(['update-index', '-z', '--index-info'], [...removals, ...additions].join(''))
    return git(['write-tree']).toString().trim()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function commitTree(git, base, tree, message) {
  return git(['commit-tree', tree, '-p', base, '--no-gpg-sign', '-m', message]).toString().trim()
}

function blobId(format, bytes) {
  return createHash(format).update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
}

function untrackedPaths(git) {
  return records(git(['ls-files', '--others', '--exclude-standard', '-z']))
}

function verifyWorkingTree(git, cwd, base, tree) {
  const expected = treeEntries(git, tree)
  const paths = new Set([
    ...expected.keys(), ...treeEntries(git, base).keys(),
    ...records(git(['ls-files', '-z'])), ...untrackedPaths(git),
  ])
  const format = git(['rev-parse', '--show-object-format']).toString().trim()
  for (const path of paths) {
    validatePath(path)
    const current = workingEntry(cwd, path)
    const entry = expected.get(path)
    if (current?.mode !== entry?.mode || (current && blobId(format, current.bytes) !== entry.object)) {
      throw new Error('Block worktree differs from the checked tree: ' + path)
    }
  }
}

export function saveOutput(workspace, checked, files) {
  const { cwd, base } = workspace
  const git = gitAt(cwd)
  verifyWorkspace(git, workspace)
  if (checked.candidate.base !== base) throw new Error('Checked block base differs from workspace base')
  const entries = new Map()
  for (const path of files) {
    validatePath(path)
    const entry = workingEntry(cwd, path)
    entries.set(path, entry && {
      mode: entry.mode,
      object: git(['hash-object', '-w', '--stdin'], entry.bytes).toString().trim(),
    })
  }
  const tree = stagedTree(cwd, base, entries)
  if (tree !== checked.candidate.tree) throw new Error('Block tree differs from the checked tree')
  verifyWorkingTree(git, cwd, base, tree)
  verifyWorkspace(git, workspace)
  return { commit: commitTree(git, base, tree, 'Crew block output'), files: [...files] }
}

function ownedEntries(git, outputs) {
  const entries = new Map()
  for (const { commit, files } of outputs) {
    requireCommit(git, commit)
    const tree = treeEntries(git, commit)
    for (const path of files) {
      validatePath(path)
      if (entries.has(path)) throw new Error('Duplicate block owner: ' + path)
      const entry = tree.get(path)
      if (entry && !modes.includes(entry.mode)) throw new Error('Unsupported block entry: ' + path)
      entries.set(path, entry)
    }
  }
  return entries
}

export function inputCommit(root, base, outputs) {
  if (outputs.length === 0) return base
  const git = gitAt(root)
  requireCommit(git, base)
  const tree = stagedTree(root, base, ownedEntries(git, outputs))
  return commitTree(git, base, tree, 'Crew block input')
}

function normalizedBlobId(git, path, bytes) {
  const [, , driver] = records(git(['check-attr', '-z', 'filter', '--', path]))
  // Keep Git's built-in checkout conversions available without running a filter driver.
  const config = driver ? [
    '-c', 'filter.' + driver + '.process=',
    '-c', 'filter.' + driver + '.clean=',
    '-c', 'filter.' + driver + '.required=false',
  ] : []
  return git([...config, 'hash-object', '--path=' + path, '--stdin'], bytes).toString().trim()
}

function requireOwnedChanges(git, { cwd, base }, entries) {
  const changed = [
    ...records(git(['diff', '--cached', '--name-only', '--no-renames', '-z', base, '--'])),
    ...untrackedPaths(git),
  ]
  const reject = path => {
    if (!entries.has(path)) throw new Error('Change outside block outputs: ' + path)
  }
  changed.forEach(reject)
  const format = git(['rev-parse', '--show-object-format']).toString().trim()
  for (const [path, entry] of treeEntries(git, base)) {
    if (entries.has(path)) continue
    validatePath(path)
    const current = workingEntry(cwd, path)
    if (!current || entry.mode !== current.mode) reject(path)
    if (entry.object !== blobId(format, current.bytes) &&
        (current.mode === '120000' || entry.object !== normalizedBlobId(git, path, current.bytes))) reject(path)
  }
}

function removableDirectories(cwd, path, removals, ancestors) {
  const directories = []
  for (const name of readdirSync(join(cwd, path))) {
    const child = join(path, name)
    if (removals.has(child)) continue
    if (!ancestors.has(child) || !statPath(cwd, child)?.isDirectory()) {
      throw new Error('Block path is a directory with unrelated contents: ' + path)
    }
    directories.push(...removableDirectories(cwd, child, removals, ancestors))
  }
  directories.push(path)
  return directories
}

export function integrateOutputs(workspace, outputs) {
  const { cwd, base } = workspace
  const git = gitAt(cwd)
  verifyWorkspace(git, workspace)
  const entries = ownedEntries(git, outputs)
  requireOwnedChanges(git, workspace, entries)
  stagedTree(cwd, base, entries)

  const writes = []
  const removals = new Set()
  const replacements = []
  for (const [path, entry] of entries) {
    const stat = statPath(cwd, path)
    if (stat?.isDirectory() && entry) replacements.push(path)
    if (stat && !stat.isDirectory()) {
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('Unsupported block entry: ' + path)
      removals.add(path)
    }
    if (entry) {
      for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
        const ancestor = statPath(cwd, parent)
        if (ancestor && !ancestor.isDirectory() &&
            (ancestor.isSymbolicLink() || !entries.has(parent) || entries.get(parent))) {
          throw new Error('Blocked block path: ' + path)
        }
      }
      writes.push([path, entry.mode, git(['cat-file', 'blob', entry.object])])
    }
  }
  const ancestors = new Set()
  for (const path of removals) {
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) ancestors.add(parent)
  }
  const directories = replacements.flatMap(path => removableDirectories(cwd, path, removals, ancestors))
  for (const path of removals) {
    statPath(cwd, path)
    unlinkSync(join(cwd, path))
  }
  for (const path of directories) {
    statPath(cwd, path)
    rmdirSync(join(cwd, path))
  }
  for (const [path, mode, bytes] of writes) {
    statPath(cwd, path)
    const full = resolve(cwd, path)
    mkdirSync(dirname(full), { recursive: true })
    if (mode === '120000') symlinkSync(bytes, full)
    else {
      writeFileSync(full, bytes, { flag: 'wx' })
      chmodSync(full, mode === '100755' ? 0o755 : 0o644)
    }
  }
}

function blockRef(git, name) {
  if (typeof name !== 'string' || !name) throw new Error('Invalid block ref name')
  const ref = namespace + name
  git(['check-ref-format', ref])
  return ref
}

export function retainOutput(root, name, commit) {
  const git = gitAt(root)
  const ref = blockRef(git, name)
  requireCommit(git, commit)
  git(['update-ref', '--no-deref', ref, commit])
}

export function releaseOutputs(root, prefix) {
  const git = gitAt(root)
  const name = typeof prefix === 'string' ? prefix.replace(/\/$/, '') : prefix
  const refPrefix = blockRef(git, name) + (name === prefix ? '' : '/')
  const refs = git(['for-each-ref', '--format=%(refname)', namespace]).toString().trimEnd().split('\n')
  for (const ref of refs) {
    if (ref.startsWith(refPrefix)) git(['update-ref', '--no-deref', '-d', ref])
  }
}
