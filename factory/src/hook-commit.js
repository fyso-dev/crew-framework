// A commit made by `git commit`, so the hooks of the repository run: some repositories
// require proof in CI that they did. Crew never writes that proof itself.
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { requireSameCandidate } from './candidate.js'
import { buildTree, captureDeliveryCandidate } from './delivery.js'
import { git } from './github.js'
import { spawnGroup } from './process-group.js'
import { redact } from './redact.js'

const hookMinutes = 10
const outputLimit = 1500

function hasHook(cwd) {
  return ['pre-commit', 'commit-msg'].some(name => {
    try {
      accessSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/' + name]), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

const outputTail = output => redact(output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n')
  .replace(/[\p{Cc}\p{Cf}]/gu, character => /[\n\t]/.test(character) ? character : ''))
  .trim().slice(-outputLimit)

// The hooks run like a check: in the worktree of the run, with its environment and
// its process supervision, plus a time limit.
async function runCommit(cwd, args, control) {
  const { child, completion, stop } = spawnGroup('git', args, { cwd, withStderr: true, control })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', text => { output = (output + text).slice(-16_384) })
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, hookMinutes * 60_000)
  try {
    const result = await completion
    control.signal.throwIfAborted()
    return { ...result, timedOut, output }
  } finally {
    clearTimeout(timer)
  }
}

// Why the commit that the hooks left is not the reviewed one, or nothing.
function commitChange(root, sha, { head, tree, title }) {
  const commit = git(root, ['cat-file', 'commit', sha])
  const end = commit.indexOf('\n\n')
  const headers = commit.slice(0, end).split('\n')
  const [subject, separator] = commit.slice(end + 2).split('\n')
  if (headers[0] !== 'tree ' + tree) return 'Un hook cambió el contenido del commit.'
  if (headers.filter(line => line.startsWith('parent ')).join() !== 'parent ' + head) {
    return 'Un hook cambió el commit padre.'
  }
  if (subject !== title.trimEnd() || separator) return 'Un hook cambió el título del commit.'
}

// Commits the reviewed tree on the validated head without moving any branch, index
// or configuration: HEAD and the index live in a temporary detached worktree, and
// the files are the ones of the run, where the checks left their dependencies.
export async function commitWithHooks({ root, workspace, expected, head, title, control }) {
  const { cwd } = workspace
  if (!hasHook(cwd)) {
    throw new Error('commitHooks está activo y no hay hooks pre-commit ni commit-msg ejecutables. ' +
      'No se publicó nada: configura los hooks del repositorio (core.hooksPath).')
  }
  const tree = buildTree(root, workspace, expected.candidate, expected.files)
  const directory = mkdtempSync(join(tmpdir(), 'crew-commit-'))
  const detached = join(directory, 'head')
  try {
    git(root, ['worktree', 'add', '--detach', '--no-checkout', detached, head])
    const at = ['--git-dir=' + git(detached, ['rev-parse', '--absolute-git-dir']), '--work-tree=' + cwd]
    git(cwd, [...at, 'read-tree', tree])
    git(cwd, [...at, 'update-index', '-q', '--refresh'])
    const { code, signal, error, timedOut, output } = await runCommit(cwd,
      ['--no-replace-objects', ...at, 'commit', '--no-gpg-sign', '-m', title], control)
    // A hook may rewrite a file with the same content, so only the content counts.
    let after
    try {
      after = captureDeliveryCandidate(root, workspace)
      requireSameCandidate({ candidate: expected.candidate }, after)
    } catch {
      after = undefined
    }
    let sha, problem
    if (timedOut) {
      problem = 'Los hooks del repositorio superaron los ' + hookMinutes + ' minutos.'
    } else if (error || signal || code !== 0) {
      problem = 'El commit con los hooks del repositorio falló (' + (error ?? signal ?? 'código ' + code) + ').'
    } else {
      sha = git(cwd, [...at, 'rev-parse', 'HEAD'])
      problem = commitChange(root, sha, { head, tree, title })
    }
    if (!after) {
      problem = (problem ? problem + ' Además, un hook' : 'Un hook') + ' modificó archivos del worktree ' + cwd +
        ': descarta esos cambios antes de reintentar.'
    }
    if (problem) {
      const tail = outputTail(output)
      throw new Error(problem + ' No se publicó nada.' + (tail && '\nFinal de la salida:\n' + tail + '\n'))
    }
    return { sha, expected: after }
  } finally {
    try {
      git(root, ['worktree', 'remove', '--force', detached])
    } catch {
      // It was never added; git prunes anything left of it.
    }
    rmSync(directory, { recursive: true, force: true })
  }
}
