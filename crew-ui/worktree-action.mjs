// Explicit "create the ticket worktree" action. It only ever runs the workspace's own bin/worktree with a fixed argument
// vector (the validated ticket, optionally --dry-run): no caller-supplied path, option or command reaches it. A ticket
// started on a repository also names it in CREW_REPOSITORY, one of the keys Crew accepts.
// Existing worktrees are kept (idempotent), concurrent calls cannot start two creations, and a creation that was cut off
// is reported with where it stopped instead of being deleted or retried over it.
import { spawn } from 'node:child_process'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'

import { withoutIssueToken } from './issue-origin.mjs'
import { acquireLock, area, harnessEnv, ticketPattern, writeJson } from './operator.mjs'
import { classifyLock } from './task-locks.mjs'
import { launchTarget, within } from './placement.mjs'
import { bounded } from './redact.mjs'
import { ensureTicketSettings } from './ticket-settings.mjs'
import {fallback} from './log-once.mjs'

const journalPath = (state, ticket) => join(area(state), `worktree-${ticket}.json`)
const fail = (message, code, status = 409) => Object.assign(Error(message), {code, status})
export const worktreeTimeoutMs = 20 * 60 * 1000

async function script(workspace) {
  const root = await realpath(workspace)
  const path = join(root, 'bin', 'worktree')
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile() || info.isSymbolicLink() || !(info.mode & constants.S_IXUSR)) throw fail('This project has no executable bin/worktree', 'no_worktree_command', 404)
  if (!within(root, await realpath(path))) throw fail('bin/worktree resolves outside the workspace', 'unsafe_command', 403)
  return {root, path}
}

/** Refuses a project that cannot create worktrees, without creating anything. */
export async function requireWorktreeCommand(workspace) { await script(workspace) }

export async function readWorktreeJournal(state, ticket) {
  try { return JSON.parse(await readFile(journalPath(state, ticket), 'utf8')) } catch { return null }
}

// No end was recorded for the last creation here: it is still going or was cut short. A bin/worktree that completes the
// folder outside Crew records it by changing this status.
const unfinished = journal => journal?.status === 'running'

/** The root is a checkout before bin/worktree is done: is a creation holding its lock, or left open in the journal? */
export async function creationOpen(state, ticket) {
  const holder = await classifyLock(state, 'worktree-' + ticket)
  return Boolean(holder && holder.state !== 'stale') || unfinished(await readWorktreeJournal(state, ticket))
}

/**
 * Creates (or confirms) the worktree of an explicit ticket.
 * status: exists | created | dry_run | in_progress | incomplete | failed. An error is thrown only for invalid requests.
 */
