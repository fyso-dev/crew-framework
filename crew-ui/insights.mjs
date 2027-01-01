// Deterministic usage insights: facts computed from flow timelines and native transcripts, no LLM and no wall clock.
// Same inputs, same window and same rules file always give byte-identical output.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recordClaude } from './usage.mjs'
import { readStateFile } from '../tools/state-root.mjs'
import { runCwdFile } from '../tools/run-cwd.mjs'

export const schema = 1
const rulesPath = fileURLToPath(new URL('./insights-rules.json', import.meta.url))
const TERMINAL = new Set(['succeeded', 'blocked', 'rejected', 'failed', 'completed', 'stopped'])
const PASS = new Set(['succeeded', 'completed'])
// What formatBuild writes. A bare `unknown` names no build.
const BUILD = /^(?:\d+\.\d+\.\d+[\w.+-]*|unknown\+[a-f0-9]{7,40}(?:-dirty|-unverified)?)$/
// The writing stage sent back for a moved base, or a command that left its case to the stage's agent: the attempt
// ended, but nothing was judged.
const unjudged = outcome => outcome === 'base-refresh' || outcome === 'undecided'
/** Outcome a timeline event settles, or null. A CI result settles a waiting-ci attempt: passed passes, failed fails, anything else (timeout) blocks. */
function endOutcome(event) {
  if (TERMINAL.has(event.event) || unjudged(event.event)) return event.event
  if (event.event !== 'ci-result') return null
  return event.reason === 'passed' ? 'succeeded' : event.reason === 'failed' ? 'failed' : 'blocked'
}

const sha = value => createHash('sha256').update(value).digest('hex')
export const round = (value, digits = 4) => {
  if (!Number.isFinite(value)) return null
  const factor = 10 ** digits
  const result = Math.round(value * factor) / factor
  return Object.is(result, -0) ? 0 : result
}
const ms = value => { const t = Date.parse(value); return Number.isFinite(t) ? t : null }
const sum = list => list.reduce((total, value) => total + value, 0)
const mean = list => list.length ? sum(list) / list.length : null
const sortedNumbers = list => [...list].sort((a, b) => a - b)
function percentile(list, p) {
  if (!list.length) return null
  const sorted = sortedNumbers(list)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}
export const median = list => percentile(list, 0.5)
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const bump = (counts, key, by = 1) => { counts[key] = (counts[key] ?? 0) + by }
const topKey = counts => Object.entries(counts).sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))[0]?.[0] ?? null

/** Deep copy with object keys in sorted order, so the serialized form never depends on insertion order. */
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]))
  }
  return value
}
export const stringify = value => JSON.stringify(canonical(value), null, 2) + '\n'

// ---------- rules ----------

export function loadRules(file = rulesPath) {
  const raw = readFileSync(file)
  const rules = JSON.parse(raw.toString('utf8'))
  if (!/^\d+\.\d+\.\d+$/.test(rules.version ?? '')) throw Error('The insights rules file needs a semantic version')
  return {...rules, hash: sha(raw)}
}

const compiled = new WeakMap()
/** Ordered first-match classifier over lowercased text. Returns a cause id or "unclassified". */
export function classify(text, rules) {
  let list = compiled.get(rules)
  if (!list) {
    list = rules.causes.map(cause => ({id: cause.id, re: new RegExp(cause.re)}))
    compiled.set(rules, list)
  }
  const lowered = String(text ?? '').toLowerCase()
  for (const cause of list) if (cause.re.test(lowered)) return cause.id
  return 'unclassified'
}

// ---------- flow inputs ----------

/**
 * Reads flows/*.json, flows/completed and every file in flows-archive, in sorted order. Contents are returned raw so
 * they can be hashed. `discarded` adds flows/discarded: its tokens were spent, but it is not part of the report.
 */
export function readFlowInputs(crew, {discarded = false} = {}) {
  const files = []
  // A completed run replaced by a new one still delivered its work, so its figures stay.
  for (const dir of ['flows', 'flows/completed', 'flows-archive', ...(discarded ? ['flows/discarded'] : [])]) {
    let names
    try { names = readdirSync(join(crew, dir)).sort() } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    for (const name of names) {
      if (dir !== 'flows-archive' && !name.endsWith('.json')) continue
      if (dir !== 'flows-archive' && dir !== 'flows' && name.endsWith('.design.json')) continue
      const path = join(crew, dir, name)
      if (!statSync(path).isFile()) continue
      files.push({path: `${dir}/${name}`, raw: readFileSync(path)})
    }
  }
  return files
}

function parseFlows(files) {
  const flows = []
  let unreadable = 0
  for (const file of files) {
    let doc
    try { doc = JSON.parse(file.raw.toString('utf8')) } catch { unreadable++; continue }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.timeline)) { unreadable++; continue }
    flows.push({file: file.path, doc})
  }
  return {flows, unreadable}
}

// ---------- window ----------

export function parseWindow({since = null, until = null} = {}) {
  const norm = (value, name) => {
    if (value === null || value === undefined || value === '') return null
    const t = Date.parse(value)
    if (!Number.isFinite(t)) throw Error(`Invalid ${name}: expected an ISO timestamp`)
    return new Date(t).toISOString()
  }
  const window = {since: norm(since, '--since'), until: norm(until, '--until')}
  if (window.since && window.until && window.since >= window.until) throw Error('--since must be before --until')
  return window
}

// ---------- attempts ----------

const eventOrder = (a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0) || a.fileOrder - b.fileOrder || a.index - b.index

/** Known framework reasons are kept as they are; any other text (it may carry paths or messages) becomes a digest. */
export function boundedReason(reason, rules) {
  if (typeof reason !== 'string' || !reason) return null
  const known = (rules.knownReasons ?? []).find(item => item.toLowerCase() === reason.trim().toLowerCase())
  return known ?? `sha256:${sha(reason.toLowerCase()).slice(0, 16)}`
}

