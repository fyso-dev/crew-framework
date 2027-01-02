// Durable scheduled tasks. See docs/scheduled-tasks.md for the public contract.
//
// <state>/scheduler/pending/<id>.json               waiting for its time (or for a busy target)
// <state>/scheduler/claimed/<id>.<pid>.<start>.json being dispatched by exactly that process
// <state>/scheduler/done/<id>.json                  final outcome
// <state>/scheduler/cancelled-series/<id>.json     cancellation while a recurring occurrence is claimed
// <state>/scheduler/callers/<pid>.json              running operator turns, to verify "the current conversation"
//
// A job moves only by atomic rename, so any number of servers can share one project without dispatching it twice.
// Delivery is at most once: a claimer that died after starting a dispatch leaves "unknown", which is never retried.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, realpath, rename, rm, rmdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { setTimeout as delay } from 'node:timers/promises'

import { assertStandalone, continuationKinds, continuations, guardsSession, policyFor, validCiResume, validHumanResume, validRoundResume, verifyReservedJob, withTaskClaim } from './flow-policy.mjs'
import { daguUnavailable } from './dagu.mjs'
import { efforts } from './model-routing.mjs'
import { launchProjectSession, reservedAdapters } from './launch.mjs'
import {
  callerDirectory, chatSessions, developmentRoles, identityPattern, maxText, modelPattern, runOperatorChat, uuidPattern, workspaceId, writeJson,
} from './operator.mjs'
import { advanceCiWaits, advanceFlows, verifyFlowJob } from './flows.mjs'
import { processIdentity, processSnapshot } from './processes.mjs'
import { claimOwnerMayBeAlive, missingStartHash, ownerPattern, pidMayBeAlive, removeOwner, startHash } from './owner-lock.mjs'
import { logError } from './flow-errors.mjs'
import { readWorkflow } from './task-status.mjs'
import { applyRetention } from './retention.mjs'
import { normalizeRecurrence, occurrenceId, occurrenceTime, recurrenceWindow } from './schedule-recurrence.mjs'
import { peekJson, readJson, takeJson } from './state-io.mjs'

export const maxPendingJobs = 50
const busyLimitMs = 24 * 3600000
const retryStepMs = 30000, retryMaxMs = 5 * 60000
const retryable = ['busy', 'unavailable']
const jobFile = /^([0-9a-f-]{36})\.json$/
const claimFile = /^([0-9a-f-]{36})\.([0-9]+)\.([0-9a-f]{8})\.json$/

const directory = (state, name) => join(state, 'scheduler', name)
const pendingPath = (state, id) => join(directory(state, 'pending'), id + '.json')
const donePath = (state, id) => join(directory(state, 'done'), id + '.json')
const cancellationPath = (state, id) => join(directory(state, 'cancelled-series'), id + '.json')
const cancelled = (state, id) => stat(cancellationPath(state, id)).then(() => true).catch(error => { if (error.code === 'ENOENT') return false; throw error })
const names = path => readdir(path).catch(error => { if (error.code === 'ENOENT') return []; throw error })
let schedulerStart

// Publish a fully formed, nonempty lock directory atomically. Only the
// uniquely named owner entry is removed on release or proven owner death.
// If a newer holder replaced the now-empty directory, its entry differs.
async function withQueueLock(state, operation) {
  const area = directory(state, 'admission')
  const lock = join(area, 'held')
  const started = await (schedulerStart ??= processIdentity(process.pid))
  if (!started) schedulerStart = undefined
  const hash = startHash(started?.started)
  const owner = `${process.pid}.${hash}.${randomUUID()}`
  const prepared = join(area, owner)
  await mkdir(prepared, {recursive:true, mode:0o700})
  let held = false
  try {
    await mkdir(join(prepared, owner), {mode:0o700})
    for (;;) {
      try {
        await rename(prepared, lock)
        held = true
        break
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error
      }
      const [entry] = await names(lock)
      const match = ownerPattern.exec(entry ?? '')
      if (match) {
        const pid = Number(match[1])
        const live = pid === process.pid ? match[2] === hash || hash === missingStartHash || match[2] === missingStartHash :
          pidMayBeAlive(pid) && await claimOwnerMayBeAlive(pid, match[2], processIdentity)
        if (!live) await removeOwner(join(lock, entry))
      }
      await delay(10)
    }
    for (const entry of await names(area)) {
      const match = ownerPattern.exec(entry)
      if (match && !pidMayBeAlive(Number(match[1]))) await rm(join(area,entry), {recursive:true, force:true})
    }
    return await operation()
  } finally {
    if (held) await removeOwner(join(lock, owner))
    else await rm(prepared, {recursive:true, force:true})
  }
}

