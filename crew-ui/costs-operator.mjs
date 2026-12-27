// What the operator chat of a project cost, per session and per run, out of its own record and the transcripts of
// those sessions. Read only. Only ticket names and numbers leave: no session ids, paths or message text.
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { flowSessionIds, indexTranscripts, loadRules, loadSession, windowFacts } from './insights.mjs'

// The shapes operator.mjs accepts for a session id and a task name; that module is too heavy for this worker.
const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const taskName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/
const record = crew => join(crew, 'operator-chat', 'jobs.json')
const round = value => Math.round(value * 1e6) / 1e6
const iso = time => Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : null

function parse(path) {
  const info = statSync(path)
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error('Invalid operator record')
  const data = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(data?.jobs) || !Array.isArray(data.sessions)) throw Error('Invalid operator record')
  return data
}

/**
 * The sessions of the operator with the ticket and the last start its record knows of, or null without an operator.
 * The record is rewritten while the operator works, so a failed read is tried again before it throws.
 */
export function operatorSessions(crew, {attempts = 3, waitMs = 50} = {}) {
  let data
  for (let attempt = 1; !data; attempt++) {
    try { data = parse(record(crew)) } catch (error) {
      if (error.code === 'ENOENT') return null
      if (attempt >= attempts) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs)
    }
  }
  const sessions = new Map()
  const session = id => {
    if (!sessions.has(id)) sessions.set(id, {id, task:null, at:null})
    return sessions.get(id)
  }
  for (const id of data.sessions) if (sessionId.test(id)) session(id)
  // A queued job carries a provisional session id: only a job that started names a session that ran.
  for (const job of data.jobs) {
    if (!job?.startedAt || !sessionId.test(job.sessionId)) continue
    const entry = session(job.sessionId)
    if (taskName.test(job.task ?? '')) entry.task ??= job.task
    entry.at = Math.max(entry.at ?? 0, job.startedAt)
  }
  // The job window is short; the thread of a task outlives it.
  for (const [task, thread] of Object.entries(data.taskThreads ?? {}))
    if (taskName.test(task) && sessions.has(thread?.sessionId)) sessions.get(thread.sessionId).task ??= task
  return [...sessions.values()].sort((a, b) => a.id < b.id ? -1 : 1)
}

/** Every process of a session writes the total so far when it ends. The runs can be told apart while it only grows. */
function grows(states) {
  return states.every((state, i) => {
    const before = states[i - 1]
    return !before || state.start === before.start && state.total >= before.total - 1e-9 &&
      Object.entries(before.models).every(([name, usd]) => state.models[name] >= usd - 1e-9)
  })
}

/** The part of a session between two instants, ending at `at`. */
function step(parsed, from, to, at, costUsd, models) {
  const facts = windowFacts(parsed, from, to)
  const tokens = facts.tokens
  return {
    at:iso(at), costUsd:costUsd === null ? null : round(costUsd), models,
    used:(facts.models?.all ?? []).filter(Boolean),
    turns:(parsed.prompts ?? []).filter(time => time >= from && time < to).length,
    tokens:tokens ? tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output : null,
  }
}

const spent = (state, before) => Object.fromEntries(Object.entries(state.models)
  .map(([name, usd]) => [name, round(usd - (before?.models[name] ?? 0))]).filter(([, usd]) => usd > 0))

/**
 * A session as steps the view can place in time: one per run when the totals allow it, with no price estimated. A
 * session whose totals went down counts whole (`whole`) at its last activity.
 */
function sessionSteps(parsed, recordedAt) {
  const states = parsed.costStates ?? []
  const end = parsed.lastAt || recordedAt
  const all = (costUsd, models) => [step(parsed, -Infinity, Infinity, end, costUsd, models)]
  if (!states.length || states.some(state => state.total === null || state.unknown)) return {whole:false, steps:all(null, {})}
  if (!grows(states)) return {whole:true, steps:all(states.at(-1).total, spent(states.at(-1)))}
  let from = -Infinity
  const steps = states.map((state, i) => {
    const one = step(parsed, from, state.at + 1, state.at, state.total - (states[i - 1]?.total ?? 0), spent(state, states[i - 1]))
    from = state.at + 1
    return one
  }).filter(one => one.costUsd || one.turns || one.tokens)
  // What came after the last total, such as a reply still being written, has no cost yet.
  const rest = step(parsed, from, Infinity, end, null, {})
  if (rest.turns || rest.tokens) steps.push(rest)
  return {whole:false, steps:steps.length ? steps : all(states.at(-1).total, spent(states.at(-1)))}
}

/**
 * The operator part of the cost report: null when the project has no operator sessions, `unreadable` when its record
 * cannot be understood. A session that a flow also used is counted by the flow only.
 */
export function operatorActivity(crew, {home, ...reading} = {}) {
  let known
  try { known = operatorSessions(crew, reading) } catch { return {unreadable:true} }
  if (!known?.length) return null
  const flows = new Set(flowSessionIds(crew).map(id => id.toLowerCase()))
  const index = indexTranscripts(home)
  const maxBytes = loadRules().limits.maxTranscriptBytes
  const sessions = known.filter(session => !flows.has(session.id.toLowerCase())).map(session => {
    let parsed = null
    try { parsed = loadSession(index, session.id, maxBytes)?.parsed } catch { /* The file may rotate. */ }
    // Without a transcript only the record can say when it ran, and nothing says what it cost.
    const {whole, steps} = parsed ? sessionSteps(parsed, session.at)
      : {whole:false, steps:[{at:iso(session.at), costUsd:null, models:{}, used:[], turns:0, tokens:null}]}
    return {task:session.task, whole, steps}
  })
  return sessions.length ? {sessions} : null
}

/** Changes when the sessions, their tickets or their transcripts do; not on every write of the record. */
export function operatorFingerprint(crew, {home, ...reading} = {}) {
  let known
  try { known = operatorSessions(crew, reading) } catch {
    try { const stat = statSync(record(crew)); return `unreadable:${stat.size}:${Math.round(stat.mtimeMs)}` } catch { return 'unreadable' }
  }
  if (!known?.length) return 'none'
  const index = indexTranscripts(home)
  const parts = known.map(({id, task, at}) => {
    const path = index.claude.get(id) ?? index.codex.get(id)
    let size = ''
    try { if (path) { const stat = statSync(path); size = `${stat.size}:${Math.round(stat.mtimeMs)}` } } catch { /* The file may rotate. */ }
    return `${id}:${task}:${at}:${size}`
  })
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}
