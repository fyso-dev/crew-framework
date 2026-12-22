import { bindRuns } from './links.mjs'
import { operation } from './advice.mjs'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { claudeEvents } from './claude.mjs'
import { codexConversations } from './transcripts.mjs'
import { indexTranscripts, sessionAttempts, sessionFacts } from './insights.mjs'

const workspace = resolve(process.argv[2])
const ticket = process.argv[3]
if (!/^ETP-\d+$/.test(ticket ?? '')) throw new Error('Expected an Etendo ticket')

async function recentStarts() {
  let file
  try {
    file = await open(join(workspace, '.crew', 'live.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('Expected a regular Crew log')
    const limit = 512 * 1024
    const start = Math.max(0, stat.size - limit)
    const buffer = Buffer.alloc(stat.size - start)
    const {bytesRead} = await file.read(buffer, 0, buffer.length, start)
    const lines = buffer.subarray(0,bytesRead).toString().split('\n')
    if (start) lines.shift()
    lines.pop()
    return lines.flatMap(line => {
      const parts = /^(\S+) {2}(\S+) {2}(\S+) {2}(\S+) {2}(START.*)$/.exec(line)
      if (!parts || parts[2] !== ticket) return []
      const [,time,session,agent,action,text] = parts
      return [{time,session,agent:agent.replace(/^requested_by=/,''),action,text,type:'activity'}]
    })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  } finally { await file?.close() }
}

const launches = await bindRuns(await recentStarts(),join(workspace,'.crew'))
const [claude,codex] = await Promise.all([
  claudeEvents(workspace, launches),
  codexConversations(join(workspace,'worktrees'),undefined,launches),
])
const usage = {...claude.usage,...codex.usage}
const sessions = new Map()
for (const entry of [...claude.events,...codex.events]) {
  if (entry.session !== ticket || !entry.sessionId) continue
  const row = sessions.get(entry.sessionId) ?? {id:entry.sessionId,agent:null,usage:usage[entry.sessionId] ?? null,toolCalls:0,largestObservedToolMs:null}
  if (entry.marker) row.agent = entry.agent
  if (entry.type === 'tool') {
    row.toolCalls++
    if (entry.status === 'ok' && entry.outputBytes >= 16384) {
      row.largeResults ??= {}
      const name = operation(entry)
      const group = row.largeResults[name] ??= {calls:0,bytes:0}
      group.calls++
      group.bytes += entry.outputBytes
    }
    if (entry.status === 'ok' && entry.outputBytes > (row.largestOutput?.bytes ?? 0)) {
      row.largestOutput = {tool:entry.action, bytes:entry.outputBytes}
    }
    if (Number.isFinite(entry.durationMs)) row.largestObservedToolMs = Math.max(row.largestObservedToolMs ?? 0,entry.durationMs)
  }
  sessions.set(entry.sessionId,row)
}
// Provider, model, effort and reported cost come from the native transcript of each session; the attempt ids come from the flow timeline.
const attemptsOf = (() => { try { return sessionAttempts(join(workspace,'.crew')) } catch { return new Map() } })()
const transcriptIndex = (() => { try { return indexTranscripts() } catch { return null } })()
for (const row of sessions.values()) {
  let facts = null
  try { facts = transcriptIndex ? sessionFacts(row.id,{index:transcriptIndex}) : null } catch { /* The transcript may be unreadable; the audit still reports the observed session. */ }
  const ids = attemptsOf.get(row.id) ?? []
  Object.assign(row,{provider:facts?.provider ?? null,model:facts?.model ?? null,effort:facts?.effort ?? null,costUsd:facts?.costUsd ?? null,
    attemptId:ids[0] ?? null,...(ids.length > 1 ? {attemptIds:ids} : {})})
}
const list = [...sessions.values()]
const measured = list.filter(row => Number.isFinite(row.usage?.total))
console.log(JSON.stringify({ticket,sessions:list,
  recordedTokens:measured.length ? measured.reduce((sum,row) => sum + row.usage.total,0) : null,
  sessionsWithoutTotal:list.length-measured.length,
  partialSessions:list.filter(row => row.usage?.partial).length,
  coverage:'Recent local sessions recognized by the Etendo UI readers. Totals include cache according to provider accounting. Tool counts describe observed calls, not schemas loaded or subscription usage.',
},null,2))
