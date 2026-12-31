// Where a ticket session may run and where it really ran.
// - launchTarget: the validated checkout a launch must use (no fallback to any other checkout).
// - sessionPlacement: durable evidence of a session's effective directory, classified against the ticket worktree.
//   "unknown" is kept for sessions without recorded evidence; it is never promoted to inside or outside.
import { matchesRunLabel } from './run-label.mjs'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

import { readLaunchRecord, readyTickets, ticketPattern, ticketWorktree, uuidPattern } from './operator.mjs'

const run = promisify(execFile)
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const clean = (env = process.env) => {
  const result = {...env, GIT_OPTIONAL_LOCKS:'0', GIT_TERMINAL_PROMPT:'0', LC_ALL:'C'}
  for (const name of Object.keys(result)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY)$/.test(name)) delete result[name]
  // A checkout's configuration can name a program that git runs, and no git command needs the tracker's token.
  delete result.JIRA_API_TOKEN
  return result
}

/** Read-only git. Never takes optional locks, so inspecting a checkout cannot change it. */
export async function git(cwd, args, {input, env, timeout = 0} = {}) {
  const child = run('git', ['--no-optional-locks', ...args],
    {cwd, env:clean(env), maxBuffer:256 * 1024 * 1024, encoding:'utf8', timeout})
  if (input !== undefined) child.child.stdin.end(input)
  return (await child).stdout
}

export const within = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

const fail = (message, code, status = 409) => Object.assign(Error(message), {code, status})

/**
 * The only directory a launch may use for a ticket: the worktree root. It fails with an explicit error, before any process starts, when the
 * ticket has no worktree, when its entry is a symlink or resolves elsewhere, or when the root is not itself a
 * git checkout (git would otherwise silently resolve a parent checkout).
 */
export async function launchTarget(workspace, ticket) {
  if (!ticketPattern.test(ticket ?? '')) throw fail('An explicit ticket (ETP-n) is required', 'invalid_ticket', 400)
  let worktree, cwd
  // A symlinked or non-directory ticket entry is unsafe, not "missing": say so and never follow it.
  const entry = await lstat(join(await realpath(workspace), 'worktrees', ticket)).catch(() => null)
  if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) throw fail(`Ticket ${ticket} worktree entry is a symlink or not a directory; nothing was launched`, 'unsafe_worktree', 403)
  try { worktree = await ticketWorktree(workspace, ticket) } catch (error) {
    if (error.status === 404) throw fail(`Ticket ${ticket} has no worktree in this project; nothing was launched. Create it with the create-worktree action (bin/worktree ${ticket}). No other checkout is used.`, 'no_worktree', 404)
    throw fail(`Ticket ${ticket} worktree is not usable: ${error.message}`, 'unsafe_worktree', error.status ?? 403)
  }
  cwd = worktree  // The working directory is always the worktree root; the other repositories are reached from it.
  let top
  try { top = await realpath((await git(cwd, ['rev-parse', '--show-toplevel'])).trim()) } catch {
    throw fail(`Ticket ${ticket} directory ${cwd} is not a git checkout; nothing was launched`, 'not_a_checkout')
  }
  if (top !== cwd || !within(worktree, top)) throw fail(`Ticket ${ticket} directory ${cwd} resolves to checkout ${top}, outside the authorized one; nothing was launched`, 'wrong_checkout', 403)
  return {worktree, cwd}
}

/** Tickets a launch would accept right now. */
export const readyLaunchTickets = workspace => readyTickets(workspace, launchTarget)

/** inside | outside | unknown for one observed directory. A missing directory is compared as written, never guessed. */
export async function classifyCwd(worktree, observed) {
  if (typeof observed !== 'string' || !isAbsolute(observed)) return {state:'unknown', path:null}
  const path = await realpath(observed).catch(() => observed)
  return {state:within(worktree, path) ? 'inside' : 'outside', path}
}