export async function createTicketWorktree({workspace, state, ticket, repository, dryRun = false, env = process.env,
  timeoutMs = worktreeTimeoutMs, lockDeps}) {
  if (!ticketPattern.test(ticket ?? '')) throw fail('An explicit ticket (ETP-n) is required', 'invalid_ticket', 400)
  const ready = await launchTarget(workspace, ticket).catch(error => ({error}))
  const exists = ready.error ? null
    : {ticket, status:'exists', created:false, worktree:ready.worktree, cwd:ready.cwd, note:'The worktree already exists and was kept unchanged.'}
  // A folder is ready only without an open creation. That is read after the folder: a creation takes its lock and writes
  // the journal before it makes it.
  if (exists && !await creationOpen(state, ticket)) return exists
  const {root, path} = await script(workspace)
  // Set even without a repository: a value Crew inherited must not reach the script.
  const childEnv = await withoutIssueToken(state, harnessEnv(env, {CREW_REPOSITORY:repository}))
  const target = join(root, 'worktrees', ticket)
  if (exists || await lstat(target).catch(() => null)) {
    // Something is at the destination that cannot be used as it is: a creation in flight or one that was cut off.
    // bin/worktree refuses to touch an existing destination and so does this action: nothing is deleted or overwritten.
    const lock = await acquireLock(state, ticket, process.pid, 'worktree-' + ticket)
    if (!lock) return {ticket, status:'in_progress', created:false, path:target, note:'A worktree creation for this ticket is still running; check again shortly.'}
    // Read under the lock: the creation may have ended since the first look.
    const journal = await readWorktreeJournal(state, ticket)
    await lock.release()
    if (exists && !unfinished(journal)) return exists
    // A project script need not write the journal, so the way out of an open creation is part of the answer.
    const close = unfinished(journal) ? ` Once the folder is complete, set "status" to "created" in ${journalPath(state, ticket)}.` : ''
    return {ticket, status:'incomplete', created:false, path:target, reason:ready.error?.message, lastAttempt:journal ?? undefined,
      note:`${target} ${exists ? 'was left by a creation that did not finish' : 'exists but is not a usable worktree'}. Nothing was changed and it may hold work in use. Inspect it and finish it with the project's own script.${close}`}
  }
  if (!['no_worktree'].includes(ready.error.code)) throw ready.error
  if (dryRun) {
    const output = await execute(path, [ticket, '--dry-run'], {cwd:root, env:childEnv, timeoutMs:120000})
    return {ticket, status:'dry_run', created:false, exitCode:output.code, output:output.text, note:'Preview only: nothing was created.'}
  }
  const lock = await acquireLock(state, ticket, process.pid, 'worktree-' + ticket, {cwd:root}, lockDeps)
  if (!lock) return {ticket, status:'in_progress', created:false, path:target, note:'A worktree creation for this ticket is already running.'}
  const started = Date.now()
  // The lock takes the script's pid while the script runs, and is released only after that write ended. One still under way
  // would recreate the lock's folders after this function returned.
  let registering
  try {
    await mkdir(area(state), {recursive:true, mode:0o700})
    await writeJson(journalPath(state, ticket), {ticket, status:'running', startedAt:new Date(started).toISOString(), by:process.pid})
    const output = await execute(path, [ticket], {cwd:root, env:childEnv, timeoutMs, onSpawn:pid => { registering = lock.set(pid).catch(fallback('worktree lock update')) }})
    const done = {ticket, startedAt:new Date(started).toISOString(), durationMs:Date.now() - started, exitCode:output.code, output:output.text}
    if (output.code !== 0) {
      await writeJson(journalPath(state, ticket), {...done, status:'failed'})
      return {...done, status:'failed', created:false, path:target, note:output.timedOut ? 'bin/worktree timed out. Any partial worktree was left in place.' : 'bin/worktree failed. Any partial worktree was left in place.'}
    }
    // The creation only counts once the resulting directory passes the same validation a launch uses.
    const verified = await launchTarget(workspace, ticket).catch(error => ({error}))
    if (verified.error) {
      await writeJson(journalPath(state, ticket), {...done, status:'failed', verification:verified.error.message})
      return {...done, status:'failed', created:false, path:target, verification:verified.error.message, note:'bin/worktree finished but the result is not a usable worktree.'}
    }
    // Permissions for every role are written here by this framework, so a toolchain older than this feature still gets them.
    const settings = await ensureTicketSettings(verified.worktree).then(
      ({file, changed, repos, skipped}) => ({file, changed, repos, skipped}), error => ({error:error.message}))
    await writeJson(journalPath(state, ticket), {...done, status:'created', worktree:verified.worktree, cwd:verified.cwd, settings})
    return {...done, status:'created', created:true, worktree:verified.worktree, cwd:verified.cwd, settings}
  } finally {
    await registering
    await lock.release()
  }
}

function execute(program, args, {cwd, env, timeoutMs, onSpawn}) {
  return new Promise(resolveRun => {
    // Own process group (detached): a Crew restart does not abort a creation half way, and a timeout stops the whole group.
    const child = spawn(program, args, {cwd, env, stdio:['ignore', 'pipe', 'pipe'], detached:true})
    onSpawn?.(child.pid)
    let text = '', timedOut = false
    const add = chunk => { text = (text + chunk).slice(-16000) }
    child.stdout.on('data', add); child.stderr.on('data', add)
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGTERM') } catch { /* already gone */ } }, timeoutMs)
    child.on('error', error => { clearTimeout(timer); resolveRun({code:127, text:bounded(String(error.message), 1000), timedOut}) })
    child.on('close', code => { clearTimeout(timer); resolveRun({code:code ?? 1, text:bounded(text, 8000), timedOut}) })
  })
}
