// Read-only diagnosis of one development session of an Etendo ticket (MCP tool crew_read_session) and the
// per-session lastState / lastError shown by crew_status.
//
// Authority. A session is readable only for an explicit ticket (ETP-n) and a full session UUID, and only when Crew's own
// records tie that UUID to that ticket: the operator registry, the launch record, a run binding or the correlation
// history, or a native transcript whose recorded directory lies in that ticket's worktree folder. Browser/page state is
// never consulted. A UUID that also belongs to another ticket (or to an operator conversation) is refused, and so is a
// transcript recorded outside this workspace. Nothing here writes, signals or creates anything.
import { baseRunLabel } from './run-label.mjs'
import { visibleRequest } from '../tools/project-goal.mjs'
import { constants } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

import { readHeartbeats } from '../tools/run-liveness.mjs'
import { chatSessions, readLaunchRecord, readRegistry, ticketPattern, uuidPattern } from './operator.mjs'
import { sessionPlacement } from './placement.mjs'
import { processIdentity, processesForSession, sameProcess } from './processes.mjs'
import { bounded } from './redact.mjs'
import { contentText, endCall, startCall } from './tools.mjs'
import { ticketFactoryRequests } from './factory-state.mjs'
import { codexConversations } from './transcripts.mjs'
import {fallback} from './log-once.mjs'

export const defaultTail = 20
export const maxTail = 50
export const maxResultChars = 30000
const messageChars = 2000
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const logTail = 4 * 1024 * 1024
const transcriptTail = 6 * 1024 * 1024
const transcriptHead = 256 * 1024
const statusTail = 512 * 1024
const rowPattern = /^(\S+) {2}(\S+) {2}(\S+) {2}(\S+) {2}(.*)$/
const signals = {129:'SIGHUP', 130:'SIGINT', 143:'SIGTERM'}
const refuse = (message, code) => Object.assign(Error(message), {code})
const within = (root, path) => { const rel = relative(root, path); return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) }

/** Regular file, no symlink, bounded read. Returns null when it is missing or unsafe. */
async function readBounded(path, {tail = logTail, head = 0} = {}) {
  let file
  try {
    file = await open(path, readFlags)
    const stat = await file.stat()
    if (!stat.isFile()) return null
    const size = Math.min(stat.size, tail)
    const buffer = Buffer.alloc(size)
    const {bytesRead} = await file.read(buffer, 0, size, stat.size - size)
    let first = ''
    if (head && stat.size > size) {
      const front = Buffer.alloc(Math.min(head, stat.size))
      const read = await file.read(front, 0, front.length, 0)
      first = front.subarray(0, read.bytesRead).toString('utf8')
    }
    let text = buffer.subarray(0, bytesRead).toString('utf8')
    const cut = stat.size > size
    if (cut) text = text.slice(text.indexOf('\n') + 1)
    return {text, head:first, cut, size:stat.size}
  } catch { return null } finally { await file?.close() }
}

const json = async (path, limit = 4 * 1024 * 1024) => { try { return JSON.parse((await readBounded(path, {tail:limit}))?.text ?? '') } catch { return null } }

// --- Run history from Crew's own log ------------------------------------------------------------------------------

