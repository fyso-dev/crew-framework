// Removes the installed dependencies of runs that no longer work. Their changes, branches, worktrees and records stay.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ownerIsLive, runIds } from './events.js'
import { verifyWorkspace } from './git.js'
import { closed } from './pr-status.js'
import { groupAlive } from './process-group.js'
import { publicationStatus } from './publication.js'
import { BusyError, runState } from './run-state.js'

const resting = new Set(['paused', 'interrupted', 'failed', 'completed', 'review'])
const published = new Set(['ready', 'merged', 'published'])
const supervised = 'un proceso la está supervisando'

const git = (cwd, ...args) => execFileSync('git', args,
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)

// Only real directories that Git ignores as a whole. A link is neither followed nor removed.
function dependencies({ cwd, base }) {
  // The index is not enough: a file removed from it can still be part of the base or of a commit of the run.
  const tracked = name => git(cwd, '--literal-pathspecs', 'ls-files', '-z', '--', name).length > 0 ||
    [base, 'HEAD'].some(tree => git(cwd, 'ls-tree', '--name-only', '-z', tree, '--', name).length > 0)
  return git(cwd, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')
    .filter(entry => entry.endsWith('/') && basename(entry) === 'node_modules')
    .map(entry => entry.slice(0, -1))
    .filter(name => {
      const path = join(cwd, name)
      // The real path differs when a link is on the way, which could lead outside the worktree.
      return lstatSync(path).isDirectory() && realpathSync(path) === path && !tracked(name)
    })
}

// What the directory takes on disk. A hard link counts once.
function diskUsage(path, seen) {
  const stat = lstatSync(path)
  const key = stat.dev + ':' + stat.ino
  if (seen.has(key)) return 0
  if (stat.nlink > 1) seen.add(key)
  let bytes = (stat.blocks ?? 0) * 512
  if (stat.isDirectory()) for (const name of readdirSync(path)) bytes += diskUsage(join(path, name), seen)
  return bytes
}

function blockRuns(store) {
  return runIds(store.blocksDirectory).map(id => {
    const child = runState(store.blocksDirectory, id)
    return { id, store: child, state: child.read() }
  }).filter(child => child.state)
}

async function refusal(root, state, blocks) {
  if (!resting.has(state.phase)) return 'está en curso o espera aprobación (' + state.phase + ')'
  for (const { group } of [state, ...blocks.map(block => block.state)]) {
    if (group && await groupAlive(group)) return 'sus procesos siguen activos'
  }
  const publication = publicationStatus(state)
  // Publishing again repeats the checks, which need the dependencies.
  if (publication && !published.has(publication.status) && publication.reason !== closed) {
    return 'su publicación está pendiente o bloqueada'
  }
  try {
    verifyWorkspace(root, state.workspace)
  } catch (error) {
    return error.message
  }
}

function found(root, state, blocks) {
  const seen = new Set()
  const notes = []
  const directories = []
  const add = (workspace, prefix) => {
    for (const name of dependencies(workspace)) {
      const path = join(workspace.cwd, name)
      directories.push({ path, label: prefix + name, bytes: diskUsage(path, seen) })
    }
  }
  add(state.workspace, '')
  for (const block of blocks) {
    // A block whose worktree is gone has nothing to remove.
    if (!existsSync(block.state.workspace?.cwd ?? '')) continue
    try {
      verifyWorkspace(root, block.state.workspace)
    } catch (error) {
      notes.push('bloque ' + block.id + ' omitido: ' + error.message)
      continue
    }
    add(block.state.workspace, 'bloque ' + block.id + ': ')
  }
  return { directories, notes }
}

async function inspect(directory, root, id, remove) {
  const store = runState(directory, id)
  const look = async () => {
    const state = store.read()
    const blocks = blockRuns(store)
    const skipped = await refusal(root, state, blocks)
    if (skipped) return { phase: state.phase, skipped, directories: [], notes: [] }
    const result = { phase: state.phase, ...found(root, state, blocks) }
    if (!result.directories.length) return result
    if (!state.task?.setup) {
      result.notes.push('sin task.setup: al retomarla, sus controles tienen que instalar las dependencias')
    }
    if (!remove) return result
    // First, so that the setup runs again even when the removal is interrupted.
    for (const run of [{ store, state }, ...blocks]) {
      if (!run.state.setupReady) continue
      delete run.state.setupReady
      run.store.save(run.state)
    }
    for (const { path } of result.directories) rmSync(path, { recursive: true, force: true })
    return result
  }
  const busy = () => ({ phase: store.read()?.phase, skipped: supervised, directories: [], notes: [] })
  // A preview writes nothing, so it only looks at the owner. A removal takes its place, which refuses a resume.
  if (!remove) return await ownerIsLive(directory, id) ? busy() : look()
  try {
    return await store.withOwner(look, { wait: false, execution: true })
  } catch (error) {
    if (error instanceof BusyError) return busy()
    throw error
  }
}

const size = bytes => (bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + ' GB'
  : (bytes / 1024 ** 2).toFixed(1) + ' MB').replace('.', ',')

export async function cleanRuns({ directory, root, id, remove = false, print = console.log }) {
  if (id !== undefined && !runState(directory, id).read()) {
    throw new Error('No hay estado de supervisión para esa ejecución')
  }
  let total = 0
  let count = 0
  let failed = false
  for (const runId of id === undefined ? runIds(directory) : [id]) {
    try {
      // A directory without state is a run that never started.
      if (!runState(directory, runId).read()) continue
      const { phase, skipped, directories, notes } = await inspect(directory, root, runId, remove)
      if (skipped) {
        print(runId + ' · ' + phase + ' · omitida: ' + skipped)
        continue
      }
      if (directories.length) print(runId + ' · ' + phase)
      for (const { label, bytes } of directories) {
        print('  ' + label + ' · ' + size(bytes))
        total += bytes
        count++
      }
      for (const note of notes) print('  ' + note)
    } catch (error) {
      failed = true
      print(runId + ' · error: ' + error.message)
    }
  }
  if (!count) print('No hay dependencias para borrar.')
  else if (remove) print('Se liberaron ' + size(total) + ' en ' + count + ' directorios.')
  else {
    print('Total: ' + size(total) + ' en ' + count + ' directorios. No se borró nada. Para borrarlos: crew-factory clean ' +
      (id === undefined ? '' : id + ' ') + '--yes')
  }
  return failed ? 1 : 0
}