/** One row per stage attempt, deduplicated by attemptId across live and archived copies of a flow. */
export function buildAttempts(flows, window, rules) {
  const byId = new Map()
  const flowInfo = []
  flows.forEach(({file, doc}, fileOrder) => {
    const ticket = typeof doc.session === 'string' ? doc.session : basename(file).split('.')[0]
    const info = {file, ticket, status: doc.status ?? null, reason: doc.reason ?? null, handoff: doc.handoff ?? null, lastAt: null, lastBlocked: null}
    flowInfo.push(info)
    doc.timeline.forEach((event, index) => {
      if (!event || typeof event !== 'object') return
      const at = ms(event.at)
      if (at !== null && (info.lastAt === null || at > ms(info.lastAt))) info.lastAt = event.at
      if (event.event === 'blocked' && event.attemptId) info.lastBlocked = event.attemptId
      if (!event.attemptId) return
      let attempt = byId.get(event.attemptId)
      if (!attempt) {
        attempt = {attemptId: event.attemptId, ticket, agent: event.agent ?? null, stage: null, sessionId: null, step: null, events: [], seen: new Set(), files: new Set(), file}
        byId.set(event.attemptId, attempt)
      }
      const key = `${event.event}|${event.at}`
      attempt.files.add(file)
      if (attempt.seen.has(key)) return
      attempt.seen.add(key)
      attempt.stage ??= event.status ?? null
      attempt.sessionId ??= event.sessionId ?? null
      attempt.step ??= event.step ?? null
      attempt.local ||= doc.steps?.[event.step - 1]?.engine === 'local'
      // The agent's attempt at a case the command left undecided.
      attempt.fallback ||= event.event === 'queued' && event.fallback === true
      if (Array.isArray(event.base?.repositories)) attempt.base = event.base.repositories
      const writes = doc.steps?.findIndex?.(step => step.status === doc.policy?.baseSync?.stage) ?? -1
      if (writes >= 0 && attempt.step - 1 > writes) attempt.afterWriting = true
      attempt.events.push({event: event.event, at: event.at, reason: event.reason, file, fileOrder, index})
    })
  })

  const returns = new Map() // ticket -> sorted return times, one per distinct (at, attempt)
  const returnSeen = new Set()
  flows.forEach(({doc}) => {
    for (const event of doc.timeline) {
      if (event?.event !== 'returned') continue
      const ticket = typeof doc.session === 'string' ? doc.session : null
      const key = `${ticket}|${event.at}|${event.attemptId}`
      if (!ticket || returnSeen.has(key) || ms(event.at) === null) continue
      returnSeen.add(key)
      if (!returns.has(ticket)) returns.set(ticket, [])
      returns.get(ticket).push(ms(event.at))
    }
  })

  const handoffs = new Map() // attemptId -> flow handoff of the flow that ended blocked on it
  for (const info of flowInfo) if (info.status === 'blocked' && info.lastBlocked && info.handoff) handoffs.set(info.lastBlocked, info.handoff)

  const attempts = []
  for (const attempt of byId.values()) {
    attempt.events.sort(eventOrder)
    const first = attempt.events[0]
    const queued = attempt.events.find(e => e.event === 'queued')
    const running = attempt.events.find(e => e.event === 'running')
    // The last terminal event wins: a later block overrides an earlier success, and a CI result settles a waiting attempt.
    const ended = attempt.events.map(e => ({e, outcome: endOutcome(e)})).filter(item => item.outcome).at(-1)
    const waiting = attempt.events.find(e => e.event === 'waiting-ci')
    // A design hands each turn to a person: the agent stops there, and an answer starts a new attempt.
    const handed = attempt.events.find(e => e.event === 'waiting-human')
    const answered = attempt.events.find(e => e.event === 'human-answer')
    const end = ended?.e ?? null
    const outcome = ended ? ended.outcome : waiting ? 'waiting-ci' : answered ? 'answered' : handed ? 'waiting-human' : 'open'
    const stop = end ?? waiting ?? answered ?? handed ?? null
    const startedAt = queued?.at ?? first.at
    const invalidTime = ms(startedAt) === null || (stop?.at !== undefined && ms(stop.at) === null)
    const row = {
      attemptId: attempt.attemptId, ticket: attempt.ticket, stage: attempt.stage ?? 'unknown', agent: attempt.agent, step: attempt.step,
      sessionId: attempt.sessionId, queuedAt: queued?.at ?? null, runningAt: running?.at ?? null, endedAt: stop?.at ?? null,
      outcome, reason: boundedReason(stop?.reason, rules),
      retries: attempt.events.filter(e => e.event === 'retry').length,
      ...(handed ? {handedAt: handed.at} : {}),
      ...(attempt.base ? {base: attempt.base} : {}), ...(attempt.afterWriting ? {afterWriting: true} : {}),
      // The result the stage itself gave. A passed CI wait is not one, and a later event does not take a rejection back.
      verdict: attempt.events.some(e => e.event === 'rejected') ? 'rejected' : attempt.events.some(e => PASS.has(e.event)) ? 'passed' : null,
      // A later `completed` or `blocked` changes the outcome, but the stage still gave its result. A passed CI wait is not
      // one: the attempt that resumes after it gives the result.
      ...(attempt.afterWriting && attempt.events.some(e => ['succeeded', 'rejected'].includes(e.event)) ? {finished: true} : {}),
      source: {file: stop?.file ?? attempt.file, index: stop?.index ?? first.index},
      startMs: ms(startedAt) ?? 0, invalidTime,
      // A local stage ran no model: its usage is known to be zero, not missing.
      ...(attempt.local && !attempt.fallback ? {provider: 'local', model: 'local', models: ['local'], efforts: [], toolCalls: 0,
        tokens: {input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0},
        costUsd: 0, sessionCostUsd: 0, costShared: false} : {}),
    }
    row.returnIndex = (returns.get(row.ticket) ?? []).filter(t => t <= row.startMs).length
    if (outcome === 'blocked') {
      const handoff = handoffs.get(attempt.attemptId)
      row.blockCause = classify(handoff ? `${handoff} || ${stop?.reason ?? ''}` : stop?.reason ?? '', rules)
    }
    row.inWindow = !invalidTime && (!window.since || row.startMs >= Date.parse(window.since)) && (!window.until || row.startMs < Date.parse(window.until))
    attempts.push(row)
  }
  attempts.sort((a, b) => a.startMs - b.startMs || compare(a.attemptId, b.attemptId))
  const ordinal = new Map()
  for (const row of attempts) {
    if (row.invalidTime) { row.tryIndex = null; continue }
    const key = `${row.ticket}|${row.stage}`
    row.tryIndex = ordinal.get(key) ?? 0
    // An unjudged attempt is not a try of the stage: the one that follows takes its place in first-pass yield.
    if (!unjudged(row.outcome)) ordinal.set(key, row.tryIndex + 1)
  }
  // Owner wait: how long a blocked attempt sat before the next one was queued (same stage); a rejection returns to the previous stage, so any stage counts.
  for (const row of attempts) {
    const minutes = (from, to) => ms(from) === null || ms(to) === null ? null : Math.max(0, (ms(to) - ms(from)) / 60000)
    row.queueMin = row.queuedAt && row.runningAt ? minutes(row.queuedAt, row.runningAt) : null
    const agentEnd = row.handedAt ?? (TERMINAL.has(row.outcome) || unjudged(row.outcome) ? row.endedAt : null)
    row.runMin = row.runningAt && agentEnd ? minutes(row.runningAt, agentEnd) : null
    row.ownerWaitMin = null
    if (row.invalidTime || !['blocked', 'rejected'].includes(row.outcome) || !row.endedAt) continue
    const end = ms(row.endedAt)
    const next = attempts.find(other => other.ticket === row.ticket && other.attemptId !== row.attemptId && !other.invalidTime && other.queuedAt && ms(other.queuedAt) !== null && ms(other.queuedAt) >= end &&
      (row.outcome === 'rejected' || other.stage === row.stage))
    if (next) row.ownerWaitMin = (ms(next.queuedAt) - end) / 60000
  }
  const delivered = new Set(flowInfo.filter(f => f.status === 'completed').map(f => f.ticket))
  return {attempts, flowInfo, delivered}
}

// ---------- base drift ----------

/**
 * Why stages after the writing one ran again, against the previous finished attempt of that stage on the ticket: only the
 * base moved (another merge base, the same patch), or the work changed too. Null when no attempt was measured.
 */
function baseDrift(all) {
  if (!all.some(row => row.base)) return null
  const drift = {reruns: 0, baseOnly: 0, mixed: 0, withoutData: 0, refreshes: 0}
  const previous = new Map()
  for (const row of all) {
    if (row.inWindow && row.outcome === 'base-refresh') drift.refreshes++
    if (!row.finished) continue
    const key = `${row.ticket}|${row.stage}`
    const before = previous.get(key)
    previous.set(key, row)
    if (!before || !row.inWindow) continue
    drift.reruns++
    const pairs = (row.base ?? []).map(now => [before.base?.find(item => item.name === now.name && item.id === now.id), now])
    // A repository missing from either attempt leaves the comparison incomplete.
    if (!pairs.length || before.base?.length !== pairs.length || pairs.some(([old, now]) => !old || old.unread || now.unread)) { drift.withoutData++; continue }
    if (!pairs.some(([old, now]) => old.mergeBase !== now.mergeBase)) continue
    if (pairs.every(([old, now]) => old.patchId === now.patchId)) drift.baseOnly++
    else drift.mixed++
  }
  return drift
}

// ---------- builds ----------

