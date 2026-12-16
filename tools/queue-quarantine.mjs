import { randomUUID } from 'node:crypto'
import { validId } from './queue-check.mjs'
import { replay } from './queue-evidence.mjs'
import { journal, quarantineJournal } from './queue-journal.mjs'
import { productFeedback, readMeasurements } from './queue-measurements.mjs'

// A decision is private, additive and bound to a specific reviewed delivery.
// The operator supplies a grade, never the identity of a lesson to disable.
function ledger(history) {
  const log = quarantineJournal(history)
  const reasons = new Map()
  const seen = new Set()
  function include(row) {
    const key = JSON.stringify([row.delivery,row.source,row.reason])
    if (![row.id,row.source,row.queue,row.task,row.plan,row.through,row.delivery].every(validId) ||
        !/^[a-f0-9]{64}$/.test(row.proof) || !row.previous ||
        !['rejected-product','rejected-reuse','pilot-incident'].includes(row.reason) ||
        seen.has(key)) throw Error('Invalid quarantine record')
    seen.add(key)
    reasons.set(row.source,row.reason)
  }
  log.events.forEach(include)
  function record(identity,name,plan,through,deliveries,feedback) {
    if (!feedback) return
    for (const done of deliveries) {
      const source = done.learn ? done.id : done.reuse
      if (!source) continue
      const incident = feedback.incidents[0]
      if (!incident && feedback.verdicts.get(done.task) !== false) continue
      const reason = incident ? 'pilot-incident' : done.learn ? 'rejected-product' : 'rejected-reuse'
      if (seen.has(JSON.stringify([done.id,source,reason]))) continue
      // Recall and contribution read the same veto without mutating state.
      if (!identity) {
        reasons.set(source,reason)
        continue
      }
      const row = {id:randomUUID(),at:new Date().toISOString(),agent:identity.agent,session:identity.session,
        queue:name,task:done.task,plan,through,delivery:done.id,proof:done.proof,source,reason,incident}
      log.save(row)
      include(row)
    }
  }
  return {reasons,rows:log.events,record}
}

// Coverage describes the latest head, but a rejection describes a receipt.
// Replay only the referenced prefix. A later task may have finished while
// the operator's observation was waiting for the next locked command.
function recordSnapshot(log,history,identity,name,knownEvents) {
  let data
  try { data = readMeasurements(history,name) } catch { return }
  const rejected = Array.isArray(data?.assessments) && data.assessments.some(row => row?.correct === false)
  if (!rejected && !data?.incidents?.length) return
  const events = knownEvents ?? journal(history,name).events
  const through = events.findIndex(e => e.id === data.through)
  if (through < 0) return
  const snapshot = events.slice(0,through+1)
  const plan = snapshot.findLast(e => e.kind === 'plan')
  if (!plan || plan.id !== data.plan) return
  const current = replay(snapshot,[],{name,plan,workspace:plan.workspace},plan.model)
  const deliveries = [...current.values()].filter(e => e.to === 'done')
  const proofs = new Map(deliveries.map(e => [e.task,e.proof]))
  log.record(identity,name,plan.id,data.through,deliveries,productFeedback(data.through,proofs,data))
}

export function assessLessons(history,identity,report,events,feedback) {
  const log = ledger(history)
  const receipts = new Set(report.criteria.flatMap(c => c.approval ? [c.approval.event] : []))
  if (feedback) log.record(identity,report.name,report.plan.id,report.through,events.filter(e => receipts.has(e.id)),feedback)
  else recordSnapshot(log,history,identity,report.name,events)
  return log.rows.filter(row => row.queue === report.name && receipts.has(row.delivery))
}

// A plan or dispatch may be the first command after the operator supplied
// feedback. Under the existing evolution lock, recheck the actual journal
// even if the next team was frozen before that observation arrived.
export function lessonQuarantine(history,outcomes,identity) {
  const log = ledger(history)
  const names = new Set(outcomes.filter(row => row?.queue?.plan && validId(row.queue.name) &&
    (row.queue.strategy || row.reuses?.length)).map(row => row.queue.name))
  for (const name of names) recordSnapshot(log,history,identity,name)
  return log.reasons
}
