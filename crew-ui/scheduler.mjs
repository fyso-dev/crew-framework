// Durable one-shot scheduled tasks. See docs/scheduled-tasks.md for the public contract.
//
// <state>/scheduler/pending/<id>.json               waiting for its time (or for a busy target)
// <state>/scheduler/claimed/<id>.<pid>.<start>.json being dispatched by exactly that process
// <state>/scheduler/done/<id>.json                  final outcome
// <state>/scheduler/callers/<pid>.json              running operator turns, to verify "the current conversation"
//
// A job moves only by atomic rename, so any number of servers can share one project without dispatching it twice.
// Delivery is at most once: a claimer that died after starting a dispatch leaves "unknown", which is never retried.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { createAdapterRegistry, loadAdapters } from './launch-adapters.mjs'
import { assertStandalone, policyFor, verifyReservedJob, withTaskClaim } from './flow-policy.mjs'
import { launchProjectSession } from './launch.mjs'
import {
  callerDirectory, chatSessions, developmentRoles, identityPattern, maxText, modelPattern, runOperatorChat, uuidPattern, workspaceId, writeJson,
} from './operator.mjs'
import { advanceFlows, verifyFlowJob } from './flows.mjs'
import { processIdentity } from './processes.mjs'

export const maxPendingJobs = 50
const busyLimitMs = 24 * 3600000
const retryStepMs = 30000, retryMaxMs = 5 * 60000
const retryable = ['busy', 'unavailable']
const jobFile = /^([0-9a-f-]{36})\.json$/
const claimFile = /^([0-9a-f-]{36})\.([0-9]+)\.([0-9a-f]{8})\.json$/

const directory = (state, name) => join(state, 'scheduler', name)
const pendingPath = (state, id) => join(directory(state, 'pending'), id + '.json')
const donePath = (state, id) => join(directory(state, 'done'), id + '.json')
const readJob = path => readFile(path, 'utf8').then(JSON.parse).catch(() => null)
const names = path => readdir(path).catch(error => { if (error.code === 'ENOENT') return []; throw error })
const startHash = started => createHash('sha256').update(started ?? '').digest('hex').slice(0, 8)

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

async function create(state, {at, prompt, target, origin, beforeQueue, reserveCompletion, now = Date.now()}) {
  const enqueue = () => publishJob(state,{at,prompt,target,origin,beforeQueue,reserveCompletion,now})
  if (beforeQueue || reserveCompletion || target.kind === 'claude-operator' || !(await policyFor(state)).strict)
    return enqueue()
  return withTaskClaim(state,target.session,async () => {
    await assertStandalone(state,target.session,target.agent)
    return enqueue()
  })
}

async function publishJob(state, {at, prompt, target, origin, beforeQueue, reserveCompletion, now}) {
  const dueMs = parseDueTime(at, now)
  checkPrompt(prompt)
  const waiting = [...await names(directory(state, 'pending')), ...await names(directory(state, 'claimed'))].filter(name => name.endsWith('.json'))
  if (waiting.length >= maxPendingJobs) throw Object.assign(Error(`Too many pending scheduled tasks (${maxPendingJobs}); cancel one first`), {code:'queue-full'})
  const job = {v:1, id:randomUUID(), createdAt:new Date(now).toISOString(), at, dueMs, prompt, target, ...(origin ? {origin} : {}), attempts:0}
  if (beforeQueue) {
    job.flow = true
    // A single Crew session owns all stages. Each new job has its own
    // provider identity, stable across capacity retries before launch.
    job.nativeId = randomUUID()
    await beforeQueue(job.id, job.nativeId)
  }
  if (reserveCompletion) {
    // A prepared job is invisible to dispatch. Persist its ID in the completed
    // run before moving the only copy into pending. Recovery uses the same rename.
    job.completion = true
    await writeJson(join(directory(state, 'prepared'), job.id + '.json'), job)
    await reserveCompletion(job.id)
    await publishCompletion(state, job.id)
  } else await writeJson(pendingPath(state, job.id), job)
  return job
}