/** Adds to each attempt the Crew build that launched it, from the `crew run` records of its session. */
function attachBuilds(attempts, runs) {
  const launches = new Map() // ticket and label -> records, oldest first
  for (const record of runs) {
    const at = ms(record?.time)
    if (at === null) continue
    const key = `${record.session}|${record.label}`
    if (!launches.has(key)) launches.set(key, [])
    launches.get(key).push({at, framework: record.framework})
  }
  for (const list of launches.values()) list.sort((a, b) => a.at - b.at)
  const parts = []
  for (const row of attempts) {
    const from = ms(row.queuedAt)
    if (!row.sessionId || row.invalidTime || from === null) continue
    const to = Math.min(Infinity, ...attempts.filter(other => other.sessionId === row.sessionId && ms(other.queuedAt) > from).map(other => ms(other.queuedAt)))
    const launch = launches.get(`${row.ticket}|claude-${row.sessionId.slice(0, 8)}`)?.find(item => item.at >= from && item.at < to)
    if (typeof launch?.framework !== 'string' || !BUILD.test(launch.framework)) continue
    row.build = launch.framework
    parts.push(`build:${row.attemptId}:${row.build}`)
  }
  return parts
}

// ---------- review rounds ----------

/**
 * A round is what a stage runs after it rejected a ticket: from its next attempt until one gives a result, so a CI wait
 * or a retry adds to the same round.
 */
function findRounds(attempts) {
  const rounds = [], rejected = new Map(), running = new Map()
  for (const row of attempts) {
    if (row.invalidTime) continue
    const key = `${row.ticket}|${row.stage}`
    let current = running.get(key)
    if (!current && rejected.has(key)) {
      const before = rejected.get(key)
      current = {continued: Boolean(row.sessionId) && row.sessionId === before.sessionId, rows: [], closed: false}
      rejected.delete(key)
      running.set(key, current)
      rounds.push(current)
    }
    current?.rows.push(row)
    if (!row.verdict) continue
    if (current) current.closed = true
    running.delete(key)
    if (row.verdict === 'rejected') rejected.set(key, row)
  }
  return rounds
}

/** Cache tokens per round, by stage, build of the round's first attempt and whether it continued the rejected session. */
function roundMetrics(rounds) {
  const groups = new Map()
  for (const item of rounds) {
    const [first] = item.rows
    const group = {stage: first.stage, build: first.build ?? 'unknown', continued: item.continued}
    const key = JSON.stringify(Object.values(group))
    if (!groups.has(key)) groups.set(key, {...group, members: []})
    groups.get(key).members.push(item)
  }
  return [...groups].sort((a, b) => compare(a[0], b[0])).map(([, {members, ...group}]) => {
    // A round still running, or missing a transcript, would pull the averages down.
    const measured = members.filter(member => member.closed && member.rows.every(row => row.tokens))
    const totals = key => measured.map(member => sum(member.rows.map(row => row.tokens[key])))
    return {...group, rounds: members.length, tickets: new Set(members.map(member => member.rows[0].ticket)).size, measured: measured.length,
      cacheWrite: {mean: round(mean(totals('cacheWrite')), 0), median: median(totals('cacheWrite'))}, cacheReadMean: round(mean(totals('cacheRead')), 0)}
  })
}

// ---------- transcripts ----------

export function indexTranscripts(home = homedir()) {
  const claude = new Map(), codex = new Map()
  const projects = join(home, '.claude', 'projects')
  let folders = []
  try { folders = readdirSync(projects, {withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort() } catch { /* No Claude history. */ }
  for (const folder of folders) {
    let names = []
    try { names = readdirSync(join(projects, folder)).sort() } catch { continue }
    for (const name of names) if (/^[a-f0-9-]{36}\.jsonl$/i.test(name) && !claude.has(name.slice(0, -6))) claude.set(name.slice(0, -6), join(projects, folder, name))
  }
  const walk = dir => {
    let entries = []
    try { entries = readdirSync(dir, {withFileTypes: true}).sort((a, b) => compare(a.name, b.name)) } catch { return }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/^rollout-.*\.jsonl$/.test(entry.name) && !codex.has(entry.name.slice(-42, -6).toLowerCase())) codex.set(entry.name.slice(-42, -6).toLowerCase(), path)
    }
  }
  walk(join(home, '.codex', 'sessions'))
  return {claude, codex, home}
}

const lines = text => text.split('\n').flatMap(line => { if (!line) return []; try { return [JSON.parse(line)] } catch { return [] } })
const size = content => {
  if (typeof content === 'string') return Buffer.byteLength(content)
  if (Array.isArray(content)) return sum(content.map(part => typeof part === 'string' ? Buffer.byteLength(part) : size(part?.text ?? '')))
  return 0
}

export function parseClaude(text, {subagent = false} = {}) {
  const parsed = {provider: 'claude', rows: [], tools: [], outputs: [], compactions: [], cost: null,
    // For the cost view: the total after each run, when each prompt came and when the session last moved.
    costStates: [], prompts: [], lastAt: 0}
  const toolSeen = new Set()
  let ts = 0
  for (const row of lines(text)) {
    ts = ms(row.timestamp) ?? ts
    const message = row.message
    parsed.lastAt = Math.max(parsed.lastAt, ts)
    if (row.type === 'cost-state' && !subagent) {
      parsed.cost = {total: Number.isFinite(row.totalCostUSD) ? row.totalCostUSD : null, unknownModelCost: row.hasUnknownModelCost === true}
      parsed.costStates.push({at: ts, total: parsed.cost.total, unknown: parsed.cost.unknownModelCost, start: row.startTime ?? null,
        models: Object.fromEntries(Object.entries(row.modelUsage ?? {}).filter(([, use]) => Number.isFinite(use?.costUSD)).map(([name, use]) => [name, use.costUSD]))})
    }
    if (row.type === 'user' && !subagent && !row.isMeta && !row.isCompactSummary && !row.isSidechain && message &&
        (typeof message.content === 'string' || Array.isArray(message.content) && !message.content.some(block => block?.type === 'tool_result'))) parsed.prompts.push(ts)
    if (!subagent && (row.isCompactSummary || row.subtype === 'compact_boundary')) parsed.compactions.push(ts)
    if (row.type === 'assistant' && message && typeof message === 'object') {
      parsed.rows.push({ts, message, effort: row.effort ?? null})
      if (!subagent) for (const block of message.content ?? []) {
        if (block?.type === 'tool_use' && !toolSeen.has(block.id)) { toolSeen.add(block.id); parsed.tools.push({ts, name: block.name}) }
      }
    } else if (row.type === 'user' && !subagent && Array.isArray(message?.content)) {
      for (const block of message.content) if (block?.type === 'tool_result') parsed.outputs.push({ts, bytes: size(block.content)})
    }
  }
  return parsed
}

export function parseCodex(text) {
  const parsed = {provider: 'codex', contexts: [], snaps: [], tools: [], outputs: [], compactions: []}
  let ts = 0
  for (const row of lines(text)) {
    ts = ms(row.timestamp) ?? ts
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {}
    if (row.type === 'turn_context') parsed.contexts.push({ts, model: typeof payload.model === 'string' ? payload.model : null, effort: typeof payload.effort === 'string' ? payload.effort : null})
    else if (row.type === 'event_msg' && payload.type === 'token_count' && payload.info?.total_token_usage) {
      const total = payload.info.total_token_usage
      parsed.snaps.push({ts, input: total.input_tokens ?? 0, cached: total.cached_input_tokens ?? 0, write: total.cache_write_input_tokens ?? 0,
        output: total.output_tokens ?? 0, reasoning: total.reasoning_output_tokens ?? 0, last: payload.info.last_token_usage?.input_tokens ?? 0})
    } else if (row.type === 'response_item' && ['function_call', 'custom_tool_call', 'local_shell_call'].includes(payload.type)) {
      parsed.tools.push({ts, name: payload.name ?? payload.type})
    } else if (row.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(payload.type)) {
      const output = payload.output
      parsed.outputs.push({ts, bytes: size(typeof output === 'string' || Array.isArray(output) ? output : JSON.stringify(output ?? ''))})
    } else if (row.type === 'compacted' || ['context_compacted', 'compacted'].includes(payload.type)) parsed.compactions.push(ts)
  }
  return parsed
}

