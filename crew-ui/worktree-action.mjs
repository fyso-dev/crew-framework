// Explicit "create the ticket worktree" action. It only ever runs the workspace's own bin/worktree with a fixed argument
// vector (the validated ticket, optionally --light and --dry-run): no caller-supplied path, option or command reaches it.
// Existing worktrees are kept (idempotent), concurrent calls cannot start two creations, and a creation that was cut off
// is reported with where it stopped instead of being deleted or retried over it.
import { spawn } from 'node:child_process'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'

import { withoutIssueToken } from './issue-origin.mjs'
import { acquireLock, area, harnessEnv, ticketPattern, writeJson } from './operator.mjs'
import { launchTarget, within } from './placement.mjs'
import { bounded } from './redact.mjs'
import { ensureTicketSettings } from './ticket-settings.mjs'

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

/**
 * Creates (or confirms) the worktree of an explicit ticket.
 * status: exists | created | dry_run | in_progress | incomplete | failed. An error is thrown only for invalid requests.
 */
export async function createTicketWorktree({workspace, state, ticket, light = false, dryRun = false, env = process.env,
  timeoutMs = worktreeTimeoutMs}) {
  if (!ticketPattern.test(ticket ?? '')) throw fail('An explicit ticket (ETP-n) is required', 'invalid_ticket', 400)
  const ready = await launchTarget(workspace, ticket).catch(error => ({error}))
  if (!ready.error) return {ticket, status:'exists', created:false, worktree:ready.worktree, cwd:ready.cwd, note:'The worktree already exists and was kept unchanged.'}
  const {root, path} = await script(workspace)
  const childEnv = await withoutIssueToken(state, harnessEnv(env))
  const args = light === true ? [ticket, '--light'] : [ticket]
  const target = join(root, 'worktrees', ticket)
  const present = await lstat(target).catch(() => null)
  const journal = await readWorktreeJournal(state, ticket)
  if (present) {
    // Something is at the destination but it is not a usable worktree: a creation in flight or one that was cut off.
    // bin/worktree refuses to touch an existing destination and so does this action: nothing is deleted or overwritten.
    const lock = await acquireLock(state, ticket, process.pid, 'worktree-' + ticket)
    if (!lock) return {ticket, status:'in_progress', created:false, path:target, note:'A worktree creation for this ticket is still running; check again shortly.'}
    await lock.release()
    return {ticket, status:'incomplete', created:false, path:target, reason:ready.error.message, lastAttempt:journal ?? undefined,
      note:`${target} exists but is not a usable worktree. Nothing was changed. Inspect it, then remove it yourself or finish it with bin/worktree ${ticket} --align-modules.`}
  }
  if (!['no_worktree'].includes(ready.error.code)) throw ready.error
  if (dryRun) {
    const output = await execute(path, [...args, '--dry-run'], {cwd:root, env:childEnv, timeoutMs:120000})
    return {ticket, status:'dry_run', created:false, exitCode:output.code, output:output.text, note:'Preview only: nothing was created.'}
  }
  const lock = await acquireLock(state, ticket, process.pid, 'worktree-' + ticket, {cwd:root})
  if (!lock) return {ticket, status:'in_progress', created:false, path:target, note:'A worktree creation for this ticket is already running.'}
  const started = Date.now()
  try {
    await mkdir(area(state), {recursive:true, mode:0o700})
    await writeJson(journalPath(state, ticket), {ticket, status:'running', startedAt:new Date(started).toISOString(), by:process.pid})
    const output = await execute(path, args, {cwd:root, env:childEnv, timeoutMs, onSpawn:pid => lock.set(pid).catch(() => {})})
    const done = {ticket, startedAt:new Date(started).toISOString(), durationMs:Date.now() - started, exitCode:output.code, output:output.text}
    if (output.code !== 0) {
      await writeJson(journalPath(state, ticket), {...done, status:'failed'})
      // A script from before --light refuses the option while reading its arguments, before it creates anything.
      const unsupported = light === true && /unknown (option|argument)\b.*--light/.test(output.text) && !await lstat(target).catch(() => null)
      const note = unsupported
        ? 'This bin/worktree does not support --light, so nothing was created. Update it, or remove "worktree": "light" from .crew/factory.json.'
        : output.timedOut ? 'bin/worktree timed out. Any partial worktree was left in place.' : 'bin/worktree failed. Any partial worktree was left in place.'
      return {...done, status:'failed', created:false, path:target, note}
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
  } finally { await lock.release() }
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