export async function publishCompletion(state, id) {
  if (!uuidPattern.test(id)) throw Error('Invalid completion job id')
  await mkdir(directory(state, 'pending'), {recursive:true, mode:0o700})
  try { await rename(join(directory(state, 'prepared'), id + '.json'), pendingPath(state,id)) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

/** Resumes the caller's own conversation. `caller` comes only from resolveCaller or the server's operator configuration. */
export async function scheduleCurrent({state, caller, at, prompt, now = Date.now()}) {
  if (!caller) {
    throw Error('crew_schedule_current resumes only a Claude conversation that Crew launched (project session, ticket or operator chat), and this caller ' +
      'could not be verified as one. Codex and other providers have no supported resume. Use crew_schedule_new to start a new conversation instead.')
  }
  return create(state, {at, now, target:caller, origin:{session:caller.session ?? 'operator', ...(caller.agent ? {agent:caller.agent} : {})},
    prompt:prompt ?? `Scheduled resume (requested ${new Date(now).toISOString()}, for ${at}): continue the work of this conversation. ` +
      'Check the current state first, then take the next step that was pending; if nothing is pending, say so and stop.'})
}

/** Starts a new conversation with a configured role, through the project launcher. */
export async function scheduleNew({workspace, state, caller, at, agent, prompt, session, model, adapter, origin, beforeQueue, reserveCompletion, now = Date.now()}) {
  if (!(await developmentRoles(workspace)).includes(agent)) throw Error('Expected a configured development role for the new conversation (.crew/agents)')
  const chosen = model ?? caller?.model
  if (typeof chosen !== 'string' || !modelPattern.test(chosen)) throw Error('A Claude model is required: opus, sonnet, haiku, fable or a claude-* id')
  const name = session ?? 'scheduled-' + randomUUID().slice(0, 8)
  if (typeof name !== 'string' || !identityPattern.test(name)) throw Error('Invalid session name')
  const owner = adapter ?? (caller?.session === name ? caller.adapter : undefined)
  return create(state, {at, now, prompt, beforeQueue, reserveCompletion, target:{kind:'new-session', session:name, agent, model:chosen, ...(owner ? {adapter:owner} : {})},
    origin:origin ?? (caller ? {session:caller.session ?? 'operator', ...(caller.agent ? {agent:caller.agent} : {})} : undefined)})
}

export async function listJobs(state) {
  const found = new Map()
  for (const [folder, status] of [['pending', 'pending'], ['claimed', 'dispatching'], ['done', undefined]]) {
    for (const name of await names(directory(state, folder))) {
      if (!name.endsWith('.json')) continue
      const job = await readJob(join(directory(state, folder), name))
      if (job?.id) found.set(job.id, {...job, status:status ?? job.status})
    }
  }
  return [...found.values()].sort((a, b) => a.dueMs - b.dueMs || a.createdAt.localeCompare(b.createdAt))
}

// --- Claiming and dispatching -----------------------------------------------------------------------------------

const claimPath = async (state, id, identity) =>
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
  await rename(claimed, pendingPath(state, job.id))
}

export async function cancelJob(state, id) {
  if (!uuidPattern.test(id ?? '')) throw Error('Expected a scheduled task id')
  const claimed = await claimPath(state, id, processIdentity)
  if (!await claim(state, pendingPath(state, id), claimed)) throw Error(`Scheduled task ${id} is not pending`)
  return finish(state, claimed, await readJob(claimed), 'cancelled')
}

async function recover(state, identity) {
  for (const name of await names(directory(state, 'claimed'))) {
    const match = claimFile.exec(name)
    if (!match) continue
    const [, id, pid, hash] = match
    const owner = await identity(Number(pid))
    if (owner && startHash(owner.started) === hash) continue
    const mine = await claimPath(state, id, identity)
    if (!await claim(state, join(directory(state, 'claimed'), name), mine)) continue
    const job = await readJob(mine)
    if (await readJob(donePath(state, id)) || !job) await rm(mine, {force:true})
    else if (job.dispatchStartedAt) await finish(state, mine, job, 'unknown', {error:'The scheduler stopped during dispatch; it may or may not have run and is not retried'})
    else await requeue(state, mine, job)
  }
}

const due = (job, time) => Number.isFinite(job?.dueMs) && job.dueMs <= time && !(job.nextAttemptMs > time)

async function dispatchOne(state, id, {dispatch, now, identity}) {
  const claimed = await claimPath(state, id, identity)
  if (!await claim(state, pendingPath(state, id), claimed)) return
  let job = await readJob(claimed)
  if (!job) return void await rename(claimed, pendingPath(state, id))
  const time = now()
  // Somebody may have requeued it between our read and our claim.
  if (!due(job, time)) return requeue(state, claimed, job)
  job = {...job, dispatchStartedAt:new Date().toISOString()}
  await writeJson(claimed, job)
  try {
    if (job.id !== id) throw Error('Scheduled job identity changed')
    if (job.flow || job.completion) {
      await verifyReservedJob(state,job)
      if (job.flow) await verifyFlowJob(state, job)
    } else if (job.target.kind === 'new-session' || job.target.kind === 'claude-session') {
      await assertStandalone(state,job.target.session,job.target.agent)
    }
    const result = await dispatch(job)
    return await finish(state, claimed, job, 'dispatched', {result})
  } catch (error) {
    const message = String(error.message).slice(0, 600)
    if (!retryable.includes(error.code)) return finish(state, claimed, job, 'failed', {error:message})
    // Refused before anything started, so trying again cannot run it twice.
    const {dispatchStartedAt, ...waiting} = job
    const attempts = job.attempts + 1, firstAttemptMs = job.firstAttemptMs ?? time
    if (time - firstAttemptMs >= busyLimitMs) return finish(state, claimed, {...waiting, attempts}, 'expired', {error:message})
    return requeue(state, claimed, {...waiting, attempts, firstAttemptMs, error:message, nextAttemptMs:time + Math.min(retryStepMs * attempts, retryMaxMs)})
  }
}

/** One pass: recover dead claims, then dispatch every due job this process manages to claim. */
export async function runDue({state, dispatch, now = Date.now, identity = processIdentity}) {
  await recover(state, identity)
  await advanceFlows(state).catch(() => console.error('Crew: unable to inspect flows'))
  const ids = []
  for (const name of await names(directory(state, 'pending'))) {
    const match = jobFile.exec(name)
    if (match && due(await readJob(join(directory(state, 'pending'), name)), now())) ids.push(match[1])
  }
  await Promise.all(ids.map(id => dispatchOne(state, id, {dispatch, now, identity})))
}

/** Sends a job to the same launch paths the page and the MCP use. `kinds` adds or replaces dispatch kinds. */
export function createDispatcher({workspace, state, env = process.env, etendo = false, operator = true, adapters, kinds = {}}) {
  const unavailable = message => Object.assign(Error(message), {code:'unavailable'})
  const launch = async (job, resume) => {
    const {session, agent, model, sessionId, adapter} = job.target
    const registry = createAdapterRegistry({etendo:etendo || adapter === 'etendo', adapters:adapters ?? await loadAdapters(env.CREW_LAUNCH_ADAPTERS ?? '')})
    if (adapter && registry.resolve(session).id !== adapter) throw unavailable(`Launch adapter "${adapter}" is not loaded in this server`)
    const result = await launchProjectSession({adapters:registry, workspace, state, flowJob:job, flow:job.flow === true || job.completion === true, project:workspaceId(await realpath(workspace)), session, prompt:job.prompt,
      agent, model, sessionId:resume ? sessionId : undefined, newSessionId:job.flow && !resume ? job.nativeId : undefined, resume, env, chatIds:await chatSessions(state, workspace, session)})
    return {session, sessionId:result.sessionId, pid:result.pid}
  }
  const handlers = {
    'claude-session': job => launch(job, true),
    'new-session': job => launch(job, false),
    'claude-operator': async job => {
      if (!operator) throw unavailable('This server does not run the operator chat')
      const {sessionId, ticket} = job.target
      const turn = await runOperatorChat({workspace, state, ticket, text:job.prompt, sessionId, etendo, env})
      return {sessionId:turn.sessionId, reply:turn.reply.slice(0, 2000)}
    },
    ...kinds,
  }
  return async job => {
    const handler = Object.hasOwn(handlers, job.target?.kind) ? handlers[job.target.kind] : null
    if (!handler) throw unavailable(`This server cannot dispatch "${job.target?.kind}" tasks`)
    return handler(job)
  }
}

export function startScheduler({state, dispatch, intervalMs = 5000, now = Date.now}) {
  const running = new Set()
  let reported = false
  const tick = () => {
    const pass = runDue({state, dispatch, now}).catch(error => {
      if (!reported) console.error(`Crew scheduler: ${error.message}`)
      reported = true
    }).finally(() => running.delete(pass))
    running.add(pass)
    return pass
  }
  tick()
  // Passes may overlap (an operator turn takes minutes); atomic claims keep them from sharing a job.
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  return {tick, stop:async () => { clearInterval(timer); await Promise.all(running) }}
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
    for (const name of await names(folder)) if (name.endsWith('.json')) records.push(await readJob(join(folder, name)))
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
      if (record?.kind === 'operator') return {kind:'claude-operator', sessionId:record.sessionId, ticket:record.ticket ?? ''}
      if (record) return {kind:'claude-session', ...(record.trustedSupervisor === true ? {trustedSupervisor:true} : {}), session:record.ticket, sessionId:record.sessionId, adapter:record.adapter, agent:record.agent, model:record.model}
    }
    // A Codex process between the caller and a launched Claude session is its own conversation, not the Claude one.
    if (isCodex(table.get(at)?.command ?? '')) return null
  }
  return null
}

