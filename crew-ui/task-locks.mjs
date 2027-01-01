// Task locks: one identity model for every lock Crew takes on a ticket, and a safe way to tell a live task from a dead one.
//
// Shared variants (reconciled, listed in crew_status, clearable with crew_clear_stale_task), all under <state>/operator-chat:
//   <ticket>.lock             kind "session"          a development Claude session
//   worktree-<ticket>.lock    kind "create_worktree"  bin/worktree running
//   relocate-<ticket>.lock    kind "relocate"         a session relocation
// Operator chat locks (chat-*.lock) and any other task-agnostic lock use the same acquisition rules but are never listed,
// reconciled or cleared here.
//
// The lock file keeps its legacy content, the holder pid as plain text, so a Crew that predates this module still reads it.
// The identity (token, real process start time and command, session id, agent, cwd, timestamps, acquiring server) lives in a
// sidecar <name>.lockmeta.json that is only trusted while its pid equals the lock's pid.
//
// A lock is classified from evidence only:
//   alive    the recorded process is running (same start time, and the session id is on its command line)
//   stale    proven dead: pid_not_found | pid_reused (a missing pid is sufficient proof)
//   unknown  no proven owner state: a legacy pid-only lock whose pid exists but has no independent identity, ps unavailable, a
//            command or session mismatch, a malformed or unsafe lock file. Blocks like alive, is reported as unknown, never released.
// Nothing here ever signals a process. A stale lock is released only by (a) the next acquisition, which does not wait for any
// acknowledgement, or (b) an explicit clear; both re-classify under a per-lock mutex and check the same pid and token first.
// Every detection and release leaves an audit line and a stale record that stays until it is acknowledged.
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, link, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { alive, area, readLaunchRecord, ticketPattern, uuidPattern, withMutex, writeJson } from './operator.mjs'
import { processIdentity } from './processes.mjs'
import { peekJson, takeJson } from './state-io.mjs'
import {fallback} from './log-once.mjs'

export const sharedKinds = ['session', 'create_worktree', 'relocate']
const shapes = [['session', /^(ETP-[0-9]+)$/], ['create_worktree', /^worktree-(ETP-[0-9]+)$/], ['relocate', /^relocate-(ETP-[0-9]+)$/]]
const startSkewMs = 5000          // ps start times have a one second resolution; the lock is written after the process starts

export function lockKind(name) {
  for (const [kind, pattern] of shapes) { const match = pattern.exec(name ?? ''); if (match) return {kind, ticket:match[1], shared:true} }
  return {kind:/^chat-/.test(name ?? '') ? 'operator_chat' : 'other', ticket:'', shared:false}
}
export const lockNames = ticket => [ticket, 'worktree-' + ticket, 'relocate-' + ticket]

const lockFile = (state, name) => join(area(state), name + '.lock')
const metaFile = (state, name) => join(area(state), name + '.lockmeta.json')
const staleFile = (state, name) => join(area(state), 'stale-tasks', name + '.json')
const auditFile = state => join(area(state), 'task-lock-audit.jsonl')
const mutexName = name => 'lock-' + name
const cut = (value, size) => typeof value === 'string' ? value.slice(0, size) : null
const parsePid = raw => { const match = /^\s*([0-9]{1,10})\s*$/.exec(raw ?? ''); const pid = match ? Number(match[1]) : 0; return Number.isSafeInteger(pid) && pid > 0 ? pid : 0 }

let ownerIdentity
/** The process that takes locks (server or MCP), so a later scan can show that the acquirer is gone. */
const owner = (identity = processIdentity) => identity === processIdentity
  ? (ownerIdentity ??= identity(process.pid).then(found => ({pid:process.pid, started:found?.started ?? null})))
  : identity(process.pid).then(found => ({pid:process.pid, started:found?.started ?? null}))

const fileIdOf = info => `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}`
const digest = command => typeof command === 'string' && command ? createHash('sha256').update(command).digest('hex') : null

