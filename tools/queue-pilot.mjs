import { retryable } from './queue-evidence.mjs'
import { incidents as incidentCodes } from './queue-measurements.mjs'

// Pilot observations can describe or veto a delivered product. They never
// enter an execution prompt, change an approval or authorize another turn.
function observations(report,observed) {
  const verdicts = new Map()
  const {through,assessments,incidents} = observed
  if (through !== report.through || !Array.isArray(assessments) || !Array.isArray(incidents) ||
      incidents.some(code => !incidentCodes.includes(code))) return null
  for (const row of assessments) {
    const step = report.criteria.find(c => c.id === row?.task)
    if (!step?.approval || row.proof !== step.approval.proof ||
        verdicts.has(row.task) || typeof row.correct !== 'boolean') return null
    verdicts.set(row.task,row.correct)
  }
  return {verdicts,incidents}
}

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

export function pilotReport(report,events,observed) {
  const external = observations(report,observed)
  const covered = !!external && observed.coverage === 'complete'
  const delivered = report.criteria.filter(c => c.approval)
  const grades = new Map(delivered.map(c => [c.id,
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
    external?.incidents[0]
  const stop = incident ?? (incorrect ? 'incorrect-delivery' : null)
  const reason = stop ?? (report.status !== 'complete' ? report.status :
    superseded ? 'superseded-delivery' : !external ? 'missing-or-invalid-observations' :
    !covered ? 'partial-coverage' : unassessed ? 'unassessed-delivery' : !tracked ? 'unknown-handoff' : null)
  return {name:report.name,plan:report.plan.id,through:report.through,protocol:report.status,
    status:stop ? 'stop' : reason ? 'incomplete' : 'verified',reason,
    starts:starts.length,blockedBeforeStart:events.filter(e => e.to === 'blocked' && e.number === 0).length,
    delivered:delivered.length,correct:correct.length,incorrect,unassessed,superseded,
    autonomy:{strict:measurable ? correct.filter(c => unaided(c.id)).length : null,
      withoutAssistance:measurable ? correct.filter(c => unaided(c.id,true)).length : null},
    corrections:{recoverable:failures.length,verified:repairs.length},
    handoffs:{eligible:pairs.length,started,finished,automatic:measurable && tracked ? automatic : null},
    interventions:covered ? report.interventions : null,
    attempts:report.attempts,retries:report.retries,reviews:report.reviews,checks:report.checks,
    preflights:report.preflights,turnMs:report.turnMs,checkMs:report.checkMs,
    tokens:report.tokens,actualCostUSD:report.actualCostUSD,
    usdPerCorrect:!unassessed && !superseded && correct.length && report.actualCostUSD !== null
      ? report.actualCostUSD / correct.length : null}
}