async function assertQueueSpace(state) {
  // Pending-to-claimed moves can occur during this ordered scan, so count a
  // job ID once. Requeues and recovery claims use the admission lock.
  const pending = (await names(directory(state,'pending'))).filter(name => name.endsWith('.json'))
    .map(name => jobFile.exec(name)?.[1] ?? 'pending/' + name)
  const claimed = (await names(directory(state,'claimed'))).filter(name => name.endsWith('.json'))
    .map(name => claimFile.exec(name)?.[1] ?? 'claimed/' + name)
  if (new Set([...pending,...claimed]).size >= maxPendingJobs)
    throw Object.assign(Error(`Too many pending scheduled tasks (${maxPendingJobs}); cancel one first`), {code:'queue-full'})
}

// --- Creating, listing and cancelling ---------------------------------------------------------------------------

/** Epoch milliseconds of an ISO 8601 timestamp that names its timezone ("Z" or ±hh:mm) and lies in the future. */
export function parseDueTime(text, now = Date.now()) {
  const match = typeof text === 'string' && /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,9})?)?(?:Z|[+-](\d\d):(\d\d))$/.exec(text)
  const [year, month, day, hours, minutes, seconds = 0, offsetHours = 0, offsetMinutes = 0] = match ? match.slice(1).map(part => part === undefined ? undefined : Number(part)) : []
  const date = match && new Date(Date.UTC(year, month - 1, day))
  if (!match || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hours > 23 || minutes > 59 || seconds > 59 || offsetHours > 14 || offsetMinutes > 59) {
    throw Error('Expected an ISO 8601 time with an explicit timezone, for example 2030-01-02T10:00:00-03:00')
  }
  const due = Date.parse(text)
  if (due <= now) throw Error('The scheduled time must be in the future')
  return due
}

const checkPrompt = prompt => {
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > maxText) throw Error(`A prompt of 1 to ${maxText} bytes is required`)
  return prompt
}

async function create(state, {at, prompt, target, origin, beforeQueue, reserveCompletion, recurrence, onlyIfBoardChanged, ciResume, humanResume, roundResume, now = Date.now()}) {
  const enqueue = () => publishJob(state,{at,prompt,target,origin,beforeQueue,reserveCompletion,recurrence,onlyIfBoardChanged,ciResume,humanResume,roundResume,now})
  if (beforeQueue || reserveCompletion || target.kind === 'claude-operator' || !await guardsSession(state,target.session,await policyFor(state)))
    return enqueue()
  return withTaskClaim(state,target.session,async () => {
    await assertStandalone(state,target.session,target.agent)
    return enqueue()
  })
}

async function publishJob(state, {at, prompt, target, origin, beforeQueue, reserveCompletion, recurrence, onlyIfBoardChanged, ciResume, humanResume, roundResume, now}) {
  const dueMs = parseDueTime(at, now)
  checkPrompt(prompt)
  if (onlyIfBoardChanged !== undefined && typeof onlyIfBoardChanged !== 'boolean') throw Error('onlyIfBoardChanged must be a boolean')
  if ((recurrence !== undefined || onlyIfBoardChanged) && (beforeQueue || reserveCompletion))
    throw Error('Reserved flow jobs cannot recur or use a board-change condition')
  if (recurrence !== undefined) recurrence = normalizeRecurrence(at, recurrence)
  return withQueueLock(state, async () => {
    await assertQueueSpace(state)
    const job = {v:1, id:randomUUID(), createdAt:new Date(now).toISOString(), at, dueMs, prompt, target, ...(origin ? {origin} : {}), ...(recurrence ? {recurrence} : {}),
      ...(onlyIfBoardChanged ? {onlyIfBoardChanged:true} : {}), attempts:0}
    if (beforeQueue) {
      job.flow = true
      // Only a reserved continuation, after CI, an answer or a returned review, reuses a provider identity.
      job.nativeId = (ciResume ?? humanResume ?? roundResume)?.sessionId ?? randomUUID()
      if (ciResume) job.ciResume = ciResume
      if (humanResume) job.humanResume = humanResume
      if (roundResume) job.roundResume = roundResume
      await beforeQueue(job.id, job.nativeId)
    }
    if (reserveCompletion) {
      // A prepared job is invisible to dispatch. Persist its ID in the completed
      // run before moving the only copy into pending. Recovery uses the same rename.
      job.completion = true
      await writeJson(preparedCompletion(state,job.id), job)
      await reserveCompletion(job.id)
      await movePreparedCompletion(state, job.id)
    } else await writeJson(pendingPath(state, job.id), job)
    return job
  })
}

const preparedCompletion = (state,id) => join(directory(state,'prepared'), id + '.json')

export async function publishCompletion(state, id) {
  if (!uuidPattern.test(id)) throw Error('Invalid completion job id')
  return withQueueLock(state, async () => {
    const prepared = await stat(preparedCompletion(state,id)).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!prepared) return
    await assertQueueSpace(state)
    await movePreparedCompletion(state,id)
  })
}