const between = (item, from, to) => item.ts >= from && item.ts < to
const counter = items => { const counts = {}; for (const item of items) if (item) bump(counts, item); return counts }
const label = counts => ({primary: topKey(counts), all: Object.keys(counts).sort()})

/** Facts of one transcript between two instants (milliseconds, [from, to)). */
export function windowFacts(parsed, from, to) {
  const tools = parsed.tools.filter(item => between(item, from, to))
  const facts = {
    provider: parsed.provider, toolCalls: tools.length,
    largestToolOutputBytes: Math.max(0, ...parsed.outputs.filter(item => between(item, from, to)).map(item => item.bytes)),
    compactions: parsed.compactions.filter(ts => ts >= from && ts < to).length,
  }
  if (parsed.provider === 'claude') {
    const messages = new Map(), seen = new Set(), models = [], efforts = []
    for (const row of parsed.rows) {
      if (!between(row, from, to)) continue
      recordClaude(messages, row.message)
      const id = row.message.id
      if (id && !seen.has(id) && row.message.model !== '<synthetic>') { seen.add(id); models.push(row.message.model); efforts.push(row.effort) }
    }
    const entries = [...messages.values()]
    const total = key => sum(entries.map(entry => entry[key] ?? 0))
    const known = entries.length > 0
    facts.tokens = known ? {input: total('input'), cacheRead: total('cacheRead'), cacheWrite: total('cacheWrite'), output: total('output'), reasoning: total('thinking')} : null
    facts.peakInput = known ? Math.max(...entries.map(entry => (entry.input ?? 0) + (entry.cacheRead ?? 0) + (entry.cacheWrite ?? 0))) : null
    Object.assign(facts, {models: label(counter(models)), efforts: label(counter(efforts))})
  } else {
    const before = parsed.snaps.filter(snap => snap.ts < from).at(-1)
    const upto = parsed.snaps.filter(snap => snap.ts < to).at(-1)
    const delta = key => Math.max(0, (upto?.[key] ?? 0) - (before?.[key] ?? 0))
    const inWindow = parsed.snaps.filter(snap => between(snap, from, to))
    const known = inWindow.length > 0
    // Codex input already includes cached and written tokens, so the three are separated here and re-add to the provider total.
    facts.tokens = known ? {input: Math.max(0, delta('input') - delta('cached') - delta('write')), cacheRead: delta('cached'), cacheWrite: delta('write'),
      output: delta('output'), reasoning: delta('reasoning')} : null
    facts.peakInput = known ? Math.max(...inWindow.map(snap => snap.last)) : null
    let contexts = parsed.contexts.filter(context => between(context, from, to))
    if (!contexts.length) contexts = parsed.contexts.filter(context => context.ts < from).slice(-1)
    Object.assign(facts, {models: label(counter(contexts.map(c => c.model))), efforts: label(counter(contexts.map(c => c.effort)))})
  }
  return facts
}

function readSubagents(path) {
  const dir = join(path.slice(0, -6), 'subagents')
  let names = []
  try { names = readdirSync(dir).filter(name => /^agent-[\w-]+\.jsonl$/.test(name)).sort() } catch { return [] }
  return names.map(name => ({name, raw: readFileSync(join(dir, name))}))
}

/** Parses the transcript of one session. Returns null when it is missing or over the size cap. */
export function loadSession(index, sessionId, maxBytes = Infinity) {
  if (!sessionId) return null
  const id = sessionId.toLowerCase()
  const claudePath = index.claude.get(id) ?? index.claude.get(sessionId)
  const codexPath = claudePath ? null : index.codex.get(id)
  const path = claudePath ?? codexPath
  if (!path) return null
  if (statSync(path).size > maxBytes) return {skipped: true, hashParts: []}
  const raw = readFileSync(path)
  const hashParts = [`transcript:${claudePath ? 'claude' : 'codex'}:${id}:${sha(raw)}`]
  if (codexPath) return {parsed: parseCodex(raw.toString('utf8')), hashParts}
  const parsed = parseClaude(raw.toString('utf8'))
  for (const sub of readSubagents(path)) {
    parsed.rows.push(...parseClaude(sub.raw.toString('utf8'), {subagent: true}).rows)
    hashParts.push(`transcript:claude-sub:${id}/${sub.name}:${sha(sub.raw)}`)
  }
  parsed.rows.sort((a, b) => a.ts - b.ts)
  return {parsed, hashParts}
}

/** Facts for a whole session, used by the per-ticket token audit. */
export function sessionFacts(sessionId, {home = homedir(), index = indexTranscripts(home)} = {}) {
  const session = loadSession(index, sessionId)
  if (!session?.parsed) return null
  const facts = windowFacts(session.parsed, -Infinity, Infinity)
  return {provider: facts.provider, model: facts.models.primary, models: facts.models.all, effort: facts.efforts.primary, efforts: facts.efforts.all,
    costUsd: costOf(session.parsed)}
}

function costOf(parsed) {
  if (parsed.provider !== 'claude' || !parsed.cost || parsed.cost.unknownModelCost || parsed.cost.total === null) return null
  return round(parsed.cost.total, 6)
}

/** Which attempt ids ran in which session, for audit rows. */
export function sessionAttempts(crew) {
  const {flows} = parseFlows(readFlowInputs(crew))
  const {attempts} = buildAttempts(flows, {since: null, until: null}, {causes: []})
  const bySession = new Map()
  for (const attempt of attempts) {
    if (!attempt.sessionId) continue
    if (!bySession.has(attempt.sessionId)) bySession.set(attempt.sessionId, [])
    bySession.get(attempt.sessionId).push(attempt.attemptId)
  }
  return bySession
}

// A resumed agent makes requests before Crew polls it as running, so its share of a session starts when it was queued.
const sessionStart = row => ms(row.queuedAt ?? row.runningAt) ?? row.startMs

/** Adds transcript facts to attempts. Sessions shared by several attempts are split by attempt start times. */
export function enrichAttempts(attempts, index, {maxBytes = Infinity, also = new Set()} = {}) {
  const bySession = new Map()
  for (const attempt of attempts) {
    if (!attempt.sessionId || attempt.invalidTime) continue
    if (!bySession.has(attempt.sessionId)) bySession.set(attempt.sessionId, [])
    bySession.get(attempt.sessionId).push(attempt)
  }
  const hashParts = []
  const coverage = {skippedLarge: 0}
  for (const [sessionId, group] of [...bySession].sort((a, b) => compare(a[0], b[0]))) {
    if (!group.some(attempt => attempt.inWindow || also.has(attempt))) continue
    const session = loadSession(index, sessionId, maxBytes)
    if (!session) continue
    if (session.skipped) { coverage.skippedLarge++; continue }
    hashParts.push(...session.hashParts)
    const ordered = [...group].sort((a, b) => sessionStart(a) - sessionStart(b) || compare(a.attemptId, b.attemptId))
    const shared = ordered.length > 1
    const sessionCost = costOf(session.parsed)
    ordered.forEach((attempt, i) => {
      const from = i === 0 ? -Infinity : sessionStart(attempt)
      const next = ordered[i + 1]
      const to = next ? sessionStart(next) : Infinity
      const facts = windowFacts(session.parsed, from, to)
      attempt.transcript = true
      attempt.provider = facts.provider
      attempt.model = facts.models.primary
      attempt.models = facts.models.all
      attempt.effort = facts.efforts.primary
      attempt.efforts = facts.efforts.all
      attempt.tokens = facts.tokens && {...facts.tokens, total: facts.tokens.input + facts.tokens.cacheRead + facts.tokens.cacheWrite + facts.tokens.output}
      attempt.toolCalls = facts.toolCalls
      attempt.largestToolOutputBytes = facts.largestToolOutputBytes
      attempt.peakInput = facts.peakInput
      attempt.compactions = facts.compactions
      attempt.costUsd = shared ? null : sessionCost
      attempt.costShared = shared && sessionCost !== null
      attempt.sessionCostUsd = sessionCost
    })
  }
  return {hashParts, ...coverage}
}

