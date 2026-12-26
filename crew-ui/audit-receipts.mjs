// Only host records are eligible. A manual delivery file has no native
// session binding. A merge, a launch and a completed flow are not grades.
import {lstat,opendir} from 'node:fs/promises'
import {join} from 'node:path'
import {verifyJournal} from '../tools/queue-journal.mjs'
import {replay} from '../tools/queue-evidence.mjs'
import {measurements,productFeedback} from '../tools/queue-measurements.mjs'
import {rejectedDeliveries} from '../tools/queue-quarantine.mjs'
import {summarize,totals} from '../tools/queue-report.mjs'
import {flowEvidence,readEvidenceFile} from './delivery-evidence.mjs'
import {templateVersion} from './flows.mjs'
import {daguComplete} from './flow-policy.mjs'
import {identityPattern,uuidPattern} from './operator.mjs'
import {pointer} from './audit-graph.mjs'
import {digest as workspaceDigest} from './audit-context.mjs'

const lines = raw => raw.split('\n').filter(s => s.trim()).map(JSON.parse)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const uuid = value => typeof value === 'string' && uuidPattern.test(value)

// A successful stage is specific to one job and one native conversation.
// The Crew task/session is deliberately shared across all stages.
function successful(run,status) {
  const index = run.steps.findIndex(step => step.status === status)
  const start = run.timeline.findLastIndex(e => e.event === 'queued' && e.step <= index+1)
  const job = run.timeline[start]
  if (index < 0 || job?.step !== index+1 || !uuid(job.sessionId) || !uuid(job.jobId)) return
  const events = run.timeline.filter(e => e.jobId === job.jobId)
  if (events.some(e => e.step !== job.step || e.attemptId !== job.jobId || e.sessionId !== job.sessionId ||
      e.agent !== run.steps[index].agent || e.status !== status || e.session !== run.task)) return
  if (events.filter(e => ['queued','running','succeeded','rejected','blocked','failed','approval-rejected'].includes(e.event))
      .map(e => e.event).join() !== 'queued,running,succeeded') return
  const end = run.timeline.findIndex(e => e.jobId === job.jobId && e.event === 'succeeded')
  return {...job,start,end}
}

function completed(run,sha,jobs) {
  if (run.status !== 'completed' || !daguComplete(run) || run.step !== run.steps.length ||
      run.session !== run.task || run.board.status !== 'synced' || run.evidence?.head !== sha ||
      jobs.some((job,i) => !job || (i && job.start <= jobs[i-1].end))) return false
  const last = jobs.at(-1)
  const terminal = run.timeline.filter(e => e.event === 'completed')
  if (terminal.length !== 1 || last.jobId !== run.jobId || last.sessionId !== run.sessionId ||
      terminal[0].step !== run.step || terminal[0].jobId !== run.jobId ||
      run.timeline.indexOf(terminal[0]) <= last.end) return false
  let prior = -Infinity
  for (const e of run.timeline) {
    if (typeof e.at !== 'string' || !Number.isFinite(Date.parse(e.at)) || new Date(e.at).toISOString() !== e.at ||
        Date.parse(e.at) < prior) return false
    prior = Date.parse(e.at)
  }
  return true
}

export function stageReceipts(source,task,sha) {
  const run = JSON.parse(source)
  if (run?.task !== task) throw Error('Invalid task')
  if (run.policy?.strict !== true || run.board?.type !== 'PullRequest') return []
  const binding = flowEvidence(source,task)
  if (binding?.invalid || !binding?.stages || !run.steps.length || run.steps.length > 12 ||
      run.steps.some(s => typeof s.agent !== 'string' || !identityPattern.test(s.agent) ||
        typeof s.status !== 'string' || !identityPattern.test(s.status)) ||
      new Set(run.steps.map(s => s.status)).size !== run.steps.length ||
      run.version !== templateVersion(run.steps,run.after,run.planPattern)) throw Error('Invalid flow')
  const jobs = run.steps.map(s => successful(run,s.status))
  const complete = completed(run,sha,jobs)
  const receipts = []
  for (const stage of ['review','qa']) {
    const record = run.deliveryProofs?.[stage]
    if (!record) continue
    const proof = binding.stages[stage]
    const job = jobs.find(e => e?.status === stage)
    const result = {stage,task:pointer(task),outcome:'unverified'}
    receipts.push(result)
    if (run.board.head !== sha || record.sha !== sha) {
      result.outcome = 'different-head'
      continue
    }
    if (!complete || !proof || proof.sha !== sha || !job || job.jobId !== record.attemptId ||
        run.steps[job.step-1].interactive) continue
    result.attempt = pointer(job.jobId)
    result.at = run.timeline[job.end].at
    if (stage === 'review') {
      if (run.steps.some(s => !['dev','docs','review','qa'].includes(s.status) && !(s.status === 'design' && s.interactive))) continue
      const authors = run.timeline.filter(e => ['dev','docs'].includes(e.status) && e.event === 'running')
      if (!authors.length || authors.some(e => !uuid(e.sessionId) || e.step >= job.step)) continue
      if (authors.some(e => e.sessionId === job.sessionId)) { result.outcome = 'same-session'; continue }
      if (authors.some(e => e.agent.toLowerCase() === job.agent.toLowerCase())) { result.outcome = 'same-role'; continue }
    }
    result.outcome = proof.verdict
  }
  return receipts
}

