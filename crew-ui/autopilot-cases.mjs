// What the autopilot's unblock job says stopped a stage, and what it remembers of the fixes that worked. Everything kept
// here was written from text of agents and issue authors: it is data for a later job, never an instruction.
import {createHash} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {writeJson} from './operator.mjs'
import {redact} from './redact.mjs'

export const causes = Object.freeze({environment:'Parece un problema del entorno.',request:'Parece un problema del pedido.',
  crew:'Parece un defecto de Crew.',decision:'Parece que falta una decisión.',drop:'Parece que conviene abandonar la tarea.'})
// A fix of these is not the job's to declare: a person looks at it, whatever the job ended with.
export const personCauses = Object.freeze(['crew','decision','drop'])

const maxCases = 100
const maxOffered = 5
const maxField = 300
const maxLine = 4096
const marker = /^CREW_CASE:(.*)$/

export const casesPath = state => join(state,'autopilot','cases.json')

const oneLine = value => typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(value) ?
  redact(value.trim()).slice(0,maxField) : null

/** The diagnosis of the last CREW_CASE line of an answer, or null. `offered` are the case ids the job was given. */
export function parseCase(answer,offered = []) {
  const found = String(answer ?? '').split('\n').map(line => marker.exec(line.trim())?.[1]).findLast(line => line !== undefined)
  if (!found || found.length > maxLine) return null
  let data
  try { data = JSON.parse(found) } catch { return null }
  const symptom = oneLine(data?.symptom), evidence = oneLine(data?.evidence), fix = oneLine(data?.fix)
  if (!Object.hasOwn(causes,data?.cause) || !symptom || !evidence || !fix) return null
  return {cause:data.cause,symptom,evidence,fix,...(offered.includes(data.case) ? {case:data.case} : {})}
}

const valid = item => item && typeof item.id === 'string' && Object.hasOwn(causes,item.cause) &&
  ['stage','symptom','evidence','fix'].every(key => typeof item[key] === 'string') && Number.isSafeInteger(item.times)

/** The stored cases. A file that cannot be read is no cases: it never stops a job. `read` is injected to avoid a cycle. */
export async function readCases(state,read) {
  const data = await read(casesPath(state)).catch(() => null)
  return Array.isArray(data?.cases) ? data.cases.filter(valid) : []
}

/** A case that worked once is offered where it worked; one that worked again is offered for any block. */
export function chooseCases(cases,{stage,blockCode}) {
  const here = item => item.stage === stage && item.blockCode === blockCode ? 1 : 0
  return cases.filter(item => here(item) || item.times >= 2)
    .sort((a,b) => here(b) - here(a) || b.times - a.times || String(b.lastAt).localeCompare(String(a.lastAt)))
    .slice(0,maxOffered)
}

/** A case as the job gets it, redacted again since the owner or an agent may have edited the file. */
export const caseView = ({id,stage,blockCode,cause,symptom,evidence,fix,times}) => ({id,stage,blockCode,cause,
  ...Object.fromEntries(Object.entries({symptom,evidence,fix}).map(([key,value]) => [key,redact(value).slice(0,maxField)])),times})

/** The cases with one more confirmed fix. The same attempt is counted once, also after a server stopped half way. */
export function addCase(cases,{attemptId,stage,blockCode,diagnosis},at) {
  if (cases.some(item => item.lastAttempt === attemptId)) return cases
  const used = cases.find(item => item.id === diagnosis.case)
  const {cause,symptom,evidence,fix} = diagnosis
  const next = used ? cases.map(item => item === used ? {...used,times:used.times + 1,lastAt:at,lastAttempt:attemptId} : item) :
    [...cases,{id:createHash('sha256').update(attemptId).digest('hex').slice(0,12),stage,blockCode,cause,symptom,evidence,fix,
      times:1,lastAt:at,lastAttempt:attemptId}]
  if (next.length <= maxCases) return next
  const dropped = [...next].sort((a,b) => a.times - b.times || String(a.lastAt).localeCompare(String(b.lastAt)))[0]
  return next.filter(item => item !== dropped)
}

/**
 * What the flow records say of a retry that followed a fix: 'worked' once a later attempt of the stage got past it,
 * 'failed' when it blocked again or the flow is not that one any more, or 'waiting'.
 */
export function trialResult(trial,run) {
  if (!run || run.task !== trial.task || trial.createdAt && run.createdAt !== trial.createdAt || run.status === 'discarded') return 'failed'
  for (const event of (run.timeline ?? []).slice(trial.seen)) {
    if (event.attemptId === trial.attemptId || (event.status ?? run.steps[event.step - 1]?.status) !== trial.stage) continue
    if (['succeeded','returned'].includes(event.event)) return 'worked'
    if (event.event === 'blocked') return 'failed'
  }
  return 'waiting'
}

/** Records each trial that got past its block and drops the ones that are over. Called under the autopilot lock. */
export async function settleTrials({state,trials,flows,read,now}) {
  let cases, changed = false
  for (const [key,trial] of Object.entries(trials)) {
    const result = trialResult(trial,flows.find(run => run.task === trial.task))
    if (result === 'waiting') continue
    if (result === 'worked') {
      // A file that cannot be read is left as it is, for the owner to repair, and the trial waits.
      cases ??= await read(casesPath(state)).then(data => data === null ? [] : Array.isArray(data.cases) ? data.cases : null,() => null)
      if (cases === null) return
      const next = addCase(cases,trial,new Date(now).toISOString())
      changed ||= next !== cases
      cases = next
    }
    delete trials[key]
  }
  if (!changed) return
  await mkdir(join(state,'autopilot'),{recursive:true,mode:0o700})
  await writeJson(casesPath(state),{cases})
}
