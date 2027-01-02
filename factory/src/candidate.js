import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { candidateInputs } from './git.js'

function unsupported(path) {
  return new Error('Unsupported candidate entry: ' + JSON.stringify(path))
}

function validatePath(path) {
  if (path.split('/').some(part => ['', '.', '..', '.git'].includes(part.toLowerCase()))) {
    throw unsupported(path)
  }
}

export function parseEntries(records, index) {
  const entries = new Map()
  for (const record of records) {
    const separator = record.indexOf('\t')
    const path = record.slice(separator + 1)
    validatePath(path)
    const [mode, second, third] = record.slice(0, separator).split(' ')
    if (!['100644', '100755', '120000'].includes(mode) || (index && third !== '0')) {
      throw unsupported(path)
    }
    entries.set(path, [mode, index ? second : third])
  }
  return entries
}

function workingEntry(cwd, path, format, untracked) {
  const parts = path.split('/')
  let full = cwd
  let stat
  try {
    for (const [index, part] of parts.entries()) {
      full = join(full, part)
      stat = lstatSync(full, { bigint: true })
      if (index < parts.length - 1 && !stat.isDirectory()) return null
    }
  } catch (error) {
    if (!untracked && error.code === 'ENOENT') return null
    throw error
  }
  // A directory can replace a deleted tracked file. Its files have their own entries.
  if (stat.isDirectory() && !untracked) return null
  const symlink = stat.isSymbolicLink()
  if (!symlink && !stat.isFile()) throw unsupported(path)
  const bytes = symlink ? readlinkSync(full, { encoding: 'buffer' }) : readFileSync(full)
  const current = lstatSync(full, { bigint: true })
  if (current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs) {
    throw new Error('Candidate changed while being captured: ' + JSON.stringify(path))
  }
  const permissions = Number(stat.mode & 0o7777n)
  const mode = symlink ? '120000' : permissions & 0o100 ? '100755' : '100644'
  const object = createHash(format).update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
  const content = createHash('sha256').update(bytes).digest('hex')
  return { mode, object, content, permissions, stamp: [String(stat.ino), String(stat.ctimeNs)] }
}

function treeId(entries, format) {
  const root = new Map()
  for (const [path, entry] of entries) {
    const parts = path.split('/')
    const name = parts.pop()
    let directory = root
    for (const part of parts) {
      if (!directory.has(part)) directory.set(part, new Map())
      directory = directory.get(part)
    }
    directory.set(name, entry)
  }

  function hashTree(directory) {
    const records = [...directory].map(([name, entry]) => {
      const nested = entry instanceof Map
      const [mode, object] = nested ? ['40000', hashTree(entry)] : entry
      return {
        key: Buffer.from(nested ? name + '/' : name),
        bytes: Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), Buffer.from(object, 'hex')]),
      }
    })
    records.sort((a, b) => Buffer.compare(a.key, b.key))
    const bytes = Buffer.concat(records.map(record => record.bytes))
    return createHash(format).update('tree ' + bytes.length + '\0').update(bytes).digest('hex')
  }

  return hashTree(root)
}

export function captureCandidate(workspace) {
  const { base, cwd } = workspace
  const { tree, index, format, stagedPaths, untracked } = candidateInputs(workspace)
  const original = parseEntries(tree, false)
  const staged = parseEntries(index, true)
  const changedIndex = new Set(stagedPaths)
  for (const path of staged.keys()) {
    if (!original.has(path) && !changedIndex.has(path)) throw unsupported(path)
  }
  const newPaths = new Set(untracked)
  const paths = [...new Set([...original.keys(), ...staged.keys(), ...newPaths])].sort()
  const changes = []
  const stamps = []
  const workingTree = new Map()
  let hasTreeChanges = false
  for (const path of paths) {
    validatePath(path)
    const [baseMode, baseObject] = original.get(path) ?? []
    const entry = staged.get(path) ?? null
    const working = workingEntry(cwd, path, format, newPaths.has(path))
    const indexChanged = (entry?.[0] !== baseMode || entry?.[1] !== baseObject)
    const worktreeChanged = working?.mode !== baseMode || working?.object !== baseObject
    if (working) workingTree.set(path, [working.mode, working.object])
    hasTreeChanges ||= worktreeChanged
    if (indexChanged || worktreeChanged) {
      changes.push([path, entry, working && [working.mode, working.permissions, working.content]])
      stamps.push(working?.stamp ?? null)
    }
  }
  // The base supplies the old side. Each record encodes the index and on-disk sides.
  const digest = createHash('sha256').update(JSON.stringify([1, base, changes])).digest('hex')
  // The review binds both the index and the on-disk contents. Integration uses
  // the final on-disk snapshot, including tracked deletions and untracked files.
  const candidate = { version: 1, base, digest, tree: hasTreeChanges ? treeId(workingTree, format) : null }
  // Keep write detection separate from the durable, content-only identity.
  return { candidate, files: changes.map(([path]) => path), stamps }
}

export function requireSameCandidate(expected, actual) {
  if (expected.candidate.digest !== actual.candidate.digest ||
      expected.candidate.tree !== actual.candidate.tree ||
      (expected.stamps && JSON.stringify(expected.stamps) !== JSON.stringify(actual.stamps))) {
    throw new Error('Candidate changed during verification')
  }
}