/** Etendo's bin/crew can replace itself with the installed CLI in the same process. */
async function matchesEtendoExec(state, lock, command) {
  const {kind, ticket, pid, started, sessionId, cwd, commandHash} = lock
  if (kind !== 'session' || !uuidPattern.test(sessionId ?? '') || !isAbsolute(state) || basename(state) !== '.crew') return false
  const workspace = dirname(state)
  const worktree = join(workspace, 'worktrees', ticket)
  const label = 'claude-' + sessionId.slice(0, 8)
  const claude = `-- ${label} claude`
  const cli = join(state, 'toolchain', 'node_modules', '.bin', 'crew')
  const prefix = `node ${cli} run --state-root ${workspace} --cwd ${cwd} -- ${label} `
  if (!command.startsWith(prefix)) return false
  const installedArgs = command.slice(prefix.length)
  if (installedArgs.endsWith(` --session-id ${sessionId}`) && /\/(factory|local)-stage\.mjs --session-id /.test(installedArgs)) {
    const launcher = `bash ${join(workspace, 'bin', 'crew')} ${ticket} run -- ${label} ${installedArgs}`
    if (digest(launcher) !== commandHash && digest('/usr/bin/env ' + launcher) !== commandHash) return false
    const receipt = await readLaunchRecord(state, ticket, sessionId)
    return receipt?.adapter === 'etendo' && receipt.ticket === ticket && receipt.pid === pid &&
      receipt.started === started && receipt.sessionId === sessionId && receipt.label === label &&
      receipt.resume === false && uuidPattern.test(receipt.flowJobId ?? '') && receipt.cwd === cwd &&
      receipt.worktree === worktree && receipt.root === worktree &&
      (cwd === worktree || cwd.startsWith(worktree + '/'))
  }
  if (cwd !== worktree) return false
  const settings = join(worktree, '.claude', 'settings.local.json')
  const claudePrefix = prefix + `claude --settings ${settings} `
  if (!command.startsWith(claudePrefix)) return false

  // Preserve the entire Claude argument string, including whitespace in multiline prompts.
  const args = command.slice(claudePrefix.length)
  const resume = args.endsWith(` --resume ${sessionId}`)
  if (!args.startsWith('-p ') || (!resume && !args.endsWith(` --session-id ${sessionId}`))) return false
  const launcher = `bash ${join(workspace, 'bin', 'crew')} ${ticket} run ${claude} ${args}`
  if (digest(launcher) !== commandHash) return false

  const receipt = await readLaunchRecord(state, ticket, sessionId)
  return receipt?.adapter === 'etendo' && receipt.ticket === ticket && receipt.pid === pid &&
    receipt.started === started && receipt.sessionId === sessionId && receipt.label === label && receipt.resume === resume &&
    receipt.cwd === worktree && receipt.worktree === worktree && receipt.root === worktree
}

/** The lock file and the identity of that very file (device, inode, mtime, size), so a later removal can prove it is the same record. */
async function readLockFile(path) {
  const info = await lstat(path).catch(() => null)
  if (!info) return null
  if (!info.isFile() || info.nlink !== 1 || info.size > 64) return {raw:'', mtimeMs:info.mtimeMs, fileId:fileIdOf(info), unsafe:true}
  const raw = await readFile(path, 'utf8').catch(() => null)
  return raw === null ? null : {raw, mtimeMs:info.mtimeMs, fileId:fileIdOf(info)}
}

/** The launch record Crew wrote for this ticket and pid: trustworthy enrichment for a pid-only lock. */
async function launchRecordFor(state, ticket, pid) {
  const dir = join(area(state), 'launches')
  let best = null
  for (const file of await readdir(dir).catch(() => [])) {
    if (!file.startsWith(ticket + '-') || !file.endsWith('.json')) continue
    const record = await peekJson(join(dir, file))
    if (record?.ticket === ticket && record.pid === pid && uuidPattern.test(record.sessionId ?? '') && (!best || String(record.at) > String(best.at))) best = record
  }
  return best
}