/** Runs wrapped by `crew run` for a ticket, from its append-only session log: one entry per execution id. */
export async function ticketRuns(state, ticket) {
  const log = await readBounded(join(state, 'sessions', ticket + '.log'))
  const runs = new Map()
  for (const line of (log?.text ?? '').split('\n')) {
    const parts = rowPattern.exec(line)
    if (!parts) continue
    const [, time, session, identity, action, detail] = parts
    const execution = /^(START|END|FAIL)\b.* execution=([a-f0-9-]{36})$/.exec(detail)
    if (session !== ticket || !identity.startsWith('requested_by=') || !execution) continue
    const run = runs.get(execution[2]) ?? {executionId:execution[2], agent:identity.slice(13), label:action, model:/ model=(\S+)/.exec(detail)?.[1] ?? null, start:null, end:null, exit:null, closed:null}
    if (run.agent !== identity.slice(13) || run.label !== action || (!run.start && execution[1] !== 'START')) continue
    if (execution[1] === 'START') run.start = time
    else {
      run.end = time
      run.closed = execution[1]
      run.exit = Number(/\bexit=(\d+)/.exec(detail)?.[1] ?? NaN)
      if (!Number.isInteger(run.exit)) run.exit = null
    }
    runs.set(run.executionId, run)
  }
  const list = [...runs.values()].filter(run => run.start).sort((a, b) => a.start.localeCompare(b.start))
  // The heartbeat file is named after (execution, start time, session, agent, action), exactly as `crew run` derived it.
  const events = list.map(run => ({executionId:run.executionId, time:run.start, session:ticket, agent:run.agent, action:run.label, text:'START '}))
    .concat(list.filter(run => run.closed).map(run => ({executionId:run.executionId, time:run.end, session:ticket, agent:run.agent, action:run.label, text:run.closed + ' ' })))
  await readHeartbeats(state, events).catch(fallback('run heartbeats'))
  for (const run of list) {
    const beat = events.find(event => event.executionId === run.executionId && event.text === 'START ')
    run.live = Boolean(beat?.live)
    run.lastActivity = beat?.lastActivity ?? null
  }
  return {runs:list, partial:Boolean(log?.cut), logFound:Boolean(log)}
}

/** Session id a run belongs to: an explicit binding first, then the unique known session with the label's 8-hex prefix. */
export async function bindRuns(state, ticket, runs, knownIds) {
  const history = (await json(join(state, 'optimization', 'correlation.json')))?.links ?? {}
  const bound = new Map()
  for (const run of runs) {
    let id = null
    const hex = /\.run-([a-f0-9]{32})$/.exec(run.label)?.[1]
    if (hex) {
      const record = await json(join(state, 'optimization', 'launches', hex + '.json'), 65536)
      if (record?.session === ticket && uuidPattern.test(record.conversationId ?? '')) id = record.conversationId
    }
    id ??= history[[run.start, ticket, run.agent, run.label].join('|')] ?? null
    if (!uuidPattern.test(id ?? '')) {
      const prefix = /^claude-([0-9a-f]{8})$/.exec(baseRunLabel(run.label))?.[1]
      const candidates = prefix ? knownIds.filter(known => known.startsWith(prefix)) : []
      id = candidates.length === 1 ? candidates[0] : null
    }
    if (id) bound.set(run.executionId, id)
  }
  return bound
}

/** What one run ended as. Signals and vanished processes are kept apart from plain non-zero exits. */
export function runOutcome(run, {processAlive = false} = {}) {
  if (run.closed) {
    if (run.exit === 0) return {state:'completed', exitCode:0, cause:null}
    if (signals[run.exit]) return {state:'interrupted', exitCode:run.exit, cause:`signal ${signals[run.exit]} (exit ${run.exit}); the wrapper was asked to stop, the log does not record by whom`}
    if (run.exit === 137) return {state:'interrupted', exitCode:137, cause:'exit 137 (SIGKILL by convention); the sender is not recorded'}
    return {state:'failed', exitCode:run.exit, cause:run.exit === null ? 'FAIL without an exit code' : `exit ${run.exit}`}
  }
  if (run.live) return {state:'running', exitCode:null, cause:'heartbeat is fresh'}
  if (processAlive) return {state:'running', exitCode:null, cause:'the launched process is still alive'}
  return {state:'interrupted', exitCode:null,
    cause:'no END/FAIL was recorded and no live process or heartbeat was found (the run vanished: wrapper killed, crash, or a host/service restart; the log does not say which)'}
}

const alivePid = async record => Boolean(record?.pid && sameProcess(record, await processIdentity(record.pid)))