// ---------- metrics ----------

const sumTokens = rows => {
  const known = rows.filter(row => row.tokens)
  const total = key => sum(known.map(row => row.tokens[key]))
  return {attempts: known.length, input: total('input'), cacheRead: total('cacheRead'), cacheWrite: total('cacheWrite'), output: total('output'),
    reasoning: total('reasoning'), total: total('total')}
}

function firstPass(rows) {
  const byTicket = new Map()
  // Only the attempt that opened the stage on the ticket counts: a later one in a window is a retry, not a first pass.
  for (const row of rows) if (row.tryIndex === 0 && TERMINAL.has(row.outcome) && !byTicket.has(row.ticket)) byTicket.set(row.ticket, row)
  const firsts = [...byTicket.values()]
  const passed = firsts.filter(row => PASS.has(row.outcome))
  return {firsts, passed: passed.length, n: firsts.length, fpy: firsts.length ? passed.length / firsts.length : null}
}

/** Metric used both for detection and for verifying a trial: value and sample size over a set of attempts. */
export function metricOver(metric, rows, {stage, cause, cap} = {}) {
  const scoped = stage && stage !== 'all' ? rows.filter(row => row.stage === stage) : rows
  if (metric === 'fpy') {
    const {n, fpy} = firstPass(scoped)
    return {value: fpy, n}
  }
  if (metric === 'ownerWaitShare') {
    const waits = scoped.filter(row => row.ownerWaitMin !== null)
    const total = sum(waits.map(row => row.ownerWaitMin))
    const other = sum(scoped.map(row => (row.runMin ?? 0) + (row.queueMin ?? 0)))
    return {value: total + other > 0 ? total / (total + other) : null, n: waits.length}
  }
  if (metric === 'causeRate') {
    const decided = scoped.filter(row => TERMINAL.has(row.outcome))
    return {value: decided.length ? decided.filter(row => row.outcome === 'blocked' && row.blockCause === cause).length / decided.length : null, n: decided.length}
  }
  if (metric === 'cacheWriteShare') {
    const t = sumTokens(scoped)
    const all = t.input + t.cacheRead + t.cacheWrite
    return {value: all > 0 ? t.cacheWrite / all : null, n: t.attempts}
  }
  if (metric === 'overCapShare') {
    const known = scoped.filter(row => row.peakInput !== null && row.peakInput !== undefined)
    return {value: known.length ? known.filter(row => row.peakInput > cap).length / known.length : null, n: known.length}
  }
  throw Error(`Unknown insights metric: ${metric}`)
}

// The zeros of local stages must not stand for the unknown usage of the model stages beside them.
const measures = (rows, key) => rows.every(row => row.provider === 'local') ||
  rows.some(row => row.provider !== 'local' && row[key] !== null && row[key] !== undefined)

// Total tokens the stage took on each ticket, over the tickets whose usage is known.
function tokensPerTicket(rows) {
  const byTicket = new Map()
  for (const row of rows) byTicket.set(row.ticket, [...byTicket.get(row.ticket) ?? [], row])
  const totals = [...byTicket.values()].filter(mine => measures(mine, 'tokens')).map(mine => sumTokens(mine).total)
  return {n: totals.length, mean: round(mean(totals), 2), median: round(median(totals), 2)}
}

function stageMetrics(rows, rules) {
  const cap = rules.detectors['peak-input-over-cap']?.capTokens ?? 200000
  const stages = {}
  for (const stage of [...new Set(rows.map(row => row.stage))].sort()) {
    const mine = rows.filter(row => row.stage === stage)
    const outcomes = {}
    for (const row of mine) bump(outcomes, row.outcome)
    const fp = firstPass(mine)
    const waits = mine.filter(row => row.ownerWaitMin !== null).map(row => row.ownerWaitMin)
    const wait = metricOver('ownerWaitShare', mine)
    const tokens = sumTokens(mine)
    const peaks = mine.filter(row => Number.isFinite(row.peakInput)).map(row => row.peakInput)
    const costs = mine.filter(row => row.costUsd !== null && row.costUsd !== undefined).map(row => row.costUsd)
    const tickets = new Set(mine.map(row => row.ticket))
    stages[stage] = {
      attempts: mine.length, tickets: tickets.size, outcomes,
      firstPass: {tickets: fp.n, passed: fp.passed, fpy: round(fp.fpy)},
      reattempts: mine.length - tickets.size, operatorRetries: sum(mine.map(row => row.retries)),
      ownerWait: {n: waits.length, meanMin: round(mean(waits), 2), medianMin: round(median(waits), 2), maxMin: round(waits.length ? Math.max(...waits) : null, 2),
        totalMin: round(sum(waits), 2), share: round(wait.value)},
      runMeanMin: round(mean(mine.filter(row => row.runMin !== null).map(row => row.runMin)), 2),
      queueMeanMin: round(mean(mine.filter(row => row.queueMin !== null).map(row => row.queueMin)), 2),
      localAttempts: mine.filter(row => row.provider === 'local').length, tokensPerTicket: tokensPerTicket(mine),
      tokens, cacheWriteShare: round(metricOver('cacheWriteShare', mine).value),
      peakInput: {n: peaks.length, p50: percentile(peaks, 0.5), p90: percentile(peaks, 0.9), max: peaks.length ? Math.max(...peaks) : null,
        overCap: peaks.filter(value => value > cap).length, cap},
      costUsd: {n: costs.length, total: round(sum(costs), 6)},
    }
  }
  return stages
}

function ticketMetrics(rows, delivered) {
  const tickets = {}
  for (const ticket of [...new Set(rows.map(row => row.ticket))].sort()) {
    const mine = rows.filter(row => row.ticket === ticket)
    const sessions = new Map()
    for (const row of mine) if (row.sessionId && row.sessionCostUsd !== null && row.sessionCostUsd !== undefined) sessions.set(row.sessionId, row.sessionCostUsd)
    const causes = {}
    for (const row of mine) if (row.outcome === 'blocked') bump(causes, row.blockCause)
    tickets[ticket] = {
      delivered: delivered.has(ticket), attempts: mine.length, returns: Math.max(0, ...mine.map(row => row.returnIndex)),
      stages: [...new Set(mine.map(row => row.stage))].sort(),
      models: [...new Set(mine.flatMap(row => row.models ?? []))].sort(), efforts: [...new Set(mine.flatMap(row => row.efforts ?? []))].sort(),
      providers: [...new Set(mine.map(row => row.provider).filter(Boolean))].sort(),
      tokens: sumTokens(measures(mine, 'tokens') ? mine : []),
      costUsd: sessions.size && measures(mine, 'sessionCostUsd') ? round(sum([...sessions.values()]), 6) : null, blockCauses: causes,
    }
  }
  return tickets
}

function causeSection(rows, flowInfo, window, rules) {
  const inWindow = info => {
    const at = ms(info.lastAt)
    return at !== null && (!window.since || at >= Date.parse(window.since)) && (!window.until || at < Date.parse(window.until))
  }
  const flows = {}, unclassified = []
  for (const info of flowInfo.filter(f => f.status === 'blocked' && inWindow(f))) {
    const text = `${info.handoff ?? ''} || ${info.reason ?? ''}`
    const cause = classify(text, rules)
    bump(flows, cause)
    if (cause === 'unclassified') unclassified.push({ticket: info.ticket, flow: info.file, sha256: sha(text.toLowerCase())})
  }
  const attempts = {}
  for (const row of rows) if (row.outcome === 'blocked') bump(attempts, row.blockCause)
  unclassified.sort((a, b) => compare(a.flow, b.flow))
  return {flows, attempts, unclassified}
}