/**
 * Classifies one lock from evidence. Returns null when there is no lock.
 * {name, kind, ticket, pid, state:'alive'|'stale'|'unknown', cause, evidence, legacy, token, sessionId, agent, model, cwd, lockedAt, started, command}
 */
export async function classifyLock(state, name, {isAlive = alive, identity = processIdentity, now = Date.now} = {}) {
  const found = await readLockFile(lockFile(state, name))
  if (!found) return null
  const {kind, ticket} = lockKind(name)
  const pid = parsePid(found.raw)
  const stored = await peekJson(metaFile(state, name))
  const meta =stored && pid && stored.pid === pid ? stored : null
  const record = !meta?.started && kind === 'session' && ticket && pid ? await launchRecordFor(state, ticket, pid) : null
  const recorded = meta?.started ? {started:meta.started, source:'lock'} : record?.started ? {started:record.started, source:'launch_record'} : null
  const view = {name, kind, ticket, fileId:found.fileId, pid:pid || null, token:meta?.token ?? null, legacy:!meta, lockedAt:new Date(found.mtimeMs).toISOString(),
    sessionId:meta?.sessionId ?? record?.sessionId ?? null, agent:meta?.agent ?? record?.agent ?? null, model:meta?.model ?? record?.model ?? null,
    cwd:meta?.cwd ?? record?.cwd ?? null, acquiredAt:meta?.acquiredAt ?? null, started:meta?.started ?? record?.started ?? null,
    commandHash:meta?.commandHash ?? null, enrichedFrom:record ? 'launch_record' : null}
  const verdict = (status, cause, evidence = {}) => ({...view, state:status, cause, evidence})
  // A malformed or unsafe file proves nothing about an owner: it is unknown however old it is, and only a person can decide.
  if (found.unsafe) return verdict('unknown', 'unsafe_lock', {note:'The lock is not a plain single-link file of the expected size.'})
  if (!pid) return verdict('unknown', 'invalid_lock', {note:'The lock file has no readable pid.'})
  const restarted = async () => {
    if (!meta?.owner?.pid) return null
    if (meta.owner.pid === process.pid) return false
    if (!isAlive(meta.owner.pid)) return true
    const live = await identity(meta.owner.pid)
    return Boolean(live && meta.owner.started && live.started !== meta.owner.started)
  }
  if (!isAlive(pid)) return verdict('stale', 'pid_not_found', {serverRestart:await restarted(), recorded})
  const live = await identity(pid)
  if (!live) {
    // The process vanished between the two probes, or ps itself failed: only the first is proof.
    return isAlive(pid) ? verdict('unknown', 'process_unreadable', {note:'The pid exists but its start time and command could not be read.'})
      : verdict('stale', 'pid_not_found', {serverRestart:await restarted(), recorded})
  }
  // Command lines are only compared, never reported: they can carry paths and arguments.
  const seen = {started:live.started}
  if (recorded) {
    if (recorded.started !== live.started) return verdict('stale', 'pid_reused', {recorded, live:seen, serverRestart:await restarted()})
    if (view.sessionId && !live.command.includes(view.sessionId)) return verdict('unknown', 'command_mismatch', {recorded, live:seen, commandVerified:false, note:'Same pid and start time, but the command line does not mention the recorded session.'})
    if (view.commandHash && view.commandHash !== digest(live.command)) {
      const verifiedExec = meta?.v === 1 && meta.kind === 'session' && meta.ticket === ticket &&
        await matchesEtendoExec(state, view, live.command)
      if (!verifiedExec) return verdict('unknown', 'command_mismatch', {recorded, live:seen, commandVerified:false, note:'Same pid and start time, but the command line differs from the recorded one.'})
    }
    return verdict('alive', 'running', {recorded, live:seen, commandVerified:Boolean(view.sessionId || view.commandHash)})
  }
  // No recorded start time (a legacy pid-only lock without a launch record): the lock file itself is the only clock.
  // The holder is written into the lock after it started, so a process that started well after the last write cannot be it.
  const startedAt = Date.parse(live.started)
  if (Number.isFinite(startedAt) && startedAt > found.mtimeMs + startSkewMs)
    return verdict('stale', 'pid_reused', {live:seen, lockWrittenAt:view.lockedAt, note:'The live process started after the lock was last written.'})
  // A bare pid that exists, with nothing recorded to compare it with, cannot be told from a reused one: unknown, and it blocks.
  return verdict('unknown', 'identity_unverified', {live:seen, note:'A legacy pid-only lock with no recorded start time or session: the process cannot be confirmed to be the holder.'})
}