/** First line of a launch output file's tail that looks informative, redacted. */
async function outputTail(state, ticket, id, size) {
  if (!ticketPattern.test(ticket) || !uuidPattern.test(id)) return null
  const file = await readBounded(join(state, 'operator-chat', `${ticket}-${id}.log`), {tail:16 * 1024})
  const text = file?.text.trimEnd()
  return text ? bounded(text, size) : null
}

/** lastState / lastError for a ticket's sessions in one pass over the log (no transcripts, no process scans). */
export async function diagnoseSessions({state, ticket, ids, workspace, claudeRoot, trusted = []}) {
  const {runs} = await ticketRuns(state, ticket)
  const bound = await bindRuns(state, ticket, runs, ids)
  const result = {}
  for (const id of ids) {
    const mine = runs.filter(run => bound.get(run.executionId) === id)
    const final = mine.at(-1)
    if (!final) { result[id] = {lastState:'unknown', lastError:null}; continue }
    const outcome = runOutcome(final, {processAlive:!final.closed && !final.live && await alivePid(await readLaunchRecord(state, ticket, id))})
    let lastError = null
    if (outcome.state === 'failed' || outcome.state === 'interrupted') {
      const tail = (await outputTail(state, ticket, id, 600))?.split('\n').map(line => line.trim()).filter(Boolean).at(-1)
      lastError = bounded(`${outcome.state} at ${final.end ?? final.start} (run ${final.executionId.slice(0, 8)}): ${outcome.cause}${tail ? ' | ' + tail : ''}`.replace(/\s+/g, ' '), 300)
    }
    // A finished run may still have hit a permission/tool error. Only sessions the registry vouches for are read, through the
    // same authorization as crew_read_session, and only the recent bounded tail of their transcript; ids that came from page state are not.
    if (!lastError && workspace && trusted.includes(id)) {
      const auth = await authorizeSession({workspace, state, ticket, sessionId:id, claudeRoot}).catch(() => null)
      const parsed = auth?.transcript ? await readTranscript({path:auth.transcript.path, sessionId:id, workspace, tail:statusTail}) : null
      const known = parsed?.errors.at(-1)
      if (known) lastError = bounded(`${known.source} at ${known.time}: ${known.message}`.replace(/\s+/g, ' '), 300)
    }
    result[id] = {lastState:outcome.state, lastError}
  }
  return result
}

// --- Authorization ------------------------------------------------------------------------------------------------

async function foreignAndOwnEvidence({state, ticket, sessionId, registry}) {
  const own = new Set(), other = new Set()
  const note = (at, source) => { if (at === ticket) own.add(source); else if (ticketPattern.test(at ?? '')) other.add(at) }
  for (const [at, entry] of Object.entries(registry)) {
    if (!ticketPattern.test(at)) continue
    if (entry?.dev?.includes(sessionId)) note(at, 'registry')
    if (entry?.chat?.includes(sessionId)) other.add('operator-chat')
    if (entry?.moved?.[sessionId]) note(at, 'relocation')
  }
  for (const name of await readdir(join(state, 'operator-chat', 'launches')).catch(() => [])) {
    const match = /^(ETP-\d+)-([0-9a-f-]{36})\.json$/.exec(name)
    if (match?.[2] === sessionId) note(match[1], 'launch-record')
  }
  const history = (await json(join(state, 'optimization', 'correlation.json')))?.links ?? {}
  for (const [key, id] of Object.entries(history)) if (id === sessionId) note(key.split('|')[1], 'correlation')
  const names = (await readdir(join(state, 'optimization', 'launches')).catch(() => [])).filter(name => /^[a-f0-9]{32}\.json$/.test(name)).slice(0, 4000)
  for (let index = 0; index < names.length; index += 50) {
    await Promise.all(names.slice(index, index + 50).map(async name => {
      const record = await json(join(state, 'optimization', 'launches', name), 65536)
      if (record?.conversationId === sessionId && ticketPattern.test(record.session ?? '')) note(record.session, 'run-binding')
    }))
  }
  return {own, other}
}

