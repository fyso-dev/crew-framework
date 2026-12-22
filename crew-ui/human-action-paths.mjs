// Resolves the directories and programs of a human action against the canonical project root, at the moment of use.
// The owner reviews exactly what this returns, and the run recomputes it and refuses any difference, so what is reviewed is what starts.
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'
import { invalid } from './human-action-schema.mjs'

const maxHashBytes = 64 << 20

const inside = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

/** Real directory of a project-relative path. It must stay inside the project (symlinks included) and outside .crew. */
export function resolveProjectDirectory(workspace, path) {
  let real
  try { real = realpathSync(join(workspace, path)) } catch { invalid(`Directory ${JSON.stringify(path)} does not exist`) }
  if (!inside(workspace, real) || inside(join(workspace, '.crew'), real)) invalid(`Directory ${JSON.stringify(path)} is outside the project`)
  if (!statSync(real).isDirectory()) invalid(`${JSON.stringify(path)} is not a directory`)
  return real
}

const executable = path => {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile() } catch { return false }
}

/** Inside the project, state under .crew is off limits except the canonical .crew/tools tree of owner-managed helpers. */
function projectFileAllowed(workspace, real) {
  if (!inside(join(workspace, '.crew'), real)) return true
  const tools = join(workspace, '.crew', 'tools')
  try { return realpathSync(tools) === tools && inside(tools, real) && real !== tools } catch { return false }
}

function identity(workspace, real) {
  const stat = statSync(real)
  if (!inside(workspace, real) || stat.size > maxHashBytes) return `file:${stat.size}:${stat.mtimeMs}:${stat.ino}`
  return 'sha256:' + createHash('sha256').update(readFileSync(real)).digest('hex')
}

/**
 * The file Crew will execute: a PATH lookup for bare names, a project-contained file for relative paths, any absolute path.
 * A relative path may start with ./ and may name .crew/tools/<program>; it can never leave the project or reach other state.
 */
export function resolveProgram(workspace, directory, program, env = process.env) {
  let candidate
  if (isAbsolute(program)) candidate = program
  else if (program.includes('/')) candidate = join(directory, program)
  else {
    const entries = (env.PATH ?? '').split(delimiter)
    if (!entries.length || entries.some(entry => !isAbsolute(entry))) invalid('PATH contains a relative or empty entry. Fix PATH before running this action')
    candidate = entries.map(entry => join(entry, program)).find(executable)
    if (!candidate) invalid(`${JSON.stringify(program)} was not found on PATH`)
  }
  let real
  try { real = realpathSync(candidate) } catch { invalid(`${JSON.stringify(program)} does not exist`) }
  if (!executable(real)) invalid(`${JSON.stringify(program)} is not an executable file`)
  const project = inside(workspace, real)
  if (project ? !projectFileAllowed(workspace, real) : !isAbsolute(program) && program.includes('/'))
    invalid(`${JSON.stringify(program)} is not an executable the project allows`)
  return {program: project ? real : candidate, real, identity: identity(workspace, real)}
}

/** Directory and (when a program is named) program of one step, exactly as they will be used. */
export function resolveTarget(workspace, cwd, program) {
  const directory = resolveProjectDirectory(workspace, cwd)
  return {cwd: directory, ...(program === undefined ? {} : resolveProgram(workspace, directory, program))}
}

/**
 * Every directory and program an action names: the command itself and each precondition, in order. git-head checks run `git`.
 * With `lenient`, an unresolvable step is reported as {error} instead of throwing, so the owner can still read the action.
 */
export function targetsOf(workspace, record, lenient = false) {
  const resolve = (cwd, program) => {
    try { return resolveTarget(workspace, cwd, program) } catch (error) {
      if (!lenient) throw error
      return {error: error.message}
    }
  }
  return {
    action: record.kind === 'command' ? resolve(record.payload.cwd, record.payload.argv[0]) : null,
    checks: record.preconditions.map(check => resolve(check.cwd, check.kind === 'git-head' ? 'git' : check.argv[0])),
  }
}

/** Read a bounded fingerprint without following a replaced or linked role file. */
export async function actionRoleVersion(state, agent) {
  if (typeof agent !== 'string' || !/^[a-z\d][a-z\d._-]{0,79}$/i.test(agent)) invalid('Invalid role')
  const path = join(state,'agents',agent + '.md')
  const handle = await open(path,constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 65536) invalid('Invalid role profile')
    const buffer = Buffer.alloc(info.size + 1)
    const {bytesRead} = await handle.read(buffer)
    const fresh = await lstat(path)
    if (bytesRead !== info.size || info.ino !== fresh.ino || info.dev !== fresh.dev || info.mtimeMs !== fresh.mtimeMs)
      invalid('The role profile changed')
    return createHash('sha256').update(buffer.subarray(0,bytesRead)).digest('hex')
  } finally { await handle.close() }
}
