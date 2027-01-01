// Applying an accepted manual action: one job of the project operator, awaited, whose last line is the recorded outcome.
import {setTimeout as delay} from 'node:timers/promises'
import {proposalFields} from './human-action-schema.mjs'
import {proposeHumanAction} from './human-actions.mjs'
import {readEntries,readEntry} from './human-action-store.mjs'
import {applyReasons} from './human-action-view.mjs'
import {controlJob,drainOperatorJobs,listJobs,operatorQueueClosing,submitJob} from './operator-jobs.mjs'
import {fallback} from './log-once.mjs'

const retryMs = 24*3600*1000
const fail = message => Object.assign(Error(message),{status:409})
const unfinished = job => ['queued','running'].includes(job?.status)

/** What the job is told it was accepted to do. Only while the accepted action is still being applied. */
export function acceptedAction({workspace,state,id}) {
  const {record,steps} = readEntry({workspace,state,id})
  if (record.kind !== 'manual' || record.status !== 'running') throw fail('La acción ya no se está aplicando.')
  const {task,title,why,payload,expectedProof,createdBy:{session,role}} = record
  return {id,task,title,why,instructions:payload.instructions,expectedProof,proposedBy:{session,role},ownerPid:steps.running.pid}
}

/** A job's end as a recorded result. A missing or misplaced final line is never success. */
export function applyOutcome(job) {
  const result = (success,reason,stdout = '') => ({exitCode:null,success,reason,stdout})
  if (job?.status === 'cancelled') return result(false,applyReasons.cancelled)
  if (job?.status !== 'done') return result(false,applyReasons.jobFailed + (job?.error || 'no dejó un resultado'))
  const lines = job.answer.trimEnd().split('\n')
  const marker = /^CREW_ACTION: (DONE|FAILED|NEEDS_PERSON)$/.exec(lines.at(-1).trim())?.[1]
  const answer = (marker ? lines.slice(0,-1) : lines).join('\n').trim()
  return result(marker === 'DONE',{DONE:applyReasons.done,FAILED:applyReasons.failed,NEEDS_PERSON:applyReasons.needsPerson}[marker] ?? applyReasons.unconfirmed,answer)
}

async function finished(options,id) {
  for (let errors = 0;;) {
    // Claims the job when a slot frees up and notices one whose process is gone.
    if (!operatorQueueClosing()) await drainOperatorJobs(options).catch(fallback('human action queue drain'))
    try {
      const job = (await listJobs(options)).find(item => item.id === id)
      errors = 0
      if (!unfinished(job)) return job
      // A server that is draining claims nothing else: a job still waiting would never start.
      if (job.status === 'queued' && operatorQueueClosing()) await controlJob({...options,id,action:'cancel'})
    } catch (error) { if (++errors > 20) throw error }
    await delay(500)
  }
}

/** The `manual` step of an accepted action. The action stays running until this resolves. */
export async function applyManualAction({workspace,state,env,etendo},record,{note} = {}) {
  const options = {workspace,state,env,etendo}
  const text = 'Acepté la acción «' + record.title + '». Aplícala.' + (note ? '\n\nComentario: ' + note : '')
  let job
  try { job = await submitJob({...options,text,scope:'thread',appliesAction:record.id}) }
  catch (error) { return {exitCode:null,success:false,reason:applyReasons.jobFailed + error.message,note} }
  return {...applyOutcome(await finished(options,job.id)),note}
}

const retrying = new Set()

/** A fresh proposal copying a manual one that failed or expired. It is decided like any other: nothing is approved here. */
export async function retryManualAction({workspace,state,env,etendo,operator},id) {
  // One at a time per project: two clicks must not both find no open copy.
  if (retrying.has(state)) throw fail('Ya se está preparando otro intento.')
  retrying.add(state)
  try {
    const {record} = readEntry({workspace,state,id})
    if (record.kind !== 'manual' || !['failed','expired'].includes(record.status))
      throw fail('Solo se puede volver a intentar una tarea manual que falló o venció.')
    const options = {workspace,state,env,etendo}
    if (operator) await drainOperatorJobs(options).catch(fallback('human action queue drain'))
    if ((await listJobs(options)).some(job => job.appliesAction === id && unfinished(job)))
      throw fail('El agente del intento anterior todavía está trabajando. Espera a que termine o cancela su trabajo.')
    const same = item => item.task === record.task && item.kind === record.kind && item.title === record.title &&
      item.payload.instructions === record.payload.instructions
    if (readEntries({workspace,state}).entries.some(({record:item}) => ['proposed','approved','running'].includes(item.status) && same(item)))
      throw fail('Ya hay una propuesta abierta igual.')
    const args = Object.fromEntries(proposalFields.map(key => [key,record[key]]))
    return await proposeHumanAction({workspace,state,createdBy:record.createdBy,
      args:{...args,expiresAt:new Date(Date.now() + retryMs).toISOString()}})
  } finally { retrying.delete(state) }
}