/** Every native transcript file of this id inside this workspace's Claude project folders. */
export async function findTranscripts(claudeRoot, workspace, sessionId) {
  const key = workspace.replace(/[^a-zA-Z0-9]/g, '-')
  const found = new Set()
  for (const entry of await readdir(claudeRoot, {withFileTypes:true}).catch(() => [])) {
    if (!entry.isDirectory() || !(entry.name === key || entry.name.startsWith(key + '-'))) continue
    const path = join(claudeRoot, entry.name, sessionId + '.jsonl')
    let file
    try {
      file = await open(path, readFlags)
      if ((await file.stat()).isFile()) found.add(path)
    } catch { /* absent or a symlink: not evidence */ } finally { await file?.close() }
  }
  return [...found]
}

const firstCwd = text => {
  for (const line of text.split('\n')) {
    try { const row = JSON.parse(line); if (typeof row?.cwd === 'string' && isAbsolute(row.cwd)) return row.cwd } catch { /* partial line */ }
  }
  return null
}

/** Throws a refusal, or returns the evidence that ties the session to the ticket. */
export async function authorizeSession({workspace, state, ticket, sessionId, claudeRoot, factory = false}) {
  if (!ticketPattern.test(ticket ?? '')) throw refuse('An explicit ticket (ETP-n) is required', 'invalid_ticket')
  if (!uuidPattern.test(sessionId ?? '')) throw refuse('A full session_id (lowercase UUID, 36 characters) is required; it is never inferred from the page', 'invalid_session')
  const root = await realpath(workspace)
  const notYours = refuse(`Session ${sessionId} is not a registered session of ${ticket} in this workspace`, 'not_a_session_of_ticket')
  if ((await chatSessions(state, workspace)).includes(sessionId)) throw notYours
  const {own, other} = await foreignAndOwnEvidence({state, ticket, sessionId, registry:await readRegistry(state)})
  const transcripts = await findTranscripts(claudeRoot, root, sessionId)
  if (factory) {
    own.add('factory-reservation')
    if (transcripts.length) other.add('claude-transcript')
  }
  if (transcripts.length > 1) throw refuse(`Session ${sessionId} has more than one transcript in this workspace; refusing to guess which one is meant`, 'ambiguous_transcript')
  let transcript = null, cwd = null
  if (transcripts.length) {
    const head = await readBounded(transcripts[0], {tail:transcriptHead, head:transcriptHead})
    cwd = head ? firstCwd(head.head || head.text) : null
    const real = cwd ? await realpath(cwd).catch(() => cwd) : null
    if (real && !within(root, real)) throw refuse(`The transcript of session ${sessionId} was recorded outside this workspace; refusing to read it`, 'outside_workspace')
    const folder = real ? relative(root, real).split(sep) : []
    const owner = folder[0] === 'worktrees' && ticketPattern.test(folder[1] ?? '') ? folder[1] : null
    if (owner === ticket) own.add('native-cwd')
    else if (owner) other.add(owner)
    transcript = {path:transcripts[0], cwd:real ?? cwd}
  }
  if (other.size && own.size) throw refuse(`Session ${sessionId} is tied to ${ticket} and to another ticket or conversation; refusing to guess`, 'ambiguous_session')
  if (!own.size) throw notYours
  return {evidence:[...own].sort(), transcript}
}

// --- Transcript -----------------------------------------------------------------------------------------------------

function userText(row) {
  if (row.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary || row.toolUseResult) return ''
  const content = row.message?.content
  if (typeof content === 'string') return content.startsWith('<') ? '' : content
  if (!Array.isArray(content) || content.some(part => part.type !== 'text')) return ''
  return content.map(part => part.text).filter(text => typeof text === 'string' && !text.startsWith('<')).join('\n')
}

