// What a Crew Factory stage and the page exchange: the stage writes a private snapshot of its request, and a person's
// decision travels back in a file the stage consumes once. Neither of them runs the core here.
import {createHash} from 'node:crypto'
import {link, readFile, rm} from 'node:fs/promises'
import {join} from 'node:path'

import {writeJson} from './operator.mjs'
import {redact} from './redact.mjs'

const folder = state => join(state,'flows','factory')
const snapshotFile = (state,task) => join(folder(state),task + '.json')
const decisionFile = (state,task) => join(folder(state),task + '.decision')

async function readOptional(path) {
  try { return JSON.parse(await readFile(path,'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// What the core offers now decides what a person can answer.
const answers = {approve:['approve','reject'],pause:['pause'],resume:['resume','reject']}
export const answersFor = action => Object.hasOwn(answers,action) ? answers[action] : []

/** Binds a decision to what the person saw: another plan, scope or state needs another decision. */
export const requestDigest = ({id,action,title,files,criteria,plan}) => createHash('sha256')
  .update(JSON.stringify([id,action ?? null,title ?? null,files ?? null,criteria ?? null,plan ?? null])).digest('hex')

export const readSnapshot = (state,task) => readOptional(snapshotFile(state,task))
export const writeSnapshot = (state,snapshot) => writeJson(snapshotFile(state,snapshot.task),snapshot)

/** One pending decision per task. A second one waits until the stage consumes the first. */
export async function saveDecision(state,task,decision) {
  const path = decisionFile(state,task), temporary = path + '.' + decision.attemptId
  await writeJson(temporary,decision)
  try { await link(temporary,path) } finally { await rm(temporary,{force:true}) }
}

export const clearDecision = (state,task) => rm(decisionFile(state,task),{force:true})

export async function takeDecision(state,task) {
  const path = decisionFile(state,task)
  let decision = null
  try {
    decision = await readOptional(path)
    // Nothing to remove. A decision saved after this read stays for the next one.
    if (!decision) return null
  } catch { /* An unreadable file never blocks the next decision. */ }
  await rm(path,{force:true})
  return decision
}

/** Whether a snapshot belongs to this run and not to an older one of the same task. */
export const ownSnapshot = (run,snapshot) => snapshot?.task === run.task &&
  Boolean(run.timeline?.some(event => event.jobId === snapshot.attemptId))

/** The request of a run as the page shows it. A finished or abandoned attempt offers no decision. */
export async function factoryView(state,run) {
  if (!run.steps.some(step => step.engine === 'factory')) return null
  const snapshot = await readSnapshot(state,run.task).catch(() => null)
  if (!ownSnapshot(run,snapshot)) return null
  const live = !snapshot.finished && ['queued','running'].includes(run.status) && snapshot.attemptId === run.jobId
  const pending = live && await readOptional(decisionFile(state,run.task)).catch(() => null)
  const text = value => typeof value === 'string' ? redact(value) : null
  const list = value => Array.isArray(value) ? value.map(text) : null
  const {id,attemptId,step,status,stage,attempt,blocks,usage} = snapshot
  return {id,attemptId,step,status,live,stage,attempt,title:text(snapshot.title),reason:text(snapshot.reason),
    files:list(snapshot.files),criteria:list(snapshot.criteria),plan:text(snapshot.plan),changedFiles:list(snapshot.changedFiles),
    blocks:(blocks ?? []).map(({kind,label,state}) => ({kind,label:text(label),state})),usage:usage ?? [],
    digest:requestDigest(snapshot),decisions:live && !pending ? answersFor(snapshot.action) : [],deciding:Boolean(pending)}
}

/** The plan waits for a person: the run shows as pending approval although its stage process is alive. */
export const waitsForPerson = view => Boolean(view?.live && view.decisions.includes('approve'))
