import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { git as quietGit, networkEnv } from './github.js'
import { spawnGroup } from './process-group.js'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

// A run starts at HEAD, or at the given commit when the work already exists.
export function planWorkspace(root, id, commit) {
  const repo = realpathSync(root)
  if (git(repo, 'rev-parse', '--show-toplevel').trimEnd() !== repo) {
    throw new Error('Run crew at the repository root')
  }
  const base = git(repo, 'rev-parse', '--verify', commit ? commit + '^{commit}' : 'HEAD').trim()
  const branch = 'crew/' + id
  if (git(repo, 'branch', '--list', branch).trim()) throw new Error('Branch already exists: ' + branch)
  const cwd = join(realpathSync(tmpdir()), 'crew-' + id + '-' + randomUUID())
  return { cwd, branch, base }
}

export function createWorkspace(root, id, workspace = planWorkspace(root, id)) {
  const { cwd, branch, base } = workspace
  git(root, 'worktree', 'add', '-b', branch, cwd, base)
  return workspace
}

function worktreeRecords(root) {
  return git(root, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    .map(entry => entry.split('\0'))
}

export async function prepareWorkspace(root, { cwd, branch, base }, control, { recovering }) {
  let args = ['worktree', 'add', '-b', branch, cwd, base]
  if (recovering && git(root, 'branch', '--list', branch).trim()) {
    const ref = 'refs/heads/' + branch
    if (git(root, 'rev-parse', '--verify', ref).trim() !== base ||
        worktreeRecords(root).some(fields => fields.includes('branch ' + ref))) {
      throw new Error('La rama del worktree interrumpido ya se usa o cambió de commit')
    }
    args = ['worktree', 'add', cwd, branch]
  }
  const { child, completion } = spawnGroup('git', args, { cwd: root, withStderr: true, control })
  child.stdout.resume()
  let output = ''
  child.stderr.setEncoding('utf8').on('data', text => { output = (output + text).slice(-4096) })
  const { code, error, signal } = await completion
  control.signal.throwIfAborted()
  if (code !== 0) throw new Error('No se pudo crear el worktree: ' + (output.trim() || error || signal || code))
}

export function verifyWorkspace(root, workspace) {
  const { cwd, branch, base } = workspace
  if (!existsSync(cwd) || realpathSync(cwd) !== cwd) {
    throw new Error('El worktree de la ejecución no está disponible: ' + cwd)
  }
  const fields = worktreeRecords(root).find(record => record[0] === 'worktree ' + cwd) ?? []
  if (!fields.includes('HEAD ' + base) || !fields.includes('branch refs/heads/' + branch)) {
    throw new Error('El worktree registrado cambió de rama o commit base')
  }
  if (git(cwd, 'rev-parse', '--show-toplevel').trimEnd() !== cwd ||
      git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').trimEnd() !==
      git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').trimEnd()) {
    throw new Error('El worktree registrado no pertenece al repositorio')
  }
}

function verifyCandidateBase({ cwd, branch, base }) {
  if (git(cwd, 'rev-parse', 'HEAD').trim() !== base ||
      git(cwd, 'branch', '--show-current').trim() !== branch) {
    throw new Error('Unexpected commit or branch change in the workspace')
  }
}

function pathRecords(cwd, ...args) {
  const bytes = execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const decoded = bytes.toString('utf8')
  if (!Buffer.from(decoded).equals(bytes)) throw new Error('Unsupported non-UTF-8 candidate path')
  return decoded.split('\0').filter(Boolean)
}

export function trackedBasePaths({ cwd, base }) {
  return pathRecords(cwd, 'ls-tree', '-rz', '--name-only', base)
}

export function candidateInputs(workspace) {
  verifyCandidateBase(workspace)
  const { cwd, base } = workspace
  const records = (...args) => pathRecords(cwd, ...args)
  return {
    format: git(cwd, 'rev-parse', '--show-object-format').trim(),
    tree: records('ls-tree', '-rz', base),
    index: records('ls-files', '--stage', '-z'),
    stagedPaths: records('diff', '--cached', '--name-only', '--no-renames',
      '--ita-invisible-in-index', '-z', base, '--'),
    untracked: records('ls-files', '--others', '--exclude-standard', '-z'),
  }
}

// Each changed path, and whether git knows nothing about it: untracked, and not also
// a removal from the index.
export function changedEntries(workspace) {
  verifyCandidateBase(workspace)
  const { cwd } = workspace
  // Disable rename detection to check both the removed and added path.
  const status = git(cwd, 'status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=none')
  const entries = new Map()
  for (const record of status.split('\0').filter(Boolean)) {
    const file = record.slice(3)
    entries.set(file, record.startsWith('??') && (entries.get(file) ?? true))
  }
  return [...entries].map(([file, untracked]) => ({ file, untracked }))
}

export function changedFiles(workspace) {
  return changedEntries(workspace).map(({ file }) => file)
}

export function showDiff(workspace) {
  const { cwd, base } = workspace
  function diff(args, allowedExit) {
    const result = spawnSync('git', ['diff', '--no-ext-diff', '--no-textconv', ...args], { cwd, stdio: 'inherit' })
    if (result.error) throw result.error
    if (!allowedExit.includes(result.status)) throw new Error('Git no pudo mostrar los cambios')
  }
  diff([base, '--'], [0])
  const untracked = git(cwd, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)
  for (const file of untracked) diff(['--no-index', '--', '/dev/null', file], [0, 1])
}

export class ProjectBaseError extends Error {}

export async function syncProjectBase(root, branch, signal) {
  const ref = 'refs/heads/' + branch
  function checkout() {
    if (quietGit(root, ['rev-parse', '--symbolic-full-name', 'HEAD']) !== ref) {
      throw new ProjectBaseError('El checkout debe estar en la rama base configurada.')
    }
    const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']
    if (quietGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'],
      { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }) ||
        operations.some(name => existsSync(quietGit(root, ['rev-parse', '--path-format=absolute', '--git-path', name])))) {
      throw new ProjectBaseError('El checkout tiene cambios o una operación de Git en curso.')
    }
    return quietGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
  }
  checkout()
  // A private ref keeps concurrent fetches and other linked checkouts from
  // changing the commit selected by this pass.
  const fetched = 'refs/crew/fetch/' + randomUUID()
  try {
    try {
      await promisify(execFile)('git', ['--no-replace-objects', 'fetch', '--no-tags',
        '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', 'origin', ref + ':' + fetched],
      { cwd: root, env: networkEnv(), timeout: 30_000, killSignal: 'SIGKILL', signal })
    } catch {
      signal.throwIfAborted()
      throw new ProjectBaseError('No se pudo traer la rama base desde origin.')
    }
    signal.throwIfAborted()
    const head = checkout()
    const sha = quietGit(root, ['rev-parse', '--verify', fetched + '^{commit}'])
    if (head !== sha) {
      try {
        quietGit(root, ['merge-base', '--is-ancestor', head, sha])
      } catch {
        throw new ProjectBaseError('La rama base está adelantada o divergió de origin.')
      }
      quietGit(root, ['-c', 'merge.autostash=false', 'merge', '--ff-only', '--no-autostash', sha])
    }
    if (checkout() !== sha) throw new ProjectBaseError('El checkout cambió durante la sincronización.')
    return { ref, sha }
  } finally {
    quietGit(root, ['update-ref', '-d', fetched])
  }
}
