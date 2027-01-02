// A commit made by `git commit`, so the hooks of the repository run: some repositories
// require proof in CI that they did. Crew never writes that proof itself.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { requireSameCandidate } from './candidate.js'
import { buildTree, captureDeliveryCandidate } from './delivery.js'
import { git } from './github.js'
import { spawnGroup } from './process-group.js'
import { redact } from './redact.js'

export const hookLimit = 10 * 60_000
const outputLimit = 1500
// Variables that would point git somewhere else than the repository it is given.
const repositoryVariables = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR',
  'GIT_NAMESPACE']

function ownEnvironment(extra) {
  const env = { ...process.env, ...extra }
  for (const name of repositoryVariables) delete env[name]
  return env
}

const commonDirectory = root => git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
// The checkout is part of the name: its worktrees share the directory but not their runs.
const repositoryPath = (root, run) => join(commonDirectory(root),
  'crew-commit-' + createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 12) + '-' + run)

// Only Crew uses this name, and one publication of a run happens at a time.
export function removeCommitRepository(root, run) {
  rmSync(repositoryPath(root, run), { recursive: true, force: true })
}

function setting(cwd, key) {
  try {
    return git(cwd, ['config', '--get', key])
  } catch {
    return undefined
  }
}

// The hooks get a repository of their own, so that whatever they write with git, in its
// configuration, refs or index, stays in it. It reads the configuration of the real one,
// borrows its objects and has a copy of its refs.
function createRepository(root, cwd, directory, head) {
  const common = commonDirectory(root)
  git(root, ['init', '-q', '--bare', '--template=', '--object-format=' + git(root, ['rev-parse', '--show-object-format']),
    directory], { env: ownEnvironment({ GIT_DEFAULT_REF_FORMAT: 'files' }) })
  for (const name of ['info', 'objects/info']) mkdirSync(join(directory, name), { recursive: true })
  writeFileSync(join(directory, 'objects/info/alternates'), join(common, 'objects') + '\n')
  for (const name of ['shallow', 'info/exclude', 'info/attributes']) {
    if (existsSync(join(common, name))) copyFileSync(join(common, name), join(directory, name))
  }

  const refs = git(root, ['for-each-ref', '--format=%(objectname)%09%(refname)%09%(symref)'], { maxBuffer: Infinity })
    .split('\n').filter(Boolean).map(line => line.split('\t'))
  writeFileSync(join(directory, 'packed-refs'),
    refs.filter(([, , target]) => !target).map(([sha, name]) => sha + ' ' + name + '\n').join(''))
  writeFileSync(join(directory, 'HEAD'), head + '\n')
  const env = ownEnvironment()
  const own = (...args) => git(root, ['--git-dir=' + directory, ...args], { env })
  for (const [, name, target] of refs) if (target) own('symbolic-ref', name, target)

  const config = (...args) => own('config', '--file', join(directory, 'config'), ...args)
  config('core.bare', 'false')
  config('--add', 'include.path', join(common, 'config'))
  config('--add', 'include.path', join(git(cwd, ['rev-parse', '--absolute-git-dir']), 'config.worktree'))
  // An identity chosen by the path of the repository has to stay the same. It goes
  // after the included files, so it wins.
  for (const key of ['user.name', 'user.email']) {
    const value = setting(cwd, key)
    if (value !== undefined) config(key, value)
  }
  if (setting(cwd, 'core.hooksPath') === undefined) config('core.hooksPath', join(common, 'hooks'))
}

