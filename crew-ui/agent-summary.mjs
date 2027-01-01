// Short descriptions of agent sessions (the rows of a ticket's "Conversación de Crew"), generated from the transcript events the
// /events route already reads. Only the newest run per role and sessions with recent activity are described; the history keeps its
// plain rows. A running session is refreshed at most once per `refreshMs`, and once more when it goes quiet (`settleMs`).
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {area,writeJson} from './operator.mjs'
import {redact} from './redact.mjs'
import {clean,runSummary,summaryInputChars as inputChars,summaryModel as model} from './summary-model.mjs'
import {fallback} from './log-once.mjs'

export const agentSummaryTiming = {refreshMs:180000, settleMs:90000, activeMs:600000, backfillPerStart:10, retained:400}
const file = state => join(area(state),'agent-summaries.json')

function buildInput(role,messages) {
  // Newest messages first until the budget is spent, then back into chronological order.
  const picked = []
  let size = 0
  for (const message of [...messages].reverse()) {
    const line = (message.agent === 'Usuario' ? 'Usuario' : role) + ': ' + clean(message.text,600)
    if (size + line.length > inputChars - 300 && picked.length) break
    picked.push(line); size += line.length + 1
  }
  return redact('Sesión del agente «' + role + '». Mensajes (los más recientes al final):\n' + picked.reverse().join('\n')).slice(0,inputChars)
}

export function createAgentSummaries({state,env = process.env,timing = agentSummaryTiming,signal}) {
  let cache = {}, loaded = false, draining = false, first = true
  const view = {}
  const skipped = new Set()
  const ready = readFile(file(state),'utf8').then(text => {
    const data = JSON.parse(text)
    if (data?.sessions && typeof data.sessions === 'object') cache = data.sessions
  }).catch(fallback('agent summary cache')).finally(() => {
    loaded = true
    for (const [id,entry] of Object.entries(cache)) if (entry?.title) view[id] = {title:entry.title,summary:entry.summary ?? ''}
  })

  async function drain(jobs) {
    if (draining) return
    draining = true
    try {
      for (const job of jobs) {
        const hash = createHash('sha256').update(job.input).digest('base64url')
        const prior = cache[job.id]
        if (prior?.hash === hash) { cache[job.id] = {...prior,key:job.key}; continue } // input did not change: no call
        const result = await runSummary({kind:'agent',id:job.id,input:job.input,state,env,signal})
        if (result?.capped || (!result && signal?.aborted)) break // the server closed: leave the rest of the queue
        skipped.add(job.id+':'+job.key)
        if (!result) continue
        cache[job.id] = {key:job.key,hash,title:result.title,summary:result.summary,at:Date.now(),model,ms:result.ms,...(result.cost !== undefined ? {cost:result.cost} : {})}
        view[job.id] = {title:result.title,summary:result.summary}
        const keep = Object.entries(cache).sort((a,b) => (b[1].at ?? 0)-(a[1].at ?? 0)).slice(0,timing.retained)
        cache = Object.fromEntries(keep)
        await writeJson(file(state),{sessions:cache})
      }
    } catch (error) {
      console.error('Crew agent summary failed: ' + (error?.message ?? error))
    } finally { draining = false }
  }

  return {
    /** Public {sessionId: {title,summary}} map for the /events payload. */
    snapshot: () => view,
    /** Cheap and synchronous for the caller: looks at the visible events and schedules whatever needs a new description. */
    observe(events,instructions = {},now = Date.now()) {
      if (signal?.aborted || !loaded || draining) return
      const threads = new Map()
      for (const event of events) {
        if (!event.sessionId) continue
        const thread = threads.get(event.sessionId) ?? {id:event.sessionId,session:event.session,agent:'Agente',messages:[],time:event.time}
        if (event.marker) { thread.agent = instructions[event.sessionId]?.role ?? event.agent ?? thread.agent; thread.time = event.time }
        else if (event.type === 'message') {
          thread.messages.push(event)
          if (thread.agent === 'Agente' && event.agent !== 'Usuario') thread.agent = event.agent
        }
        threads.set(event.sessionId,thread)
      }
      const newest = new Map()
      for (const thread of threads.values()) {
        thread.last = thread.messages.at(-1)
        thread.stamp = Date.parse(thread.last?.time ?? thread.time) || 0
        const role = JSON.stringify([thread.session,thread.agent])
        if (!newest.has(role) || thread.stamp >= newest.get(role).stamp) newest.set(role,thread)
      }
      const wanted = []
      for (const thread of threads.values()) {
        if (!thread.last || (newest.get(JSON.stringify([thread.session,thread.agent])) !== thread && now-thread.stamp > timing.activeMs)) continue
        const key = thread.messages.length + ':' + thread.last.time
        const prior = cache[thread.id]
        if (prior?.key === key || skipped.has(thread.id+':'+key)) continue
        const idle = now-thread.stamp
        // Running sessions refresh on a timer; a quiet one gets its closing description.
        if (prior && idle < timing.settleMs && now-(prior.at ?? 0) < timing.refreshMs) continue
        wanted.push({id:thread.id,key,stamp:thread.stamp,input:buildInput(thread.agent,thread.messages),fresh:!prior})
      }
      if (!wanted.length) return
      wanted.sort((a,b) => b.stamp-a.stamp)
      let jobs = wanted
      if (first) {
        // Backfill after a restart: newest first, a handful per start. The rest wait for their next change.
        for (const job of wanted.filter(item => item.fresh).slice(timing.backfillPerStart)) skipped.add(job.id+':'+job.key)
        jobs = wanted.filter(item => !skipped.has(item.id+':'+item.key))
        first = false
      }
      if (jobs.length) void drain(jobs)
    },
  }
}