async function movePreparedCompletion(state,id) {
  await mkdir(directory(state, 'pending'), {recursive:true, mode:0o700})
  try { await rename(preparedCompletion(state,id), pendingPath(state,id)) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

/** Resumes the caller's own conversation. `caller` comes only from resolveCaller or the server's operator configuration. */
export async function scheduleCurrent({state, caller, at, prompt, now = Date.now()}) {
  if (!caller) {
    throw Error('crew_schedule_current resumes only a Claude conversation that Crew launched (project session, ticket or operator chat), and this caller ' +
      'could not be verified as one. Codex and other providers have no supported resume. Use crew_schedule_new to start a new conversation instead.')
  }
  if (caller.jobThread) {
    const {operatorJobSession} = await import('./operator-jobs.mjs')
    if (caller.kind !== 'claude-operator' || caller.ticket || !await operatorJobSession(state,dirname(state),caller.sessionId))
      throw Error('Unknown operator job session')
    // Re-resolve scope from project storage at dispatch. Never persist a live PID as an entitlement.
    caller = {kind:'claude-operator',sessionId:caller.sessionId,ticket:'',jobThread:true}
  }
  return create(state, {at, now, target:caller, origin:{session:caller.session ?? 'operator', ...(caller.agent ? {agent:caller.agent} : {})},
    prompt:prompt ?? `Scheduled resume (requested ${new Date(now).toISOString()}, for ${at}): continue the work of this conversation. ` +
      'Check the current state first, then take the next step that was pending; if nothing is pending, say so and stop.'})
}

/** Starts a new conversation with a configured role, through the project launcher. */
export async function scheduleNew({workspace, state, caller, at, agent, prompt, session, model, effort, adapter, origin, beforeQueue, reserveCompletion, recurrence, onlyIfBoardChanged, ciResume, humanResume, roundResume, now = Date.now()}) {
  if (!(await developmentRoles(workspace)).includes(agent)) throw Error('Expected a configured development role for the new conversation (.crew/agents)')
  const chosen = model ?? caller?.model
  if (typeof chosen !== 'string' || !modelPattern.test(chosen)) throw Error('A Claude model is required: opus, sonnet, haiku, fable or a claude-* id')
  if (effort !== undefined && !efforts.includes(effort)) throw Error('Invalid effort')
  const name = session ?? 'scheduled-' + randomUUID().slice(0, 8)
  if (typeof name !== 'string' || !identityPattern.test(name)) throw Error('Invalid session name')
  const owner = adapter ?? (caller?.session === name ? caller.adapter : undefined)
  if (ciResume !== undefined && (!validCiResume(ciResume) || typeof beforeQueue !== 'function' || reserveCompletion !== undefined ||
      recurrence !== undefined || onlyIfBoardChanged !== undefined || caller || origin?.session !== name || agent === 'supervisor'))
    throw Error('Only a reserved stage can resume after CI')
  if (humanResume !== undefined && (!validHumanResume(humanResume) || ciResume !== undefined || typeof beforeQueue !== 'function' ||
      reserveCompletion !== undefined || recurrence !== undefined || onlyIfBoardChanged !== undefined || caller ||
      origin?.session !== name || agent === 'supervisor'))
    throw Error('Only a reserved stage can resume after an answer')
  if (roundResume !== undefined && (!validRoundResume(roundResume) || ciResume !== undefined || humanResume !== undefined ||
      typeof beforeQueue !== 'function' || reserveCompletion !== undefined || recurrence !== undefined ||
      onlyIfBoardChanged !== undefined || caller || origin?.session !== name || agent === 'supervisor'))
    throw Error('Only a reserved review can resume after a return')
  const resume = ciResume ?? humanResume ?? roundResume
  const target = {kind:resume ? 'claude-session' : 'new-session', session:name, agent, model:chosen, ...(effort ? {effort} : {}),
    ...(owner ? {adapter:owner} : {}), ...(resume ? {sessionId:resume.sessionId} : {})}
  return create(state, {at, now, prompt, beforeQueue, reserveCompletion, recurrence, onlyIfBoardChanged, ciResume, humanResume, roundResume, target,
    origin:origin ?? (caller ? {session:caller.session ?? 'operator', ...(caller.agent ? {agent:caller.agent} : {})} : undefined)})
}

async function readJobs(state, includeDone) {
  const found = new Map()
  const folders = [['pending', 'pending'], ['claimed', 'dispatching']]
  if (includeDone) folders.push(['done', undefined])
  for (const [folder, status] of folders) {
    for (const name of await names(directory(state, folder))) {
      if (!name.endsWith('.json')) continue
      const job = await peekJson(join(directory(state, folder), name))
      if (!job?.id) continue
      const isCancelledSeries = status && job.recurrence && await cancelled(state, job.id)
      found.set(job.id, {...job, status:isCancelledSeries ? 'cancelled' : status ?? job.status})
    }
  }
  return [...found.values()].sort((a, b) => a.dueMs - b.dueMs || (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
}

export const listJobs = state => readJobs(state, true)

/** Read model for local UI consumers. Keep prompts, caller details and results private. */
export async function schedulePreview(state) {
  const preview = []
  for (const job of await readJobs(state, false)) {
    if (!uuidPattern.test(job.id) || !['pending', 'dispatching'].includes(job.status) || !Number.isFinite(job.dueMs)) continue
    const {session, agent, kind} = job.target ?? {}
    preview.push({id:job.id, dueAt:new Date(job.dueMs).toISOString(), status:job.status,
      kind:job.flow ? 'flow-stage' : job.completion ? 'flow-completion' : kind,
      ...(typeof session === 'string' && identityPattern.test(session) ? {session} : {}),
      ...(typeof agent === 'string' && identityPattern.test(agent) ? {agent} : {}),
      ...(job.recurrence ? {recurrence:{frequency:job.recurrence.frequency, until:job.recurrence.until}} : {}),
      ...(job.onlyIfBoardChanged ? {onlyIfBoardChanged:true} : {})})
  }
  return preview
}

// --- Claiming and dispatching -----------------------------------------------------------------------------------

export const claimPath = async (state, id, identity = processIdentity) =>
  join(directory(state, 'claimed'), `${id}.${process.pid}.${startHash((await identity(process.pid))?.started)}.json`)

/** Moves a file to a claim owned by this process. False when somebody else moved it first. */
async function claim(state, from, to) {
  await mkdir(directory(state, 'claimed'), {recursive:true, mode:0o700})
  try { await rename(from, to); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

async function finish(state, claimed, job, status, extra = {}) {
  const done = {...job, status, finishedAt:new Date().toISOString(), ...extra}
  await writeJson(donePath(state, job.id), done)
  await rm(claimed, {force:true})
  return done
}

async function requeue(state, claimed, job) {
  await writeJson(claimed, job)
  await mkdir(directory(state, 'pending'), {recursive:true, mode:0o700})
  await withQueueLock(state, () => rename(claimed, pendingPath(state, job.id)))
}

/** Gives a claim back, so that a later pass can try it again. */
const release = (state, claimed, id) => withQueueLock(state, () => rename(claimed, pendingPath(state, id)))

/** The job of a claim this process holds. A damaged one is kept under pending/: any <id>.* in claimed/ reads as a dispatch. */
const takeClaim = (state, claimed, id, onKept) => takeJson(claimed, {aside:pendingPath(state, id), onKept})

export async function cancelJob(state, id) {
  if (!uuidPattern.test(id ?? '')) throw Error('Expected a scheduled task id')
  const claimed = await claimPath(state, id, processIdentity)
  const takePending = async () => {
    if (!await claim(state, pendingPath(state, id), claimed)) return
    let kept
    const job = await takeClaim(state, claimed, id, path => { kept = basename(path) })
      .catch(async error => { await release(state, claimed, id); throw error })
    if (kept) throw Error(`Scheduled task ${id} was damaged and will not run; its file is kept as scheduler/pending/${kept}`)
    return finish(state, claimed, job, 'cancelled')
  }
  const pending = await takePending()
  if (pending) return pending
  // The series can be looking at the board, starting its current occurrence,
  // or returning to pending with its next date. Stop every later occurrence.
  const active = (await readJobs(state, false)).find(job => job.id === id && job.recurrence)
  if (!active) throw Error(`Scheduled task ${id} is not pending`)
  await writeJson(cancellationPath(state, id), {cancelledAt:new Date().toISOString()})
  return await takePending() ?? {...active, status:'cancelled'}
}

const due = (job, time) => Number.isFinite(job?.dueMs) && job.dueMs <= time && !(job.nextAttemptMs > time)

async function ready(state, job, time) {
  if (due(job, time)) return true
  if (!job?.recurrence) return false
  const {intervalMs, endMs} = recurrenceWindow(job)
  return time >= Math.min(job.dueMs + intervalMs, endMs) || cancelled(state, job.id)
}

const outcomeId = job => job.recurrence ? occurrenceId(job.id, job.dueMs) : job.id

async function continueSeries(state, claimed, job, outcome) {
  if (await cancelled(state, job.id)) return finish(state, claimed, job, 'cancelled')
  const {intervalMs, endMs, zone} = recurrenceWindow(job)
  const dueMs = job.dueMs + intervalMs
  if (dueMs >= endMs) return finish(state, claimed, job, 'completed')
  const {dispatchStartedAt, error, firstAttemptMs, nextAttemptMs, ...series} = job
  return requeue(state, claimed, {...series, dueMs, at:occurrenceTime(dueMs, zone), attempts:0,
    ...(outcome.boardRevision ? {boardRevision:outcome.boardRevision} : {})})
}

async function completeOccurrence(state, claimed, job, status, extra = {}) {
  if (!job.recurrence) return finish(state, claimed, job, status, extra)
  const id = outcomeId(job)
  const outcome = {...job, ...extra, id, seriesId:job.id, status, finishedAt:new Date().toISOString()}
  // Journal the result first. Recovery will advance the held series from
  // this receipt if the process dies before writing the next pending slot.
  await writeJson(donePath(state, id), outcome)
  return continueSeries(state, claimed, job, outcome)
}

async function recover(state, identity) {
  for (const name of await names(directory(state, 'claimed'))) {
    const match = claimFile.exec(name)
    if (!match) continue
    const [, id, pid, hash] = match
    if (await claimOwnerMayBeAlive(Number(pid), hash, identity)) continue
    const mine = await claimPath(state, id, identity)
    if (!await withQueueLock(state, () => claim(state, join(directory(state, 'claimed'), name), mine))) continue
    // A damaged receipt still means there was an outcome, so its job is never run again.
    let job, done, outcome, lostDone, lostOutcome
    try {
      job = await takeClaim(state, mine, id)
      if (!job) continue
      done = await takeJson(donePath(state, id), {onKept:() => { lostDone = true }})
      if (!done && !lostDone && job.recurrence)
        outcome = await takeJson(donePath(state, outcomeId(job)), {onKept:() => { lostOutcome = true }})
    } catch {
      // Unreadable, not damaged: give the claim its dead owner's name back and try again on a later pass.
      const original = join(directory(state, 'claimed'), name)
      await rename(mine, original)
      await peekJson(original)
      continue
    }
    if (done) await rm(mine, {force:true})
    else if (lostDone) await finish(state, mine, job, 'unknown', {error:'The outcome of this task was damaged; it is not retried'})
    else if (outcome) await continueSeries(state, mine, job, outcome)
    else if (lostOutcome)
      await completeOccurrence(state, mine, job, 'unknown', {error:'The outcome of this occurrence was damaged; it is not retried'})
    else if (job.dispatchStartedAt) {
      await completeOccurrence(state, mine, job, 'unknown', {error:'The scheduler stopped during dispatch; it may or may not have run and is not retried'})
    } else await requeue(state, mine, job)
  }
}

const checkBoard = async options => (await import('./board-operations.mjs')).boardScheduleGate(options)

async function dispatchOne(state, id, {dispatch, now, identity, workspace, boardGate, wake}) {
  const claimed = await claimPath(state, id, identity)
  if (!await claim(state, pendingPath(state, id), claimed)) return
  let job = await takeClaim(state, claimed, id).catch(() => release(state, claimed, id))
  if (!job) return
  const time = now()
  if (!await ready(state, job, time)) return requeue(state, claimed, job)
  if (job.recurrence) {
    if (await cancelled(state, id)) return finish(state, claimed, job, 'cancelled')
    const {intervalMs, endMs, zone} = recurrenceWindow(job)
    if (time >= endMs) return finish(state, claimed, job, 'completed')
    const slots = Math.floor((time - job.dueMs) / intervalMs)
    if (slots > 0) {
      const dueMs = job.dueMs + slots * intervalMs
      const {error, firstAttemptMs, nextAttemptMs, ...series} = job
      job = {...series, dueMs, at:occurrenceTime(dueMs, zone), attempts:0}
      await writeJson(claimed, job)
    }
  }
  const markStarted = async () => {
    job = {...job, dispatchStartedAt:new Date(now()).toISOString()}
    await writeJson(claimed, job)
  }
  // Flow verification can synchronize the remote board before the launcher
  // starts. Keep legacy one-shot and flow recovery semantics.
  if (!job.recurrence && !job.onlyIfBoardChanged) await markStarted()
  let boardCheck
  let result
  try {
    if (job.id !== id) throw Error('Scheduled job identity changed')
    if (job.flow || job.completion || continuationKinds(job).length) {
      await verifyReservedJob(state,job,{checkpoint:false})
      if (job.flow) await verifyFlowJob(state,job)
    } else if (job.target.kind === 'new-session' || job.target.kind === 'claude-session') {
      await assertStandalone(state,job.target.session,job.target.agent)
    }
    if (job.onlyIfBoardChanged) {
      const gate = await boardGate({workspace, state, seriesId:id, previousRevision:job.boardRevision})
      if (typeof gate?.changed !== 'boolean' || (gate.changed && (typeof gate.revision !== 'string' || !gate.revision)))
        throw Error('Board-change check returned an invalid result')
      if (!gate.changed || (gate.revision && gate.revision === job.boardRevision))
        return completeOccurrence(state, claimed, job, 'skipped')
      boardCheck = {boardCheckedRevision:gate.revision}
      if (Object.hasOwn(gate,'reviewAgent')) {
        if (gate.reviewAgent !== null && (typeof gate.reviewAgent !== 'string' || !identityPattern.test(gate.reviewAgent)))
          throw Error('Board-change check returned an invalid review role')
        boardCheck.boardCheckedReviewAgent = gate.reviewAgent
      }
    }
    if (job.recurrence) {
      if (await cancelled(state, id)) return finish(state, claimed, job, 'cancelled')
      if (now() >= recurrenceWindow(job).endMs) return finish(state, claimed, job, 'completed')
    }
    if (!job.dispatchStartedAt) await markStarted()
    const occurrence = job.recurrence ? {...job, id:outcomeId(job), seriesId:id} : job
    const request = boardCheck ? {...occurrence, ...boardCheck} : occurrence
    result = job.flow === true && wake ? await dispatch(request, wake) : await dispatch(request)
  } catch (error) {
    const message = String(error.message).slice(0, 600)
    if (!retryable.includes(error.code)) return completeOccurrence(state, claimed, job, 'failed', {
      error:message, ...(job.flow && error.code === 'dagu_conflict' ? {errorCode:error.code} : {}),
    })
    // Refused before anything started, so trying again cannot run it twice.
    const {dispatchStartedAt, ...waiting} = job
    if (job.flow && error.daguCheckpoint === true)
      return requeue(state,claimed,{...waiting,error:daguUnavailable,nextAttemptMs:time+5000})
    const attempts = job.attempts + 1, firstAttemptMs = job.firstAttemptMs ?? time
    if (time - firstAttemptMs >= busyLimitMs)
      return completeOccurrence(state, claimed, {...waiting, attempts}, 'expired', {error:message})
    return requeue(state, claimed, {...waiting, attempts, firstAttemptMs, error:message, nextAttemptMs:time + Math.min(retryStepMs * attempts, retryMaxMs)})
  }
  const outcome = await completeOccurrence(state, claimed, job, 'dispatched', {result, ...(boardCheck ? {boardRevision:boardCheck.boardCheckedRevision} : {})})
  if (job.flow === true) wake?.()
  return outcome
}

/** One pass: recover dead claims, then dispatch every due job this process manages to claim. */
export async function runDue({state, workspace = dirname(state), dispatch, now = Date.now, identity = processIdentity, flowIdentity, boardGate = checkBoard, ensureDagu, scanned, wake}) {
  const waits = advanceCiWaits(state,{now,ensureDagu}).catch(error => logError('unable to inspect CI waits',error))
  try { await runScheduledJobs({state,workspace,dispatch,now,identity,flowIdentity,boardGate,ensureDagu,scanned,wake}) }
  finally { await waits }
}

/** Recovers dead claims, advances flows and returns the ids of the due jobs. */
async function scanJobs({state, now, identity, flowIdentity, ensureDagu}) {
  await recover(state, identity)
  await advanceFlows(state,ensureDagu,{identity:flowIdentity}).catch(error => logError('unable to inspect flows',error))
  const ids = []
  for (const name of await names(directory(state, 'pending'))) {
    const match = jobFile.exec(name)
    if (!match) continue
    const path = join(directory(state, 'pending'), name)
    // A damaged job is claimed like a due one, so that only its claimer moves it aside.
    let damaged = false
    const job = await readJson(path).catch(error => {
      damaged = error.code === 'corrupt_state'
      return damaged ? null : peekJson(path)
    })
    if (damaged || await ready(state, job, now())) ids.push(match[1])
  }
  return ids
}

async function runScheduledJobs({state, workspace, dispatch, now, identity, flowIdentity, boardGate, ensureDagu, scanned, wake}) {
  let ids
  // `scanned` runs when the scan ends, also when it throws, and before any dispatch is awaited.
  try { ids = await scanJobs({state,now,identity,flowIdentity,ensureDagu}) }
  finally { scanned?.() }
  await Promise.all(ids.map(id => dispatchOne(state, id, {dispatch, now, identity, workspace, boardGate, wake})))
}

/** Sends a job to the same launch paths the page and the MCP use. `kinds` adds or replaces dispatch kinds. */
export function createDispatcher({workspace, state, env = process.env, etendo = false, operator = true, adapters, kinds = {}}) {
  const unavailable = message => Object.assign(Error(message), {code:'unavailable'})
  const launch = async (job, resume, onLocalClose) => {
    const {session, agent, model, effort, sessionId, adapter} = job.target
    const registry = await reservedAdapters({adapter,etendo,adapters,env})
    if (adapter && registry.resolve(session).id !== adapter) throw unavailable(`Launch adapter "${adapter}" is not loaded in this server`)
    const result = await launchProjectSession({adapters:registry, workspace, state, onLocalClose, flowJob:job, flow:job.flow === true || job.completion === true, project:workspaceId(await realpath(workspace)), session, prompt:job.prompt,
      agent, model, effort, sessionId:resume ? sessionId : undefined, newSessionId:job.flow && !resume ? job.nativeId : undefined, resume, env, chatIds:await chatSessions(state, workspace, session)})
    return {session, sessionId:result.sessionId, pid:result.pid}
  }
  const start = (job, wake) => launch(job, false, wake)
  const handlers = {
    'claude-session': job => launch(job, true),
    'new-session': start,
    'claude-operator': async job => {
      if (!operator) throw unavailable('This server does not run the operator chat')
      const {sessionId, ticket} = job.target
      if (job.target.jobThread === true) {
        const {operatorJobSession, submitJob} = await import('./operator-jobs.mjs')
        if (ticket || !uuidPattern.test(sessionId) || !await operatorJobSession(state,workspace,sessionId))
          throw Error('Unknown operator job session')
        const child = await submitJob({workspace,state,sessionId,text:job.prompt,etendo,env})
        return {sessionId,operatorJobId:child.id}
      }
      const turn = await runOperatorChat({workspace, state, ticket, text:job.prompt, sessionId, etendo, scheduled:true, env})
      return {sessionId:turn.sessionId, reply:turn.reply.slice(0, 2000)}
    },
    ...kinds,
  }
  return async (job, wake) => {
    const [continued] = continuationKinds(job)
    if (continued) {
      if (job.flow !== true || job.target?.kind !== 'claude-session')
        throw Error('Invalid reserved ' + continuations[continued].label + ' continuation')
      return launch(job, true)
    }
    const handler = Object.hasOwn(handlers, job.target?.kind) ? handlers[job.target.kind] : null
    if (!handler) throw unavailable(`This server cannot dispatch "${job.target?.kind}" tasks`)
    return handler === start && job.flow === true ? start(job, wake) : handler(job)
  }
}

const insightsWorker = new URL('./insights-worker.mjs', import.meta.url)

/** Refreshes the stored insights off the event loop. Aborting `signal` terminates the worker. */
export function refreshInWorker(state, {signal, home = homedir(), timeoutMs = 300_000, worker = insightsWorker} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve()
    const thread = new Worker(worker, {workerData:{crew:state, home}})
    let settled = false
    const settle = failed => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      thread.terminate().then(() => failed ? reject(Error('the report could not be computed')) : resolve(), reject)
    }
    const abort = () => settle(false)
    const timer = setTimeout(settle, timeoutMs, true)
    signal?.addEventListener('abort', abort, {once:true})
    thread.once('message', message => settle(message.failed))
    thread.once('error', () => settle(true))
    thread.once('exit', () => settle(true))
  })
}

export function startScheduler({state, workspace, dispatch, intervalMs = 5000, now = Date.now, boardGate, dagu,
  retention = applyRetention, retentionMs = 3600_000, insights = refreshInWorker}) {
  const running = new Set()
  const stopping = new AbortController()
  // Housekeeping runs apart from the tick: its failure never stops dispatch.
  const keep = (name, work) => {
    const pass = Promise.resolve().then(work)
      .catch(error => console.error(`Crew ${name}: ${error.message}`)).finally(() => running.delete(pass))
    running.add(pass)
    return pass
  }
  let refreshing
  // The stored report only feeds the median ticket budget, so no other project pays for it.
  const refresh = () => {
    refreshing ??= keep('insights', async () => {
      if ((await readWorkflow(state)).taskLimits?.ticketMedianRatio) await insights(state, {signal:stopping.signal})
    }).finally(() => { refreshing = undefined })
  }
  const retain = () => {
    keep('retention', () => retention(state,{now}))
    refresh()
  }
  let reported = false, scanning, soon, pending = false
  // A notification only requests the normal scan. Coalesce bursts, retaining one
  // follow-up if a launch or exit raced a scan already in progress.
  const wake = () => {
    if (stopping.signal.aborted) return
    pending = true
    if (!scanning && !soon) soon = setTimeout(tick, 20).unref()
  }
  const tick = () => {
    if (stopping.signal.aborted || scanning) return scanning
    clearTimeout(soon)
    soon = undefined
    pending = false
    // Called only after the scan has awaited, so always after `scanning` is set below.
    const scanned = () => {
      scanning = undefined
      if (pending) wake()
    }
    const identity = processSnapshot()
    const pass = runDue({state, workspace, dispatch, now, boardGate, identity, flowIdentity:identity, ensureDagu:dagu?.ensure, scanned, wake}).catch(error => {
      if (!reported) console.error(`Crew scheduler: ${error.message}`)
      reported = true
    }).finally(() => running.delete(pass))
    running.add(pass)
    return scanning = pass
  }
  retain()
  tick()
  // Scans never overlap. Dispatches may (an operator turn takes minutes); atomic claims keep them from sharing a job.
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  const housekeeping = setInterval(retain, retentionMs)
  housekeeping.unref()
  return {tick, stop:async () => {
    clearTimeout(soon)
    clearInterval(timer)
    clearInterval(housekeeping)
    stopping.abort()
    await Promise.all(running)
    await dagu?.stop()
  }}
}

// --- Who is calling ---------------------------------------------------------------------------------------------

async function processTable() {
  const {stdout} = await promisify(execFile)('ps', ['-axo', 'pid=,ppid=,command='], {maxBuffer:8 << 20})
  return new Map(stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return match ? [[Number(match[1]), {ppid:Number(match[2]), command:match[3]}]] : []
  }))
}

const isCodex = command => command.split(' ', 2).some(part => /(?:^|\/)codex(?:\.js)?$/.test(part))

/**
 * The Claude conversation this process belongs to, proven by ancestry: one of its ancestors is the very process (pid and
 * start time) Crew recorded when it launched that conversation. Environment variables are never consulted. null when unproven.
 */
export async function resolveCaller({state, pid = process.pid, table, identity = processIdentity}) {
  const records = []
  for (const folder of [join(state, 'operator-chat', 'launches'), callerDirectory(state)]) {
    for (const name of await names(folder)) if (name.endsWith('.json')) records.push(await peekJson(join(folder, name)))
  }
  if (!records.length) return null
  table ??= await processTable()
  const seen = new Set()
  for (let at = pid; at > 1 && !seen.has(at); at = table.get(at)?.ppid) {
    seen.add(at)
    const candidates = records.filter(record => record?.pid === at && record.started && uuidPattern.test(record.sessionId ?? ''))
    if (candidates.length) {
      const live = await identity(at)
      const record = candidates.find(item => item.started === live?.started)
      if (record?.kind === 'operator') return {kind:'claude-operator', sessionId:record.sessionId, ticket:record.ticket ?? '',
        ...(record.jobThread === true ? {jobThread:true,pid:at,scope:record.scope} : {}),
        ...(record.scheduled === true ? {scheduled:true} : {})}
      if (record) return {kind:'claude-session', ...(record.trustedSupervisor === true ? {trustedSupervisor:true} : {}), session:record.ticket, sessionId:record.sessionId, adapter:record.adapter, agent:record.agent, model:record.model}
    }
    // A Codex process between the caller and a launched Claude session is its own conversation, not the Claude one.
    if (isCodex(table.get(at)?.command ?? '')) return null
  }
  return null
}

// --- CLI: crew schedule ------------------------------------------------------------------------------------------

const usage = 'Usage: crew schedule current --at <ISO time> [--prompt <text>] | new --at <ISO time> --agent <role> --prompt <text> ' +
  '[--model <model>] [--session <name>] [--repeat <daily|weekly> --until <YYYY-MM-DD>] [--only-if-board-changed] | list | cancel <id>'

export async function scheduleCli(stateRoot, args, env = process.env) {
  const [action, ...rest] = args
  const workspace = await realpath(stateRoot)
  const state = join(workspace, '.crew')
  if (action === 'list' && !rest.length) return listJobs(state)
  if (env.CREW_DELEGATING || env.CREW_EVOLVING) throw Error('Scheduling is disabled in supervised and delegated turns')
  if (action === 'cancel' && rest.length === 1) return cancelJob(state, rest[0])
  const allowed = {current:['at', 'prompt'], new:['at', 'agent', 'prompt', 'model', 'session', 'repeat', 'until', 'only-if-board-changed']}[action]
  if (!allowed) throw Error(usage)
  const options = {}
  for (let index = 0; index < rest.length; index++) {
    const name = rest[index].replace(/^--/, '')
    if (!rest[index].startsWith('--') || !allowed.includes(name) || Object.hasOwn(options, name)) throw Error(usage)
    if (name === 'only-if-board-changed') options[name] = true
    else {
      if (index + 1 >= rest.length) throw Error(usage)
      options[name] = rest[++index]
    }
  }
  const caller = await resolveCaller({state})
  if (action === 'current') return scheduleCurrent({state, caller, ...options})
  const {repeat, until, 'only-if-board-changed':onlyIfBoardChanged, ...newOptions} = options
  const recurrence = repeat !== undefined || until !== undefined ? {frequency:repeat, until} : undefined
  return scheduleNew({workspace, state, caller, ...newOptions, recurrence, onlyIfBoardChanged})
}