export async function readTranscript({path, sessionId, workspace, tail = transcriptTail}) {
  const file = await readBounded(path, {tail, head:transcriptHead})
  if (!file) return null
  const result = {messages:[], tools:[], errors:[], first:null, last:null, cwd:firstCwd(file.head || file.text), lastCwd:null, model:null, rows:0, partial:file.cut}
  const calls = new Map(), seen = new Set()
  for (const line of file.text.split('\n')) {
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!row || row.sessionId !== sessionId || row.isSidechain || typeof row.timestamp !== 'string') continue
    result.rows++
    result.first ??= row.timestamp
    result.last = row.timestamp
    if (typeof row.cwd === 'string') result.lastCwd = row.cwd
    const user = visibleRequest(userText(row))
    if (user) result.messages.push({role:'user', time:row.timestamp, text:bounded(user, messageChars)})
    const content = Array.isArray(row.message?.content) ? row.message.content : []
    if (row.type === 'user') {
      for (const part of content) {
        if (part.type !== 'tool_result') continue
        endCall(calls, part.tool_use_id, part.is_error ? 'error' : 'ok', contentText(part.content), row.timestamp)
        if (part.is_error) result.errors.push({source:'tool_error', time:row.timestamp, message:bounded(contentText(part.content), 600)})
      }
    }
    if (row.type !== 'assistant') continue
    if (typeof row.message?.model === 'string' && row.message.model !== '<synthetic>') result.model = row.message.model
    for (const part of content) {
      if (part.type === 'tool_use') {
        const event = startCall(calls, part.id, part.name, part.input, {time:row.timestamp}, {workspace, cwd:row.cwd})
        if (event) result.tools.push(event)
      }
      if (part.type !== 'text' || typeof part.text !== 'string' || !part.text.trim()) continue
      const key = JSON.stringify([row.message?.id, part.text])
      if (seen.has(key)) continue
      seen.add(key)
      result.messages.push({role:'assistant', time:row.timestamp, text:bounded(part.text, messageChars)})
      if (row.isApiErrorMessage) result.errors.push({source:'api_error', time:row.timestamp, message:bounded(part.text, 1000)})
    }
  }
  return result
}

// --- Result -----------------------------------------------------------------------------------------------------

/** Drops the oldest tool calls, then the oldest messages, then shortens text, until the JSON fits. */
export function fitResult(result, max = maxResultChars) {
  const omitted = {messages:0, tools:0}
  const size = () => JSON.stringify(result).length
  let shrink = messageChars
  while (size() > max) {
    if (!result.messages) break
    if (result.tools?.length) { result.tools.shift(); omitted.tools++ }
    else if (result.messages.length > 1) { result.messages.shift(); omitted.messages++ }
    else if (shrink > 200) {
      shrink = Math.floor(shrink / 2)
      for (const item of [...(result.messages ?? []), ...(result.lastError ? [result.lastError] : [])]) {
        for (const field of ['text', 'message', 'stderr']) if (typeof item[field] === 'string' && item[field].length > shrink) item[field] = item[field].slice(0, shrink) + '…'
      }
    } else break
  }
  result.limits.omittedForSize = omitted
  result.limits.truncated = omitted.messages > 0 || omitted.tools > 0 || result.limits.truncated
  return result
}

