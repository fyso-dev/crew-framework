import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function createWorkspace(root, id) {
  const repo = realpathSync(root)
  if (git(repo, 'rev-parse', '--show-toplevel').trimEnd() !== repo) {
    throw new Error('Run crew at the repository root')
  }
  const base = git(repo, 'rev-parse', '--verify', 'HEAD').trim()
  const branch = 'crew/' + id
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'crew-' + id + '-')))
  git(repo, 'worktree', 'add', '-b', branch, cwd, base)
  return { cwd, branch, base }
}

export function changedFiles({ cwd, branch, base }) {
  if (git(cwd, 'rev-parse', 'HEAD').trim() !== base ||
      git(cwd, 'branch', '--show-current').trim() !== branch) {
    throw new Error('Unexpected commit or branch change in the workspace')
  }
  // Disable rename detection to check both the removed and added path.
  const status = git(cwd, 'status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=none')
  return status.split('\0').filter(Boolean).map(entry => entry.slice(3))
}