/** Run-directory evidence written by `crew run` (tools/run-cwd.mjs), newest records only. */
export async function readRunCwds(state, limit = 4 * 1024 * 1024) {
  let file
  try {
    file = await open(join(state, 'sessions', 'run-cwd.jsonl'), readFlags)
    const stat = await file.stat()
    if (!stat.isFile()) return []
    const size = Math.min(stat.size, limit)
    const buffer = Buffer.alloc(size)
    const {bytesRead} = await file.read(buffer, 0, size, stat.size - size)
    return buffer.subarray(0, bytesRead).toString('utf8').split('\n').flatMap(line => {
      try {
        const row = JSON.parse(line)
        return typeof row?.session === 'string' && typeof row.label === 'string' && typeof row.cwd === 'string' && isAbsolute(row.cwd) ? [row] : []
      } catch { return [] }
    })
  } catch { return [] } finally { await file?.close() }
}

export const claudeProjectsRoot = (env = process.env) => join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')

/** Path of the native Claude transcript of a session id, wherever its project folder is. */
export async function nativeTranscript(root, id) {
  if (!uuidPattern.test(id ?? '')) return null
  for (const entry of await readdir(root, {withFileTypes:true}).catch(() => [])) {
    if (!entry.isDirectory()) continue
    const path = join(root, entry.name, id + '.jsonl')
    const info = await lstat(path).catch(() => null)
    if (info?.isFile()) return path
  }
  return null
}

/** The directory Claude itself recorded for the session (first transcript row that has one). */
export async function nativeClaudeCwd(root, id) {
  const path = await nativeTranscript(root, id)
  if (!path) return null
  let file
  try {
    file = await open(path, readFlags)
    const buffer = Buffer.alloc(512 * 1024)
    const {bytesRead} = await file.read(buffer, 0, buffer.length, 0)
    for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n')) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (row?.sessionId === id && typeof row.cwd === 'string' && isAbsolute(row.cwd)) return {cwd:row.cwd, transcript:path}
    }
  } catch { /* A rotating transcript is simply not evidence yet. */ } finally { await file?.close() }
  return null
}

/**
 * Placement of one session of a ticket. Evidence, strongest first: the directory Claude recorded natively, the directory
 * `crew run` recorded for the labelled run, and the directory Crew launched it in. Any evidence outside the worktree marks
 * the session; with no evidence at all the state stays "unknown" (legacy sessions remain listed and consultable).
 */
export async function sessionPlacement({workspace, state, ticket, sessionId, claudeRoot = claudeProjectsRoot(), runs, worktree, nativeCwd}) {
  worktree ??= await ticketWorktree(workspace, ticket).catch(() => null)
  const evidence = []
  // nativeCwd lets a caller that already read the transcript (the feed) skip the lookup; null means "known to have none".
  const native = nativeCwd === undefined ? await nativeClaudeCwd(claudeRoot, sessionId) : nativeCwd && {cwd:nativeCwd}
  if (native) evidence.push({source:'claude-transcript', cwd:native.cwd})
  const label = 'claude-' + sessionId.slice(0, 8)
  const run = (runs ?? await readRunCwds(state)).findLast(row => row.session === ticket && matchesRunLabel(label,row.label))
  if (run) evidence.push({source:'crew-run', cwd:run.cwd, time:run.time})
  const launch = await readLaunchRecord(state, ticket, sessionId)
  if (launch?.cwd) evidence.push({source:'crew-launch', cwd:launch.cwd, time:launch.at})
  if (!worktree) return {state:'unknown', path:null, source:null, reason:'ticket has no worktree', evidence}
  const judged = await Promise.all(evidence.map(async item => ({...item, ...(await classifyCwd(worktree, item.cwd))})))
  const outside = judged.find(item => item.state === 'outside')
  const inside = judged.find(item => item.state === 'inside')
  const chosen = outside ?? inside
  return {state:chosen ? chosen.state : 'unknown', path:chosen?.path ?? null, source:chosen?.source ?? null,
    ...(outside && inside ? {conflict:true} : {}), evidence:judged.map(({source, path, state}) => ({source, path, state}))}
}