async function readFactoryTranscripts({workspace, ticket, codexRoot, wanted, matches, sessionId, includeTools}) {
  const sessions = matches.flatMap(({sessions}) => sessions).slice(-40)
  const bindings = new Map(sessions.map(session => [session.id.toLowerCase(),
    {session:ticket,agent:session.agent,factoryCwd:session.cwd,at:session.at}]))
  const {events, usage} = await codexConversations(join(workspace,'worktrees'),codexRoot,[],{project:{bindings,roots:[workspace]}})
  const chronological = [...events].sort((a,b) => String(a.time).localeCompare(String(b.time)))
  const messages = chronological.filter(event => event.type === 'message').slice(-wanted)
    .map(({sessionId:id,time,agent,text}) => ({sessionId:id,time,role:agent === 'Usuario' ? 'user' : 'assistant',text:bounded(text,messageChars)}))
  const matched = chronological.some(event => event.marker)
  const session = sessions.find(item => item.id === sessionId)
  const tools = includeTools ? chronological.filter(event => event.type === 'tool' && event.time >= (messages[0]?.time ?? '')).slice(-wanted)
    .map(({sessionId:id,time,action,status,title,input,output,durationMs}) => ({sessionId:id,time,tool:action,status,
      title:bounded(title,300),input:bounded(input,900),output:bounded(output,1500),...(durationMs !== undefined ? {durationMs} : {})})) : []
  return {messages,tools,session,transcript:matched
    ? {found:true,provider:'codex',partial:Object.values(usage).some(item => item.partial)}
    : {found:false,provider:'codex',reason:'No persistent Codex transcript was available for this Factory stage'}}
}

