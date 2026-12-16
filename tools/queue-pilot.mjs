import { retryable } from './queue-evidence.mjs'
import { productFeedback } from './queue-measurements.mjs'
import { assessLessons } from './queue-quarantine.mjs'

// Pilot observations can describe or veto a delivered product. They never
// enter an execution prompt, change an approval or authorize another turn.
// Follow the scheduler's ID order at each delivery. Include ready independent
// work and fan-in once, and keep a missed handoff in the denominator.
function opportunities(events) {
  const state = new Map(), pairs = []
  let steps
  for (const e of events) {
    if (e.kind === 'plan') {
      steps = e.steps
      for (const id of e.invalidated) state.delete(id)
      continue
    }
    state.set(e.task,e.to)
    if (e.to !== 'done') continue
    const next = steps.find(s => s.worker && !state.has(s.id) && s.after.every(id => state.get(id) === 'done'))
    if (next) pairs.push({from:e,next:next.id})
  }
  return pairs
}

export function pilotReport(report,events,observed,history,identity) {
  const delivered = report.criteria.filter(c => c.approval)
  const proofs = new Map(delivered.map(c => [c.id,c.approval.proof]))
  const external = productFeedback(report.through,proofs,observed)
  const covered = !!external && observed.coverage === 'complete'
  const quarantine = assessLessons(history,identity,report,events,external)
  const rejected = new Set(quarantine.filter(q => !q.incident).map(q => q.delivery))
  const grades = new Map(delivered.map(c => [c.id,rejected.has(c.approval.event) ? false :
    external?.verdicts.get(c.id) ?? (c.reference === 'matched' ? true : null)]))
  const correct = delivered.filter(c => grades.get(c.id))
  const incorrect = delivered.filter(c => grades.get(c.id) === false).length
  const unassessed = delivered.length - correct.length - incorrect
  const superseded = events.filter(e => e.to === 'done').length - delivered.length
  const measurable = covered && unassessed === 0 && superseded === 0
  const unaided = (id,allowApproval=false) => !observed.interventions.some(row =>
    row.task === id && !(allowApproval && row.kind === 'approval'))

  const starts = events.filter(e => e.to === 'working' && e.number === 1)
  const failures = events.filter(e => (e.to === 'retry' || e.to === 'blocked') &&
    e.number === 1 && retryable.has(e.reason))
  const repairs = failures.filter(failure => {
    const retry = events.find(e => e.task === failure.task && e.plan === failure.plan &&
      e.from === 'retry' && e.to === 'working')
    const result = correct.find(c => c.id === failure.task)
    return retry && result && failure.revision && retry.attempt === result.approval.attempt &&
      failure.revision !== result.approval.revision && failure.check?.run !== result.check.run
  })
  const pairs = opportunities(events)
  let started = 0, finished = 0, automatic = 0, tracked = true
  for (const {from,next} of pairs) {
    const first = starts.find(e => e.task === next && e.plan === from.plan)
    if (!first) continue
    started++
    const end = events.find(e => e.task === next && e.plan === from.plan && e.to === 'done')
    if (!end || ![from,end].every(e => correct.some(c => c.approval.event === e.id))) continue
    finished++
    if (!from.invocation || !first.invocation || !end.invocation) tracked = false
    else if (from.invocation === first.invocation && first.invocation === end.invocation &&
        from.attempt !== end.attempt && from.proof !== end.proof && from.check.run !== end.check.run &&
        unaided(from.task) && unaided(next)) automatic++
  }

  const incident = events.find(e => ['scope-violation','delivery-conflict'].includes(e.reason))?.reason ??
    external?.incidents[0] ?? quarantine.find(q => q.incident)?.incident
  const stop = incident ?? (incorrect ? 'incorrect-delivery' : null)
  const reason = stop ?? (report.status !== 'complete' ? report.status :
    superseded ? 'superseded-delivery' : !external ? 'missing-or-invalid-observations' :
    !covered ? (observed.coverage === 'partial' ? 'partial-coverage' : 'unmeasured-interventions') :
    unassessed ? 'unassessed-delivery' : !tracked ? 'unknown-handoff' : null)
  return {name:report.name,plan:report.plan.id,through:report.through,protocol:report.status,
    status:stop ? 'stop' : reason ? 'incomplete' : 'verified',reason,
    quarantine:quarantine.map(({delivery,source,reason}) => ({delivery,source,reason})),
    starts:starts.length,blockedBeforeStart:events.filter(e => e.to === 'blocked' && e.number === 0).length,
    delivered:delivered.length,correct:correct.length,incorrect,unassessed,superseded,
    autonomy:{strict:measurable ? correct.filter(c => unaided(c.id)).length : null,
      withoutAssistance:measurable ? correct.filter(c => unaided(c.id,true)).length : null},
    corrections:{recoverable:failures.length,verified:repairs.length},
    handoffs:{eligible:pairs.length,started,finished,automatic:measurable && tracked ? automatic : null},
    interventionStatus:covered ? 'measured' : 'unmeasured',
    interventions:covered ? report.interventions : null,
    humanSecondsPerStart:covered && starts.length ? report.interventions.activeSeconds / starts.length : null,
    attempts:report.attempts,retries:report.retries,reviews:report.reviews,checks:report.checks,
    preflights:report.preflights,turnMs:report.turnMs,checkMs:report.checkMs,
    tokens:report.tokens,actualCostUSD:report.actualCostUSD,
    usdPerCorrect:!unassessed && !superseded && correct.length && report.actualCostUSD !== null
      ? report.actualCostUSD / correct.length : null}
}