// --- CLI: crew schedule ------------------------------------------------------------------------------------------

const usage = 'Usage: crew schedule current --at <ISO time> [--prompt <text>] | new --at <ISO time> --agent <role> --prompt <text> ' +
  '[--model <model>] [--session <name>] | list | cancel <id>'

export async function scheduleCli(stateRoot, args, env = process.env) {
  const [action, ...rest] = args
  const workspace = await realpath(stateRoot)
  const state = join(workspace, '.crew')
  if (action === 'list' && !rest.length) return listJobs(state)
  if (env.CREW_DELEGATING || env.CREW_EVOLVING) throw Error('Scheduling is disabled in supervised and delegated turns')
  if (action === 'cancel' && rest.length === 1) return cancelJob(state, rest[0])
  const allowed = {current:['at', 'prompt'], new:['at', 'agent', 'prompt', 'model', 'session']}[action]
  if (!allowed || rest.length % 2) throw Error(usage)
  const options = {}
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index].replace(/^--/, '')
    if (!rest[index].startsWith('--') || !allowed.includes(name) || Object.hasOwn(options, name)) throw Error(usage)
    options[name] = rest[index + 1]
  }
  const caller = await resolveCaller({state})
  return action === 'current' ? scheduleCurrent({state, caller, ...options}) : scheduleNew({workspace, state, caller, ...options})
}
