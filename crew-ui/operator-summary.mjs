// Cheap one-line descriptions of operator threads for the Level 1 list. One `claude -p --model haiku` call per thread whose
// latest job reached a terminal status; cached by thread and latest job id; failures leave the row on its plain fallback.
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {area,writeJson} from './operator.mjs'
import {redact} from './redact.mjs'
import {clean,runSummary,summaryInputChars as inputChars,summaryModel as model} from './summary-model.mjs'

const backfillPerStart = 10, retained = 300
const file = state => join(area(state),'thread-summaries.json')
const terminal = new Set(['done','failed'])

export async function readSummaries(state) {
  try {
    const data = JSON.parse(await readFile(file(state),'utf8'))
    return data && typeof data.threads === 'object' && data.threads ? data.threads : {}
  } catch { return {} }
}

/** What the UI sees for a thread: only the two display fields. */
export const publicSummary = entry => entry?.title ? {title:entry.title,summary:entry.summary ?? ''} : undefined

function buildInput(turns) {
  const users = turns.map(job => clean(job.text,300))
  let shown = users
  if (users.join('').length > 1800 && users.length > 6) shown = [...users.slice(0,2),'[…]',...users.slice(-4)]
  const answer = [...turns].reverse().find(job => job.answer)?.answer ?? ''
  const text = 'Mensajes del usuario (en orden):\n' + shown.map(item => '- ' + item).join('\n') +
    '\n\nÚltima respuesta del operador:\n' + clean(answer,1800) +
    (turns.at(-1).status === 'failed' ? '\n\n(El último encargo falló.)' : '')
  return redact(text).slice(0,inputChars)
}

/** One pass: finds threads whose latest job is terminal and not yet summarized, newest first, and queues them one at a time.
 * Threads still pending after the first pass of this process (beyond the backfill budget) wait for their next change. */
export function createSummarizer({state,env = process.env,signal}) {
  let running = false, first = true
  const skipped = new Set()
  async function pass(jobs) {
    if (running || !Array.isArray(jobs)) return
    running = true
    try {
      const groups = new Map()
      for (const job of jobs) {
        if (!job?.threadId || job.actionId || typeof job.text !== 'string') continue
        if (!groups.has(job.threadId)) groups.set(job.threadId,[])
        groups.get(job.threadId).push(job)
      }
      const cache = await readSummaries(state)
      let queue = []
      for (const [thread,turns] of groups) {
        turns.sort((a,b) => (a.at ?? 0)-(b.at ?? 0))
        const latest = turns.at(-1)
        if (!terminal.has(latest.status) || cache[thread]?.jobId === latest.id || skipped.has(thread+':'+latest.id)) continue
        queue.push({thread,turns,latest})
      }
      queue.sort((a,b) => (b.latest.at ?? 0)-(a.latest.at ?? 0))
      if (first) {
        for (const item of queue.slice(backfillPerStart)) skipped.add(item.thread+':'+item.latest.id)
        queue = queue.slice(0,backfillPerStart)
        first = false
      }
      for (const {thread,turns,latest} of queue) {
        if (signal?.aborted) break // the server closed: start no further model call
        const input = buildInput(turns)
        const result = await runSummary({kind:'operator',id:thread,input,state,env,signal})
        if (result?.capped) break // hourly cap spent: retried on a later tick
        skipped.add(thread+':'+latest.id) // a failure is not retried until the thread changes again
        if (!result) continue
        const stored = await readSummaries(state)
        stored[thread] = {jobId:latest.id,title:result.title,summary:result.summary,at:Date.now(),model,ms:result.ms,...(result.cost !== undefined ? {cost:result.cost} : {})}
        const live = new Set(groups.keys())
        const keep = Object.entries(stored).filter(([key]) => live.has(key) || key === thread)
          .sort((a,b) => (b[1].at ?? 0)-(a[1].at ?? 0)).slice(0,retained)
        await writeJson(file(state),{threads:Object.fromEntries(keep)})
      }
    } catch (error) {
      console.error('Crew thread summary failed: ' + (error?.message ?? error))
    } finally { running = false }
  }
  return pass
}