async function writeMeta(state, name, meta) { await writeJson(metaFile(state, name), meta) }
/** For the lock's owner: a damaged sidecar is kept aside instead of going away with the lock. */
async function removeMeta(state, name) { await takeJson(metaFile(state, name)); await rm(metaFile(state, name), {force:true}) }

/** Atomically creates the lock with its content already written; false when it exists. Never follows a symlink. */
async function createExclusive(path, content) {
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temporary, content, {flag:'wx', mode:0o600})
  try { await link(temporary, path); return true } catch (error) { if (error.code === 'EEXIST') return false; throw error } finally { await rm(temporary, {force:true}) }
}

async function audit(state, entry) {
  await mkdir(area(state), {recursive:true, mode:0o700})
  await appendFile(auditFile(state), JSON.stringify({at:new Date().toISOString(), ...entry}) + '\n', {mode:0o600})
}

const detail = info => ({name:info.name, kind:info.kind, ticket:info.ticket, pid:info.pid, token:info.token, cause:info.cause, evidence:info.evidence,
  sessionId:info.sessionId, agent:info.agent, cwd:info.cwd, lockedAt:info.lockedAt, started:info.started})

/** Keeps the evidence of a proven stale lock until somebody acknowledges it. Idempotent for the same lock. Caller holds the mutex. */
async function recordStale(state, info, by) {
  if (!info.ticket) return null
  const existing = await takeJson(staleFile(state, info.name))
  if (existing?.status === 'stale' && existing.pid === info.pid && existing.token === info.token) return existing
  const record = {...detail(info), status:'stale', detectedAt:new Date().toISOString(), detectedBy:by}
  await writeJson(staleFile(state, info.name), record)
  await audit(state, {action:'detected', by, ...detail(info)})
  return record
}

async function acknowledge(state, info, resolution, by) {
  if (!info.ticket) return
  const existing = await takeJson(staleFile(state, info.name))
  const base = existing?.status === 'stale' && existing.pid === info.pid && existing.token === info.token ? existing : {...detail(info), status:'stale', detectedAt:new Date().toISOString(), detectedBy:by}
  await writeJson(staleFile(state, info.name), {...base, status:resolution, acknowledgedAt:new Date().toISOString(), acknowledgedBy:by})
  await audit(state, {action:resolution, by, ...detail(info)})
}

/** Removes a proven stale lock if, under the lock's mutex, it is still the very lock that was classified. Returns true when removed, 'gone' when somebody else already removed it, false when it changed. */
async function removeStale(state, seen, resolution, by, deps) {
  return withMutex(state, mutexName(seen.name), async () => {
    const again = await classifyLock(state, seen.name, deps)
    if (!again) return 'gone'
    if (again.state !== 'stale' || again.pid !== seen.pid || again.token !== seen.token || again.fileId !== seen.fileId) return false
    // A legacy writer does not take our mutex, so the file is moved aside atomically and checked once more: if it is not the
    // very record that was proven stale (same inode, mtime, size and pid), it is put back and nothing is removed.
    const path = lockFile(state, seen.name), aside = `${path}.${randomUUID().slice(0, 8)}.removing`
    try { await rename(path, aside) } catch (error) { if (error.code === 'ENOENT') return 'gone'; throw error }
    const moved = await readLockFile(aside)
    if (!moved || moved.fileId !== seen.fileId || parsePid(moved.raw) !== seen.pid) {
      try { await link(aside, path) } catch { /* a newer lock already exists: it stays */ }
      await rm(aside, {force:true})
      return false
    }
    await acknowledge(state, again, resolution, by)
    await rm(aside, {force:true}); await removeMeta(state, seen.name)
    return true
  })
}

