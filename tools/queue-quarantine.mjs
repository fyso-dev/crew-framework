import { randomUUID } from 'node:crypto'
import { validId } from './queue-check.mjs'
import { replay } from './queue-evidence.mjs'
import { journal, quarantineJournal } from './queue-journal.mjs'
import { productFeedback, readMeasurements } from './queue-measurements.mjs'

const stamp = ({agent,session}) => ({id:randomUUID(),at:new Date().toISOString(),agent,session})

// A decision is private, additive and bound to a specific reviewed delivery.
// The operator supplies a grade, never the identity of a lesson to disable.
function quarantineEntries(events) {
  const seen = new Set(), ids = new Set(), holds = new Map(), released = new Map()
  const invalid = () => { throw Error('Invalid quarantine record') }
  const active = () => [...holds.values()].filter(row=>!released.has(row.id))
  function include(row) {
    if (![row.id,row.agent,row.session,row.queue].every(validId) || ids.has(row.id) ||
        !Number.isFinite(Date.parse(row.at)) || !row.previous) invalid()
    ids.add(row.id)
    if (row.action === 'release') {
      if (holds.get(row.hold)?.queue !== row.queue || released.has(row.hold) || !validId(row.reason)) invalid()
      released.set(row.hold,row)
      return
    }
    // Existing linked records predate the action and precaution labels.
    const key = JSON.stringify([row.delivery,row.source,row.reason])
    if ((row.action !== undefined && (row.action !== 'hold' || row.basis !== 'precaution' ||
          row.causality !== 'unproven')) || ![row.source,row.task,row.plan,row.through,row.delivery].every(validId) ||
        !/^[a-f0-9]{64}$/.test(row.proof) ||
        !['rejected-product','rejected-reuse','pilot-incident'].includes(row.reason) ||
        seen.has(key)) invalid()
    seen.add(key)
    holds.set(row.id,row)
  }
  events.forEach(include)
  return {include,active,holds,released,seen}
}

// A release can re-enable a lesson without erasing the delivery's veto.
export function rejectedDeliveries(events) {
  return new Set([...quarantineEntries(events).holds.values()].map(row => row.delivery))
}

function ledger(history) {
  const log = quarantineJournal(history)
  const reasons = new Map()
  const {include,active,holds,released,seen} = quarantineEntries(log.events)
  for (const row of active()) reasons.set(row.source,row.reason)
  function save(row) {
    log.save(row)
    include(row)
  }
  function record(identity,name,plan,through,deliveries,feedback) {
    if (!feedback) return
    for (const done of deliveries) {
      const source = done.learn ? done.id : done.reuse
      if (!source) continue
      const incident = feedback.incidents[0]
      if (!incident && feedback.verdicts.get(done.task) !== false) continue
      const reason = incident ? 'pilot-incident' : done.learn ? 'rejected-product' : 'rejected-reuse'
      // A replay of the same judgment must never undo an authorized release.
      if (seen.has(JSON.stringify([done.id,source,reason]))) continue
      reasons.set(source,reason)
      // Recall, contribution and manual queues can only read the pending veto.
      if (identity) save({...stamp(identity),action:'hold',basis:'precaution',causality:'unproven',
        queue:name,task:done.task,plan,through,delivery:done.id,proof:done.proof,source,reason,incident})
    }
  }
  return {reasons,holds,released,active,record,save}
}

export function activeHolds(input) {
  return ledger(input.history).active().filter(row=>row.queue===input.name)
    .map(({id,task,delivery,proof,source,reason})=>({id,task,delivery,proof,source,reason,
      basis:'precaution',causality:'unproven'}))
}

// The queue's ordinary compile and lock checks also apply to this action.
// A release concerns one hold. It never changes an incorrect product grade.
export function releaseQuarantine(input,identity,id,reason) {
  if (!input.permissions.includes('release-quarantine')) throw Error('Queue permissions required')
  const log = ledger(input.history)
  const hold = log.holds.get(id)
  if (!hold || hold.queue !== input.name || !validId(reason) || !input.unchanged()) throw Error('invalid-release')
  let row = log.released.get(id)
  if (row && row.reason !== reason) throw Error('invalid-release')
  if (!row) {
    row = {...stamp(identity),action:'release',queue:input.name,hold:id,reason}
    log.save(row)
  }
  const remaining = log.active().filter(h=>h.source===hold.source).length
  return {status:'released',id:row.id,hold:id,source:hold.source,reason,remaining}
}

// Coverage describes the latest head, but a rejection describes a receipt.
// An unrelated task can finish while the judgment waits for the lock.
// A revision that specifically invalidated this delivery ends that window.
function recordSnapshot(log,history,identity,name,knownEvents,receipts) {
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
  const invalidated = new Set(events.slice(through+1).flatMap(e=>e.kind==='plan' ? e.invalidated : []))
  const applicable = deliveries.filter(e=>!invalidated.has(e.task) && (!receipts || receipts.has(e.id)))
  log.record(identity,name,plan.id,data.through,applicable,productFeedback(data.through,proofs,data))
}

export function assessLessons(history,identity,report,events,feedback) {
  const log = ledger(history)
  const receipts = new Set(report.criteria.flatMap(c => c.approval ? [c.approval.event] : []))
  if (feedback) log.record(identity,report.name,report.plan.id,report.through,events.filter(e => receipts.has(e.id)),feedback)
  else recordSnapshot(log,history,identity,report.name,events,receipts)
  return [...log.holds.values()].filter(row => row.queue === report.name && receipts.has(row.delivery))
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