export async function readSession({workspace, state, ticket, sessionId, tail, includeTools = false, claudeRoot, codexRoot}) {
  const wanted = Number.isFinite(Number(tail)) && Number(tail) >= 1 ? Math.min(Math.floor(Number(tail)), maxTail) : defaultTail
  const factoryRequests = ticketPattern.test(ticket ?? '') && uuidPattern.test(sessionId ?? '') ? await ticketFactoryRequests(state,ticket) : []
  const matches = factoryRequests.map(request => ({request,sessions:request.wrapperId === sessionId ? request.sessions ?? []
    : (request.sessions ?? []).filter(session => session.id === sessionId)}))
    .filter(({request,sessions}) => request.wrapperId === sessionId || sessions.length)
  const auth = await authorizeSession({workspace, state, ticket, sessionId, claudeRoot, factory:matches.length > 0})
  const factory = matches.length ? await readFactoryTranscripts({workspace,ticket,codexRoot,wanted,matches,sessionId,includeTools}) : null
  const registry = await readRegistry(state)
  const knownIds = [...new Set([...(registry[ticket]?.dev ?? []), sessionId])]
  const {runs, partial:logPartial, logFound} = await ticketRuns(state, ticket)
  const bound = await bindRuns(state, ticket, runs, knownIds)
  const mine = runs.filter(run => bound.get(run.executionId) === sessionId)
  const launch = await readLaunchRecord(state, ticket, sessionId)
  const final = mine.at(-1)
  const evidence = []
  let processAlive = false
  if (final && !final.closed && !final.live) {
    const live = await processesForSession(sessionId)
    processAlive = (await alivePid(launch)) || Boolean(live?.length)
    if (!live) evidence.push('live processes could not be listed')
    else if (live.length) evidence.push(`${live.length} live process(es) mention this session id`)
  }
  const outcome = final ? runOutcome(final, {processAlive}) : {state:'unknown', exitCode:null, cause:'no run of this session was found in the ticket log'}
  if (final?.live) evidence.push('fresh run heartbeat')
  const summaries = mine.slice(-10).map(run => ({executionId:run.executionId, agent:run.agent, model:run.model, start:run.start, end:run.end, ...runOutcome(run, {processAlive:run === final && processAlive})}))

  const parsed = auth.transcript ? await readTranscript({path:auth.transcript.path, sessionId, workspace}) : null
  const candidates = [...(parsed?.errors ?? [])]
  if (final && (outcome.state === 'failed' || outcome.state === 'interrupted')) {
    candidates.push({source:'run_' + outcome.state, time:final.end ?? final.start, run:final.executionId, message:bounded(outcome.cause, 600),
      stderr:await outputTail(state, ticket, sessionId, messageChars)})
  }
  candidates.sort((a, b) => String(a.time).localeCompare(String(b.time)))
  const lastError = candidates.at(-1) ?? null
  if (lastError && !lastError.run) {
    const near = [...mine].reverse().find(run => run.start <= lastError.time)
    if (near) lastError.run = near.executionId
  }

  const placement = await sessionPlacement({workspace, state, ticket, sessionId, claudeRoot, nativeCwd:auth.transcript?.cwd ?? null})
  const messages = (parsed?.messages ?? []).slice(-wanted)
  const since = messages[0]?.time ?? ''
  const result = {
    ticket, sessionId,
    membership:{verified:true, evidence:auth.evidence},
    agent:factory?.session?.agent ?? final?.agent ?? launch?.agent ?? null,
    model:factory?.session ? matches[0].request.usage?.find(row => row.kind === factory.session.role && row.attempt === factory.session.attempt)?.model ?? null
      : parsed?.model ?? final?.model ?? launch?.model ?? null,
    cwd:{actual:factory?.session?.cwd ?? auth.transcript?.cwd ?? launch?.cwd ?? null, source:factory?.session ? 'factory-session' : auth.transcript ? 'claude-transcript' : launch?.cwd ? 'crew-launch' : null,
      ...(parsed?.lastCwd && parsed.lastCwd !== parsed.cwd ? {last:parsed.lastCwd} : {}), placement:{state:placement.state, path:placement.path, source:placement.source},
      ticketWorktree:placement.reason ? 'missing' : 'present'},
    start:factory?.session?.at ?? parsed?.first ?? mine[0]?.start ?? null,
    end:parsed?.last ?? mine.at(-1)?.end ?? null,
    runCount:mine.length,
    lifecycle:{state:outcome.state, exitCode:outcome.exitCode, cause:outcome.cause, ...(final ? {finalRun:{executionId:final.executionId, start:final.start, end:final.end}} : {}),
      ...(evidence.length ? {evidence} : {}),
      note:factory ? 'The wrapper exit is transport evidence. Use factory[].status and factory[].reason for the Factory workflow outcome.'
        : 'Causes are what the logs record. A signal or a vanished process is not attributed to Crew, the server or a restart without separate evidence.'},
    runs:summaries,
    lastError,
    transcript:factory?.transcript ?? (parsed ? {found:true, rows:parsed.rows, partial:parsed.partial} : {found:false, reason:auth.transcript ? 'The native transcript could not be read' : 'No native Claude transcript exists for this session in this workspace (status above comes from Crew logs and launch records)'}),
    messages:factory?.messages ?? messages,
    ...(includeTools ? {tools:factory?.tools ?? (parsed?.tools ?? []).filter(call => call.time >= since).slice(-wanted).map(({time, action, status, title, input, output, durationMs}) => ({time, tool:action, status, title, input, output, ...(durationMs !== undefined ? {durationMs} : {})}))} : {}),
    limits:{tail:wanted, includeTools, maxChars:maxResultChars, truncated:Boolean(factory?.transcript.partial || parsed?.partial || logPartial),
      ...(logFound ? {} : {note:'The ticket run log is missing; lifecycle is unknown'})},
  }
  if (factory) {
    result.factory = matches.slice(0,4).map(({request,sessions}) => ({
      requestId:request.id,wrapperId:request.wrapperId,status:request.status ?? request.stageStatus,
      reason:bounded(request.reason,500),sessions:sessions.slice(-15).map(({id,role,attempt,agent}) => ({sessionId:id,role,attempt,agent})),
      checks:(request.evidence ?? []).filter(row => row.kind === 'check').slice(-4)
        .map(({label,detail,attempt}) => ({label,detail:bounded(detail,500),attempt})),
    }))
  } else if (!parsed) {
    const missing = !auth.transcript
    delete result.messages
    delete result.tools
    result.error = {code:missing ? 'transcript_missing' : 'transcript_unreadable', reason:result.transcript.reason}
  }
  return fitResult(result)
}