/**
 * One running task per name. Returns a handle, or null while a live (or unprovable) holder has the lock.
 * `meta` is the identity of the task being started: {sessionId, agent, model, cwd}. A proven stale holder never blocks:
 * it is released (with an audit line and an acknowledged stale record) and the lock is taken. Safe under concurrent callers.
 */
export async function acquireLock(state, ticket, pid = process.pid, name = ticket, meta = {}, deps = {}) {
  const path = lockFile(state, name)
  await mkdir(dirname(path), {recursive:true, mode:0o700})
  const token = randomUUID()
  const {kind, ticket:forTicket} = lockKind(name)
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await createExclusive(path, String(pid))) {
      const now = new Date().toISOString()
      const held = await (deps.identity ?? processIdentity)(pid)
      try {
        await takeJson(metaFile(state, name)) // a damaged sidecar left by an earlier holder is kept, not written over
        await writeMeta(state, name, {v:1, token, kind, ticket:forTicket, pid, started:held?.started ?? null, commandHash:digest(held?.command),
          sessionId:meta.sessionId ?? null, agent:meta.agent ?? null, model:meta.model ?? null, cwd:meta.cwd ?? null,
          owner:await owner(deps.identity), acquiredAt:now, updatedAt:now})
      } catch (error) { await rm(path, {force:true}); throw error }
      return handle(state, name, pid, token, deps)
    }
    const seen = await classifyLock(state, name, deps)
    if (!seen) continue
    if (seen.state !== 'stale') return null
    await removeStale(state, seen, 'reclaimed', 'acquire', deps)
  }
  return null
}

function handle(state, name, first, token, deps) {
  let current = first
  const path = lockFile(state, name)
  const mine = async () => {
    const found = await readLockFile(path)
    if (!found || parsePid(found.raw) !== current) return false
    const stored = await peekJson(metaFile(state, name))
    return !stored || stored.token === token
  }
  return {
    path, token, name,
    /** The holder became `next` (the spawned child). Refused (false) when this lock was already released or taken over. */
    async set(next) {
      const held = await (deps.identity ?? processIdentity)(next)
      return withMutex(state, mutexName(name), async () => {
        if (!(await mine())) return false
        const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
        await writeFile(temporary, String(next), {mode:0o600})
        await rename(temporary, path)
        const stored = await takeJson(metaFile(state, name))
        await writeMeta(state, name, {...stored, v:1, token, pid:next, started:held?.started ?? null, commandHash:digest(held?.command), updatedAt:new Date().toISOString()})
        current = next
        return true
      })
    },
    /** Removes the lock only while it is still this holder's. A lock cleared or taken over meanwhile is left alone. */
    async release() {
      const drop = async sidecar => { if (await mine()) { await rm(path, {force:true}); await sidecar() } }
      // Without the mutex nothing is moved aside: only a readable sidecar goes with the lock.
      const readable = async () => { if (await peekJson(metaFile(state, name))) await rm(metaFile(state, name), {force:true}) }
      try { await withMutex(state, mutexName(name), () => drop(() => removeMeta(state, name))) } catch { await drop(readable).catch(fallback('task lock release')) }
    },
  }
}

const usable = info => info.state !== 'stale'

/** The pid of the task holding `name`, or null. An unprovable holder counts as running: it is never assumed dead. */
export async function runningTask(state, name, deps) {
  const info = await classifyLock(state, name, deps)
  return info && usable(info) ? info.pid : null
}