// ---------- detectors ----------

const titles = {
  'fpy-low': stage => `Low first-pass yield in ${stage}`,
  'owner-wait-share': stage => `Owner wait dominates ${stage}`,
  'block-cause-dominant': (stage, cause) => `Dominant block cause in ${stage}: ${cause}`,
  'cache-write-high': stage => `High cache-write share in ${stage}`,
  'peak-input-over-cap': stage => `Peak input over the cap in ${stage}`,
  'ticket-token-outlier': (stage, ticket) => `Token outlier: ${ticket}`,
  'telemetry-gap': () => 'Transcript telemetry coverage is low',
}
const actions = {
  'fpy-low': 'Review the failing first attempts, add the missing check to the stage instruction or the preceding stage, and compare first-pass yield on the next tickets.',
  'owner-wait-share': 'Move the decision that blocks this stage earlier, pre-authorize the recurring action, or notify the owner when the attempt blocks.',
  'block-cause-dominant': 'Fix the cause at its source (instruction, tool or authorization) instead of retrying; verify the cause rate drops on new attempts.',
  'cache-write-high': 'Stabilize the prompt prefix (no timestamps or reordered context at the start) so more input is read from cache.',
  'peak-input-over-cap': 'Bound large tool outputs (ranges, filters, summaries) and split the work before the context grows past the cap.',
  'ticket-token-outlier': 'Inspect this ticket attempts for repeated reads, oversized tool outputs and avoidable returns.',
  'telemetry-gap': 'Make sure sessions record the sessionId in the flow and that native transcripts are retained for the analyzed window.',
}
const residueAction = 'Label these blocked handoffs by hand, add a rule for each pattern to insights-rules.json and bump its version; until then the cause is unknown.'
const relGap = (value, threshold) => threshold ? Math.min(1, Math.abs(value - threshold) / threshold) : 0

function pointers(rows, limit) {
  return rows.slice(0, limit).map(row => ({attemptId: row.attemptId, file: row.source.file, index: row.source.index, sessionId: row.sessionId, ticket: row.ticket}))
}

export function detect({rows, stages, tickets, coverage, causes}, rules) {
  const out = []
  const limit = rules.limits.evidencePerRecommendation
  const add = (detector, stage, cause, value, threshold, n, evidenceRows, extra = {}) => {
    const config = rules.detectors[detector]
    const score = round(config.weight * relGap(value, threshold) * Math.log2(n + 1), 3)
    const success = config.lifecycle && config.success ? {...config.success} : null
    const residue = detector === 'block-cause-dominant' && cause === 'unclassified'
    out.push({id: `${detector}/${stage}/${cause ?? 'none'}`, detector, stage, cause: cause ?? null, title: titles[detector](stage, cause),
      action: residue ? residueAction : actions[detector],
      value: round(value), threshold: round(threshold), n, score, lifecycle: Boolean(config.lifecycle), success, evidence: pointers(evidenceRows, limit),
      tickets: [...new Set(evidenceRows.map(row => row.ticket))].sort().slice(0, 8), ...extra})
  }
  const on = detector => rules.detectors[detector]?.enabled
  for (const [stage, data] of Object.entries(stages)) {
    const mine = rows.filter(row => row.stage === stage)
    if (on('fpy-low') && data.firstPass.fpy !== null && data.firstPass.tickets >= rules.detectors['fpy-low'].minN && data.firstPass.fpy < rules.detectors['fpy-low'].threshold) {
      const failing = firstPass(mine).firsts.filter(row => !PASS.has(row.outcome))
      add('fpy-low', stage, null, data.firstPass.fpy, rules.detectors['fpy-low'].threshold, data.firstPass.tickets, failing)
    }
    const waitConfig = rules.detectors['owner-wait-share']
    if (on('owner-wait-share') && data.ownerWait.share !== null && data.ownerWait.n >= waitConfig.minN && data.ownerWait.share > waitConfig.threshold) {
      add('owner-wait-share', stage, null, data.ownerWait.share, waitConfig.threshold, data.ownerWait.n, mine.filter(row => row.ownerWaitMin !== null).sort((a, b) => b.ownerWaitMin - a.ownerWaitMin))
    }
    const cacheConfig = rules.detectors['cache-write-high']
    if (on('cache-write-high') && data.cacheWriteShare !== null && data.tokens.attempts >= cacheConfig.minN && data.cacheWriteShare > cacheConfig.threshold) {
      add('cache-write-high', stage, null, data.cacheWriteShare, cacheConfig.threshold, data.tokens.attempts,
        mine.filter(row => row.tokens).sort((a, b) => b.tokens.cacheWrite - a.tokens.cacheWrite))
    }
    const peakConfig = rules.detectors['peak-input-over-cap']
    const share = data.peakInput.n ? data.peakInput.overCap / data.peakInput.n : null
    if (on('peak-input-over-cap') && share !== null && data.peakInput.n >= peakConfig.minN && share > peakConfig.threshold) {
      add('peak-input-over-cap', stage, null, share, peakConfig.threshold, data.peakInput.n, mine.filter(row => row.peakInput > peakConfig.capTokens).sort((a, b) => b.peakInput - a.peakInput), {cap: peakConfig.capTokens})
    }
  }
  const causeConfig = rules.detectors['block-cause-dominant']
  const blocked = rows.filter(row => row.outcome === 'blocked')
  if (on('block-cause-dominant') && blocked.length >= causeConfig.minN) {
    for (const cause of Object.keys(causes.attempts).sort()) {
      const mine = blocked.filter(row => row.blockCause === cause)
      const shareOfBlocked = mine.length / blocked.length
      if (mine.length < causeConfig.minN || shareOfBlocked <= causeConfig.threshold) continue
      const byStage = {}
      for (const row of mine) bump(byStage, row.stage)
      const stage = topKey(byStage)
      const rate = metricOver('causeRate', rows.filter(row => row.stage === stage), {cause}).value
      add('block-cause-dominant', stage, cause, shareOfBlocked, causeConfig.threshold, mine.length, mine, {stageRate: round(rate), blockedAttempts: blocked.length})
    }
  }
  const outlier = rules.detectors['ticket-token-outlier']
  const measured = Object.entries(tickets).filter(([, t]) => t.tokens.attempts > 0)
  if (on('ticket-token-outlier') && measured.length >= outlier.minTickets) {
    const mid = median(measured.map(([, t]) => t.tokens.total))
    for (const [ticket, data] of measured) {
      if (mid > 0 && data.tokens.total > outlier.ratio * mid) {
        add('ticket-token-outlier', 'all', ticket, data.tokens.total / mid, outlier.ratio, data.attempts, rows.filter(row => row.ticket === ticket && row.tokens).sort((a, b) => b.tokens.total - a.tokens.total),
          {medianTokens: mid, tokens: data.tokens.total})
      }
    }
  }
  const gap = rules.detectors['telemetry-gap']
  const modeled = rows.filter(row => row.provider !== 'local')
  if (on('telemetry-gap') && modeled.length >= gap.minN) {
    const worst = Math.min(coverage.transcriptRate, coverage.modelRate, coverage.effortRate)
    if (worst < gap.threshold) add('telemetry-gap', 'all', null, worst, gap.threshold, modeled.length, modeled.filter(row => !row.transcript))
  }
  return out.sort((a, b) => b.score - a.score || compare(a.id, b.id)).map((rec, i) => ({rank: i + 1, ...rec}))
}

// ---------- assembly ----------

const compact = (row, sharedCost) => {
  const {startMs, inWindow, invalidTime, sessionCostUsd, afterWriting, verdict, ...rest} = row
  return {...rest, ...(sharedCost && row.costShared ? {sessionCostUsd} : {}),
    runMin: round(row.runMin, 2), queueMin: round(row.queueMin, 2), ownerWaitMin: round(row.ownerWaitMin, 2)}
}

