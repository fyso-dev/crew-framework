// Durable evidence of the directory a wrapped run really executes in, and the optional launch-time guard
// (CREW_REQUIRE_CWD_WITHIN) that refuses to start a run whose real directory is outside the required root.
import { closeSync, realpathSync, writeSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { openStateLog, stateDirectory } from './state-root.mjs'

export const runCwdFile = 'run-cwd.jsonl'

export const withinRoot = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

/** Real (symlink-free) path of the directory the run will execute in. Throws when it does not exist. */
export const realRunCwd = cwd => realpathSync(cwd)

/** Fails closed: the requested directory must resolve, through symlinks, inside the required root. Returns the real directory. */
export function assertCwdWithin(cwd, requiredRoot) {
  let real, root
  try { real = realRunCwd(cwd) } catch { throw new Error('Run directory does not exist: ' + cwd) }
  try { root = realpathSync(requiredRoot) } catch { throw new Error('Required run root does not exist: ' + requiredRoot) }
  if (!withinRoot(root, real)) throw new Error(`Run directory ${real} is outside the required root ${root}; refusing to start`)
  return real
}

export function recordRunCwd(root, record) {
  const sessions = stateDirectory(join(stateDirectory(join(root, '.crew')), 'sessions'), { create: true })
  const fd = openStateLog(join(sessions, runCwdFile))
  try { writeSync(fd, JSON.stringify(record) + '\n') } finally { closeSync(fd) }
}