function hasHook(cwd, localDelivery) {
  // Publication still requires a hook that enforces its existing approval contract.
  const hooks = ['pre-commit', 'commit-msg']
  if (localDelivery === true) hooks.push('prepare-commit-msg', 'post-commit')
  return hooks.some(name => {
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
// its process supervision, plus a time limit. Cancelling Crew stops them too.
async function runCommit(cwd, args, control, limit) {
  const cancel = new AbortController()
  const stopCommit = () => cancel.abort()
  const signals = ['SIGINT', 'SIGTERM']
  for (const name of signals) process.on(name, stopCommit)
  let timer
  try {
    const { child, completion, stop } = spawnGroup('git', args, {
      cwd, env: ownEnvironment(), withStderr: true,
      control: { signal: AbortSignal.any([control.signal, cancel.signal]), setGroup: group => control.setGroup(group) },
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', text => { output = (output + text).slice(-16_384) })
    }
    let timedOut = false
    timer = setTimeout(() => {
      timedOut = true
      stop()
    }, limit)
    const result = await completion
    return { ...result, timedOut, cancelled: cancel.signal.aborted || control.signal.aborted, output }
  } finally {
    clearTimeout(timer)
    for (const name of signals) process.off(name, stopCommit)
  }
}

// Why the commit that the hooks left is not the reviewed one, or nothing.
function commitChange(commit, { head, tree, title }) {
  const end = commit.indexOf('\n\n')
  const headers = commit.slice(0, end).split('\n')
  const [subject, separator] = commit.slice(end + 2).split('\n')
  if (headers[0] !== 'tree ' + tree) return 'Un hook cambió el contenido del commit.'
  if (headers.filter(line => line.startsWith('parent ')).join() !== 'parent ' + head) {
    return 'Un hook cambió el commit padre.'
  }
  if (subject !== title.trimEnd() || separator) return 'Un hook cambió el título del commit.'
}

const quoted = text => "'" + text.replaceAll("'", "'\\''") + "'"

// The correction is not committed anywhere yet, so restoring from HEAD would lose it.
function restoreHint(at, cwd, tree) {
  git(cwd, [...at, 'read-tree', tree])
  const added = git(cwd, [...at, 'ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  return ' Para volver al contenido aprobado ejecuta: git -C ' + quoted(cwd) + ' restore --source=' + tree +
    ' --worktree -- .' + (added.length ? ' Después borra lo que agregó el hook: ' + added.map(quoted).join(' ') + '.' : '') +
    ' No uses checkout ni restore sin --source: quitan la corrección aprobada.'
}

// Commits the reviewed tree on the validated head in a repository of its own, so that
// no branch, index or configuration of the person moves. The files are the ones of the
// run, where the checks left their dependencies.
export async function commitWithHooks({ root, workspace, expected, head, title, run, control, limit = hookLimit, localDelivery = false }) {
  const { cwd } = workspace
  if (!hasHook(cwd, localDelivery)) {
    if (localDelivery === true) throw new Error('No hay hooks de commit ejecutables para la entrega local.')
    throw new Error('commitHooks está activo y no hay hooks pre-commit ni commit-msg ejecutables. ' +
      'No se publicó nada: configura los hooks del repositorio (core.hooksPath).')
  }
  const tree = buildTree(root, workspace, expected.candidate, expected.files)
  const directory = repositoryPath(root, run)
  try {
    removeCommitRepository(root, run)
    createRepository(root, cwd, directory, head)
    const at = ['--git-dir=' + directory, '--work-tree=' + cwd]
    const own = (...args) => git(cwd, [...at, ...args], { env: ownEnvironment() })
    own('read-tree', tree)
    own('update-index', '-q', '--refresh')
    const { code, signal, error, timedOut, cancelled, output } = await runCommit(cwd,
      ['--no-replace-objects', ...at, 'commit', '--no-gpg-sign', '-m', title], control, limit)
    // A hook may rewrite a file with the same content, so only the content counts.
    let after
    try {
      after = captureDeliveryCandidate(root, workspace)
      requireSameCandidate({ candidate: expected.candidate }, after)
    } catch {
      after = undefined
    }
    let sha, commit, problem
    if (cancelled) {
      problem = 'La publicación se canceló mientras corrían los hooks.'
    } else if (timedOut) {
      problem = 'Los hooks del repositorio superaron el límite de ' + limit / 60_000 + ' minutos.'
    } else if (error || signal || code !== 0) {
      problem = 'El commit con los hooks del repositorio falló (' + (error ?? signal ?? 'código ' + code) + ').'
    } else {
      sha = own('rev-parse', 'HEAD')
      // The exact bytes, so the real repository gets the same object.
      commit = execFileSync('git', ['--no-replace-objects', ...at, 'cat-file', 'commit', sha],
        { cwd, env: ownEnvironment(), maxBuffer: Infinity })
      problem = commitChange(commit.toString('utf8'), { head, tree, title })
    }
    if (!after) {
      problem = (problem ? problem + ' Además, un hook' : 'Un hook') + ' modificó archivos del worktree.' +
        restoreHint(at, cwd, tree)
    }
    if (problem) {
      const tail = outputTail(output)
      throw new Error(problem + ' No se publicó nada.' + (tail && '\nFinal de la salida:\n' + tail + '\n'))
    }
    if (git(root, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: commit }) !== sha) {
      throw new Error('No se pudo copiar el commit de los hooks al repositorio. No se publicó nada.')
    }
    return { sha, expected: after }
  } finally {
    removeCommitRepository(root, run)
  }
}
