import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { changedEntries, trackedBasePaths } from './git.js'

function pathStamp(cwd, file, ancestors) {
  // The empty relative path represents the worktree root.
  let path = ''
  let stat = lstatSync(cwd, { bigint: true, throwIfNoEntry: false })
  for (const part of file.split('/')) {
    if (part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git') {
      throw new Error('Unsupported candidate entry: ' + JSON.stringify(file))
    }
    if (!stat?.isDirectory()) return null
    if (!ancestors.has(path)) {
      ancestors.set(path, {
        identity: [stat.dev, stat.ino].join(':'),
        ctime: String(stat.ctimeNs),
        mtime: String(stat.mtimeNs),
      })
    }
    path = path ? path + '/' + part : part
    stat = lstatSync(join(cwd, path), { bigint: true, throwIfNoEntry: false })
  }
  return stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].join(':') : null
}

function changedAncestors(before, after) {
  const changed = new Set()
  for (const [path, stamp] of before) {
    const current = after.get(path)
    // Entry churn updates both timestamps. A rename can update only ctime.
    if (!current || current.identity !== stamp.identity ||
        (current.ctime !== stamp.ctime && current.mtime === stamp.mtime)) {
      changed.add(path)
    }
  }
  return changed
}

function hasChangedAncestor(file, changed) {
  if (changed.has('')) return true
  for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
    if (changed.has(file.slice(0, end))) return true
  }
  return false
}

function scopeStamps(cwd, files) {
  const ancestors = new Map()
  const leaves = files.map(file => [file, pathStamp(cwd, file, ancestors)])
  return { leaves, ancestors }
}

export function trackUnchangedInputs(workspace, allowed, candidateFiles) {
  const changed = new Set(candidateFiles)
  const files = trackedBasePaths(workspace).filter(file => allowed.has(file) && !changed.has(file))
  return () => {
    const before = scopeStamps(workspace.cwd, files)
    // The files written since then, which can be none when only a directory changed, or null.
    return () => {
      const after = scopeStamps(workspace.cwd, files)
      const written = files.filter((file, index) => before.leaves[index][1] !== after.leaves[index][1])
      return written.length || changedAncestors(before.ancestors, after.ancestors).size > 0 ? written : null
    }
  }
}

function protectedPaths(workspace, allowed) {
  return trackedBasePaths(workspace).filter(file => !allowed.has(file)).sort()
}

function fingerprint(leaves) {
  return createHash('sha256').update(JSON.stringify(leaves)).digest('hex')
}

export function scopeBaselineChanged(workspace, allowed, checkpoint) {
  const current = scopeStamps(workspace.cwd, protectedPaths(workspace, allowed))
  return fingerprint(current.leaves) !== checkpoint.scopeBaseline ||
    changedAncestors(checkpoint.scopeAncestors ?? [], current.ancestors).size > 0
}

export function trackScopeBoundary(workspace, allowed) {
  const files = protectedPaths(workspace, allowed)
  const { leaves, ancestors } = scopeStamps(workspace.cwd, files)
  let previousAncestors = ancestors
  return {
    fingerprint: () => fingerprint(leaves),
    ancestors: () => [...previousAncestors],
    advance() {
      const current = scopeStamps(workspace.cwd, files)
      const changed = changedAncestors(previousAncestors, current.ancestors)
      const unexpected = leaves
        .filter(([file, stamp], index) => current.leaves[index][1] !== stamp || hasChangedAncestor(file, changed))
        .map(([file]) => file)
      if (!unexpected.length) previousAncestors = current.ancestors
      return unexpected
    },
  }
}

export function startScopeMonitor(workspace, allowed, { onChange, onViolation, onError, intervalMs = 250 }) {
  let previous = '[]'
  // New paths outside the scope that one read saw. An editor that writes through a
  // temporary sibling has renamed it by the next read, so only a path that a second
  // read finds is reported. None is forgotten: one that comes and goes is caught too.
  // What is still there when the worker ends is judged by the final scope checks.
  const seen = new Set()
  const timer = setInterval(() => {
    let entries
    try {
      entries = changedEntries(workspace)
    } catch (error) {
      stop()
      onError(error)
      return
    }
    const files = []
    for (const { file, untracked } of entries) {
      if (untracked && !allowed.has(file) && !seen.has(file)) seen.add(file)
      else files.push(file)
    }
    files.sort()
    const snapshot = JSON.stringify(files)
    if (snapshot === previous) return
    previous = snapshot
    onChange(files)
    const outside = files.filter(file => !allowed.has(file))
    if (outside.length) {
      stop()
      onViolation(outside)
    }
  }, intervalMs)
  const stop = () => clearInterval(timer)
  return stop
}