/** Pure assembly: flows, transcripts index, rules and window in, insights object out. */
export function buildInsights({files, index = null, rules, window = {since: null, until: null}, sharedCost = false, runs = []}) {
  const {flows, unreadable} = parseFlows(files)
  const {attempts: all, flowInfo, delivered} = buildAttempts(flows, window, rules)
  const buildParts = attachBuilds(all, runs)
  const rounds = findRounds(all).filter(item => item.rows[0].inWindow)
  const enrichment = index ? enrichAttempts(all, index, {maxBytes: rules.limits.maxTranscriptBytes, also: new Set(rounds.flatMap(item => item.rows))}) : {hashParts: [], skippedLarge: 0}
  const rows = all.filter(row => row.inWindow)
  const withSession = rows.filter(row => row.sessionId)
  // Local stages have no transcript, model or effort to record, so they are not part of these rates.
  const modeled = rows.filter(row => row.provider !== 'local')
  const rate = key => modeled.length ? modeled.filter(row => row[key]).length / modeled.length : 1
  const coverage = {
    attempts: rows.length, withSessionId: withSession.length, withTranscript: rows.filter(row => row.transcript).length,
    withModel: modeled.filter(row => row.model).length, withEffort: rows.filter(row => row.effort).length, invalidTimestamps: all.filter(row => row.invalidTime).length, skippedLargeSessions: enrichment.skippedLarge,
    transcriptRate: rate('transcript'), modelRate: rate('model'), effortRate: rate('effort'),
    byProvider: {},
  }
  for (const row of rows) bump(coverage.byProvider, row.provider ?? 'none')
  const stages = stageMetrics(rows, rules)
  const tickets = ticketMetrics(rows, delivered)
  const causes = causeSection(rows, flowInfo, window, rules)
  const deliveredTickets = Object.entries(tickets).filter(([, t]) => t.delivered)
  const measured = deliveredTickets.filter(([, t]) => t.tokens.attempts > 0).map(([, t]) => t.tokens.total)
  const costed = deliveredTickets.filter(([, t]) => t.costUsd !== null).map(([, t]) => t.costUsd)
  const recommendations = detect({rows, stages, tickets, coverage, causes}, rules)
  const inputHash = sha([...files.map(file => `flow:${file.path}:${sha(file.raw)}`), ...enrichment.hashParts, ...buildParts].sort().join('\n'))
  const observed = rows.map(row => row.queuedAt ?? row.endedAt).filter(Boolean).sort()
  const round4 = value => round(value)
  for (const key of ['transcriptRate', 'modelRate', 'effortRate']) coverage[key] = round4(coverage[key])
  const drift = baseDrift(all)
  return {
    ...(drift ? {baseDrift: drift} : {}),
    ...(rounds.length ? {reviewRounds: roundMetrics(rounds)} : {}),
    schema, rulesVersion: rules.version, inputHash, window: {...window, observedFirst: observed[0] ?? null, observedLast: observed.at(-1) ?? null},
    counts: {flowFiles: files.length, unreadableFlowFiles: unreadable, tickets: Object.keys(tickets).length, deliveredTickets: deliveredTickets.length, attempts: rows.length,
      blockedFlows: Object.values(causes.flows).reduce((total, value) => total + value, 0)},
    coverage, stages, tickets, blockCauses: causes,
    perDeliveredTicket: {tickets: deliveredTickets.length, withTokens: measured.length, meanTokens: round(mean(measured), 0), medianTokens: median(measured), p90Tokens: percentile(measured, 0.9),
      withCost: costed.length, meanCostUsd: round(mean(costed), 6), totalCostUsd: round(sum(costed), 6)},
    recommendations, attempts: rows.map(row => compact(row, sharedCost)),
  }
}

/** `sharedCost` adds to each attempt of a shared session the cost of the whole session, which the cost view places. */
export function computeInsights(crew, {home = homedir(), since = null, until = null, rulesFile, transcripts = true, sharedCost = false} = {}) {
  const rules = loadRules(rulesFile)
  const window = parseWindow({since, until})
  const runs = lines(readStateFile(join(crew, 'sessions', runCwdFile), {optional: true}) ?? '')
  return buildInsights({files: readFlowInputs(crew), index: transcripts ? indexTranscripts(home) : null, rules, window, sharedCost, runs})
}

/** Every session id any flow of the project used, archived flows included. */
export function flowSessionIds(crew) {
  const {flows} = parseFlows(readFlowInputs(crew))
  return [...new Set(flows.flatMap(({doc}) => doc.timeline.map(event => event?.sessionId).filter(id => typeof id === 'string')))]
}

/** Cheap change detector for background loops: flow contents plus the size and mtime of the transcripts they reference. */
export function fingerprint(crew, {home = homedir(), rulesFile} = {}) {
  const files = readFlowInputs(crew)
  const index = indexTranscripts(home)
  const parts = [`rules:${loadRules(rulesFile).hash}`, ...files.map(file => `flow:${file.path}:${sha(file.raw)}`)]
  const {flows} = parseFlows(files)
  const ids = new Set()
  for (const {doc} of flows) for (const event of doc.timeline) if (event?.sessionId) ids.add(event.sessionId)
  for (const id of [...ids].sort()) {
    const path = index.claude.get(id.toLowerCase()) ?? index.claude.get(id) ?? index.codex.get(id.toLowerCase())
    if (!path) continue
    try { const stat = statSync(path); parts.push(`transcript:${id}:${stat.size}:${Math.round(stat.mtimeMs)}`) } catch { /* The file may rotate. */ }
  }
  return sha(parts.join('\n'))
}

// ---------- per-ticket fact sheet ----------

export function ticketFactSheet(insights, ticket) {
  const data = insights.tickets[ticket]
  if (!data) return null
  const attempts = insights.attempts.filter(row => row.ticket === ticket)
  const related = insights.recommendations.filter(rec => rec.tickets.includes(ticket) || rec.cause === ticket)
  return {
    schema, ticket, rulesVersion: insights.rulesVersion, inputHash: insights.inputHash, window: insights.window,
    summary: data,
    attempts: attempts.map(row => ({attemptId: row.attemptId, build: row.build, stage: row.stage, agent: row.agent, outcome: row.outcome, tryIndex: row.tryIndex, returnIndex: row.returnIndex,
      queuedAt: row.queuedAt, runningAt: row.runningAt, endedAt: row.endedAt, ownerWaitMin: row.ownerWaitMin, blockCause: row.blockCause ?? null,
      provider: row.provider ?? null, model: row.model ?? null, effort: row.effort ?? null, tokens: row.tokens ?? null, costUsd: row.costUsd ?? null,
      peakInput: row.peakInput ?? null, toolCalls: row.toolCalls ?? null, largestToolOutputBytes: row.largestToolOutputBytes ?? null, sessionId: row.sessionId, source: row.source})),
    recommendations: related,
  }
}

// ---------- output ----------

const pct = value => value === null || value === undefined ? 'n/a' : `${round(value * 100, 1)}%`
const num = value => value === null || value === undefined ? 'n/a' : String(value)