// Historical, sealed planned queues only. Keep each plan/model cohort separate.
// Replay consumes the pinned facts, never the files in the worker's directory.
function acceptedBatch(name,events,cursor,outcomes,data,rejected) {
  const plan = events[0], through = events.at(-1)?.id
  const at = events.at(-1)?.at
  if (plan?.kind !== 'plan' || typeof plan.model !== 'string' || !plan.model || !plan.steps?.length || plan.steps.length > 100 ||
      typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at ||
      !digest(plan.workspace) || !digest(plan.fingerprint) || !Array.isArray(plan.steps) ||
      events.length > 2000 || events.some(e => e.kind === 'plan' && e !== plan) ||
      cursor?.count !== events.length || !events.every(e => digest(e.previous))) return null
  verifyJournal(name,events,cursor)
  const input = {name,plan,workspace:plan.workspace,tasks:plan.steps}
  const latest = replay(events,outcomes,input,plan.model)
  const observed = measurements(input,events,() => data)
  const feedback = productFeedback(through,new Map([...latest].map(([id,e]) => [id,e.proof])),observed)
  if (data && (!feedback || feedback.incidents.length)) return null
  for (const step of plan.steps) {
    const done = latest.get(step.id)
    if (done?.to !== 'done' || rejected.has(done.id) || !digest(done.revision) || !digest(done.proof) || done.worker === done.review ||
        outcomes.filter(row => row.queue?.name === name && row.queue.plan === plan.id && row.id === done.id).length !== 1 ||
        !(feedback?.verdicts.get(step.id) ?? digest(step.reference))) return null
  }
  if (latest.size !== plan.steps.length) return null
  const turns = events.flatMap((start,i) => ['working','reviewing'].includes(start.to) ? [{start,end:events[i+1]}] : [])
  if (!turns.length || turns.some(({start,end}) => start.task !== end?.task ||
      start.to !== end.from || start.attempt !== end.attempt)) return null
  const {actualCostUSD,turnMs} = totals(turns,observed)
  const {retries,checkMs,interventions} = summarize(events,observed)
  const timed = !events.some(e => [e,e.check,e.preflight].some(value => value?.durationMs < 0))
  const count = latest.size
  const complete = observed.coverage === 'complete' && !!feedback
  return {queue:pointer(name),plan:pointer(plan.id),model:pointer(plan.model),through:pointer(through),at,
    accepted:count,assessed:feedback?.verdicts.size ?? 0,perAccepted:{
    interventions:complete ? observed.interventions.length/count : null,
    rescues:complete ? interventions.assistance/count : null,
    humanSeconds:complete ? interventions.activeSeconds/count : null,
    retries:retries/count,
    executionMs:timed && turnMs !== null && checkMs !== null ? (turnMs+checkMs)/count : null,
    costUSD:actualCostUSD === null ? null : actualCostUSD/count,
  }}
}

async function list(root,folder,suffix) {
  if (!(await lstat(join(root,'.crew'))).isDirectory()) throw Error('Aliased Crew state')
  const path = join(root,'.crew',folder)
  const info = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })
  if (!info) return []
  if (!info.isDirectory()) throw Error('Aliased state')
  const names = []
  let scanned = 0
  for await (const file of await opendir(path)) {
    if (++scanned > 2000) throw Error('Directory limit')
    if (file.name.endsWith(suffix) && identityPattern.test(file.name.slice(0,-suffix.length)))
      names.push(file.name.slice(0,-suffix.length))
  }
  return names.sort()
}

export async function auditReceipts({root:workspace,files,snapshot,context}) {
  const root = context?.base ?? workspace
  const receipts = [], batches = []
  const coverage = {unreadable:0,omitted:0,incomparable:0,omittedFindings:0}
  let budget = 16*1024*1024
  async function read(folder,filename,limit = 2*1024*1024) {
    const parts = ['.crew',folder,filename]
    if (files.has(parts.join('/'))) throw Error('Versioned evidence')
    const raw = await readEvidenceFile(root,parts,Math.min(budget,limit))
    if (raw) budget -= Buffer.byteLength(raw)
    return raw
  }
  async function scan(folder,suffix,visit) {
    try {
      const names = await list(root,folder,suffix)
      coverage.omitted += Math.max(0,names.length-32)
      for (const name of names.slice(0,32)) {
        try { await visit(name) } catch { coverage.unreadable++ }
      }
    } catch { coverage.unreadable++ }
  }
  await scan('flows','.json',async task => {
    const raw = await read('flows',task+'.json')
    receipts.push(...stageReceipts(raw,task,snapshot.sha))
  })
  const history = file => read('history',file)
  async function vetoes() {
    const stem = 'lessons.quarantine'
    const events = lines(await history(stem+'.jsonl') ?? '')
    const cursor = JSON.parse(await history(stem+'.head'))
    if (!events.length && !cursor) return new Set()
    if (cursor?.count !== events.length) throw Error('Incomplete quarantine')
    verifyJournal(stem,events,cursor)
    return rejectedDeliveries(events)
  }
  let outcomes, rejected
  await scan('history','.events.jsonl',async name => {
    outcomes ??= lines(await history('tasks.jsonl') ?? '')
    rejected ??= await vetoes()
    const events = lines(await history(name+'.events.jsonl'))
    if (context?.layout === 'separate' && events[0]?.workspace !== workspaceDigest(workspace)) {
      coverage.incomparable++
      return
    }
    const cursor = JSON.parse(await history(name+'.events.head'))
    const raw = await read('history',name+'.measurements.json',262144)
    const data = raw === null ? null : JSON.parse(raw)
    if (raw !== null && (!data || typeof data !== 'object' || Array.isArray(data))) throw Error('Invalid measurements')
    const batch = acceptedBatch(name,events,cursor,outcomes,data,rejected)
    if (batch) batches.push(batch)
    else coverage.incomparable++
  })
  return {receipts,batches,coverage}
}