const publicView = (info, record) => ({name:info.name, kind:info.kind, ticket:info.ticket, state:info.state, cause:info.cause, pid:info.pid, sessionId:info.sessionId, agent:info.agent, model:info.model,
  cwd:info.cwd, lockedAt:info.lockedAt, started:info.started, legacy:info.legacy, evidence:info.evidence,
  ...(info.enrichedFrom ? {enrichedFrom:info.enrichedFrom} : {}), ...(record ? {detectedAt:record.detectedAt, detectedBy:record.detectedBy} : {})})

/** Read only: every shared lock (of one ticket, or all), classified now. */
export async function taskLocks(state, {ticket, deps} = {}) {
  const names = ticket ? lockNames(ticket) : (await readdir(area(state)).catch(() => [])).filter(file => file.endsWith('.lock')).map(file => file.slice(0, -5)).filter(name => lockKind(name).shared)
  const result = []
  for (const name of names) {
    const info = await classifyLock(state, name, deps)
    if (!info) continue
    result.push(publicView(info, info.state === 'stale' ? await peekJson(staleFile(state, name)) : null))
  }
  return result
}

/** Read only: stale records that nobody acknowledged yet. */
export async function staleRecords(state) {
  const dir = join(area(state), 'stale-tasks')
  const records = []
  for (const file of await readdir(dir).catch(() => [])) {
    if (!file.endsWith('.json')) continue
    const record = await peekJson(join(dir, file))
    if (record?.status === 'stale') records.push(record)
  }
  return records
}

/**
 * Startup scan of the shared locks. Proven stale ones get an audit line and a stale record that stays until acknowledged; the lock
 * file is left in place (a new launch still reclaims it). Alive and unknown ones are not touched in any way.
 */
export async function reconcileLocks(state, deps) {
  const summary = {checked:0, alive:[], stale:[], unknown:[]}
  for (const name of (await readdir(area(state)).catch(() => [])).filter(file => file.endsWith('.lock')).map(file => file.slice(0, -5)).filter(name => lockKind(name).shared)) {
    const seen = await classifyLock(state, name, deps)
    if (!seen) continue
    summary.checked++
    if (seen.state !== 'stale') { summary[seen.state].push(name); continue }
    await withMutex(state, mutexName(name), async () => {
      const again = await classifyLock(state, name, deps)
      if (again?.state === 'stale') await recordStale(state, again, 'startup')
    })
    summary.stale.push(name)
  }
  return summary
}

/**
 * Explicit release of the proven stale locks of one ticket. dry_run changes and records nothing. Alive and unknown locks are denied
 * with the reason; no process is ever signalled.
 */
export async function clearStaleTask(state, {ticket, dryRun = false, by = 'operator', deps} = {}) {
  if (!ticketPattern.test(ticket ?? '')) throw Object.assign(Error('An explicit ticket (ETP-n) is required'), {code:'invalid_ticket', status:400})
  const results = []
  for (const name of lockNames(ticket)) {
    const seen = await classifyLock(state, name, deps)
    if (!seen) continue
    const base = {name, kind:seen.kind, pid:seen.pid, sessionId:seen.sessionId, state:seen.state, cause:seen.cause}
    if (seen.state !== 'stale') { results.push({...base, action:'denied', reason:seen.state === 'alive' ? 'The task is still running; it is never released while alive.' : 'Liveness cannot be proven (' + seen.cause + '); it is never released while unknown.'}); continue }
    if (dryRun) { results.push({...base, action:'would_release', evidence:seen.evidence}); continue }
    const done = await removeStale(state, seen, 'released', by, deps)
    if (done === 'gone') continue   // released by a concurrent clear or launch: nothing left to report for it
    results.push(done ? {...base, action:'released', evidence:seen.evidence} : {...base, action:'changed', reason:'The lock changed while it was being released; nothing was removed. Check crew_status.'})
  }
  const count = action => results.filter(item => item.action === action).length
  const status = !results.length ? 'no_lock' : count('denied') || count('changed') ? (count('released') || count('would_release') ? 'partial' : 'denied')
    : dryRun ? 'would_release' : 'released'
  return {ticket, dry_run:dryRun, status, locks:results}
}