export function renderMarkdown(insights) {
  const lines = [`# Crew usage insights`, '',
    `Rules ${insights.rulesVersion} · input ${insights.inputHash.slice(0, 16)} · window ${insights.window.since ?? 'start'} to ${insights.window.until ?? 'end'}`, '',
    `Tickets ${insights.counts.tickets} (delivered ${insights.counts.deliveredTickets}) · attempts ${insights.counts.attempts} · blocked flows ${insights.counts.blockedFlows}`, '',
    `Telemetry: transcript ${pct(insights.coverage.transcriptRate)}, model ${pct(insights.coverage.modelRate)}, effort ${pct(insights.coverage.effortRate)}`, '',
    '## Stages', '', '| Stage | Attempts | First-pass yield | Owner wait mean (min) | Wait share | Tokens | Cache-write share | Peak p50 | Peak p90 | Peak max | Over cap | Local | Tokens per ticket |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|']
  for (const [stage, s] of Object.entries(insights.stages)) {
    lines.push(`| ${stage} | ${s.attempts} | ${pct(s.firstPass.fpy)} (${s.firstPass.passed}/${s.firstPass.tickets}) | ${num(s.ownerWait.meanMin)} | ${pct(s.ownerWait.share)} | ${s.tokens.total} | ${pct(s.cacheWriteShare)} | ${num(s.peakInput.p50)} | ${num(s.peakInput.p90)} | ${num(s.peakInput.max)} | ${s.peakInput.overCap}/${s.peakInput.n} over ${s.peakInput.cap} | ${s.localAttempts}/${s.attempts} | ${num(s.tokensPerTicket.median)} (${s.tokensPerTicket.n}/${s.tickets}) |`)
  }
  const drift = insights.baseDrift
  if (drift) lines.push('', '## Base drift', '', `Re-runs after the writing stage ${drift.reruns}: only the base ${drift.baseOnly}, base and work ${drift.mixed}, without data ${drift.withoutData} · refreshes before review ${drift.refreshes}`)
  if (insights.reviewRounds) {
    lines.push('', '## Review rounds', '', '| Stage | Build | Session | Rounds | Tickets | Measured | Cache write mean | Cache write median | Cache read mean |', '|---|---|---|---|---|---|---|---|---|')
    for (const g of insights.reviewRounds) {
      lines.push(`| ${g.stage} | ${g.build} | ${g.continued ? 'continued' : 'new'} | ${g.rounds} | ${g.tickets} | ${g.measured} | ${num(g.cacheWrite.mean)} | ${num(g.cacheWrite.median)} | ${num(g.cacheReadMean)} |`)
    }
  }
  lines.push('', '## Block causes', '','| Cause | Flows | Attempts |', '|---|---|---|')
  const causes = [...new Set([...Object.keys(insights.blockCauses.flows), ...Object.keys(insights.blockCauses.attempts)])].sort()
  for (const cause of causes) lines.push(`| ${cause} | ${insights.blockCauses.flows[cause] ?? 0} | ${insights.blockCauses.attempts[cause] ?? 0} |`)
  lines.push('', `Unclassified flows: ${insights.blockCauses.unclassified.length}`, '', '## Recommendations', '')
  if (!insights.recommendations.length) lines.push('None.')
  for (const rec of insights.recommendations) {
    lines.push(`${rec.rank}. **${rec.title}** (score ${rec.score}, value ${rec.value} vs ${rec.threshold}, n=${rec.n})`, `   ${rec.action}`,
      `   Evidence: ${rec.evidence.map(e => `${e.file}#${e.index}${e.sessionId ? ' session ' + e.sessionId.slice(0, 8) : ''}`).join(', ') || 'none'}`)
  }
  return lines.join('\n') + '\n'
}

const atomic = (file, text) => { const next = `${file}.${process.pid}`; writeFileSync(next, text, {mode: 0o600}); renameSync(next, file) }

export function writeInsights(dir, insights) {
  mkdirSync(dir, {recursive: true, mode: 0o700})
  atomic(join(dir, 'insights.json'), stringify(insights))
  atomic(join(dir, 'insights.md'), renderMarkdown(insights))
}

const refreshInterval = 10 * 60000
const stored = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

/**
 * Recomputes the stored report only when its inputs changed, and at most every ten minutes. It never throws for a
 * failed computation: the error is kept in insights-error.json, handed to onError and the previous report returned.
 */
export function refreshInsights(crew, {home = homedir(), onError} = {}) {
  const dir = join(crew, 'optimization')
  const stateFile = join(dir, 'insights-state.json')
  const reportFile = join(dir, 'insights.json')
  const save = (file, value) => atomic(file, JSON.stringify(value, null, 2) + '\n')
  try {
    mkdirSync(dir, {recursive: true, mode: 0o700})
    const prior = stored(stateFile)
    const report = stored(reportFile)
    const current = fingerprint(crew, {home})
    if (report && prior?.fingerprint === current) return report
    if (report && prior && Date.now() - prior.computedAt < refreshInterval) return report
    const started = Date.now()
    const insights = computeInsights(crew, {home})
    const same = report && report.inputHash === insights.inputHash && report.rulesVersion === insights.rulesVersion
    if (!same) writeInsights(dir, insights)
    save(stateFile, {fingerprint: current, inputHash: insights.inputHash, computedAt: started, durationMs: Date.now() - started})
    return same ? report : insights
  } catch (error) {
    onError?.(error)
    save(join(dir, 'insights-error.json'), {error: String(error.message ?? error).slice(0, 300)})
    return stored(reportFile)
  }
}

export function renderTicketText(sheet) {
  const s = sheet.summary
  const lines = [`# ${sheet.ticket}`, '', `Delivered: ${s.delivered} · attempts ${s.attempts} · returns ${s.returns} · stages ${s.stages.join(', ')}`,
    `Providers ${s.providers.join(', ') || 'n/a'} · models ${s.models.join(', ') || 'n/a'} · efforts ${s.efforts.join(', ') || 'n/a'}`,
    `Tokens ${s.tokens.total} (input ${s.tokens.input}, cache read ${s.tokens.cacheRead}, cache write ${s.tokens.cacheWrite}, output ${s.tokens.output}) · cost ${s.costUsd ?? 'n/a'}`,
    `Block causes: ${Object.entries(s.blockCauses).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`, '', '## Attempts', '']
  for (const a of sheet.attempts) lines.push(`- ${a.stage} #${a.tryIndex} ${a.outcome} ${a.model ?? ''} ${a.effort ?? ''} tokens=${a.tokens?.total ?? 'n/a'} peak=${a.peakInput ?? 'n/a'} wait=${a.ownerWaitMin ?? 'n/a'} ${a.blockCause ?? ''} (${a.source.file}#${a.source.index})`)
  lines.push('', '## Recommendations', '')
  for (const rec of sheet.recommendations) lines.push(`- ${rec.title}: ${rec.action}`)
  return lines.join('\n') + '\n'
}

// ---------- command line ----------

const usage = 'Usage: crew insights [--since ISO] [--until ISO] [--ticket ETP-n] [--json] [--out DIR] [--home DIR] [--no-write]'

export function parseInsightsArgs(args) {
  const parsed = {json: false, write: true, since: null, until: null, ticket: null, out: null, home: null}
  const rest = [...args]
  while (rest.length) {
    const name = rest.shift()
    if (name === '--json') parsed.json = true
    else if (name === '--no-write') parsed.write = false
    else if (['--since', '--until', '--ticket', '--out', '--home'].includes(name)) {
      const value = rest.shift()
      if (!value || value.startsWith('--')) throw Error(`Expected a value after ${name}`)
      parsed[name.slice(2)] = value
    } else throw Error(`Unknown option: ${name}\n${usage}`)
  }
  if (parsed.ticket && !/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(parsed.ticket)) throw Error('--ticket expects a ticket key such as ETP-123')
  return parsed
}

/** `crew insights`: computes, optionally writes, and prints. A filtered run never overwrites the canonical report unless --out is given. */
export function insightsCli(stateRoot, args, {print = line => process.stdout.write(line)} = {}) {
  const options = parseInsightsArgs(args)
  const crew = join(stateRoot, '.crew')
  const insights = computeInsights(crew, {home: options.home ?? homedir(), since: options.since, until: options.until})
  const filtered = Boolean(options.since || options.until || options.ticket)
  if (options.write && (options.out || !filtered)) writeInsights(options.out ?? join(crew, 'optimization'), insights)
  if (options.ticket) {
    const sheet = ticketFactSheet(insights, options.ticket)
    if (!sheet) throw Error(`No attempts for ${options.ticket} in this window`)
    print(options.json ? stringify(sheet) : renderTicketText(sheet))
  } else print(options.json ? stringify(insights) : renderMarkdown(insights))
  return 0
}
