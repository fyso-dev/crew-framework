import { join } from 'node:path'
import { readStateFile } from './state-root.mjs'
import { records } from './queue-journal.mjs'
import { digest, replay } from './queue-evidence.mjs'
import { stagedRevision } from './queue-work.mjs'
import { pilotReport } from './queue-pilot.mjs'

const launch = e => e.to === 'working' || e.to === 'reviewing'
const role = e => e.to === 'working' ? e.worker : 'reviewer'
const count = (rows,to) => rows.filter(e => e.to === to).length
const kinds = ['approval','assistance','consultation']

// Charges and human activity are external observations. Neither the model
// nor the absence of a channel can establish zero cost or zero assistance.
function measurements(input,events) {
  const unknown = source => ({source,charges:new Map(),coverage:'unknown',interventions:[]})
  try {
    const raw = readStateFile(join(input.history,input.name+'.measurements.json'),{optional:true})
    if (raw === null) return unknown('unmeasured')
    if (Buffer.byteLength(raw) > 262144) return unknown('invalid')
    const {plan,through,charges=[],coverage,interventions=[],assessments=[],incidents=[]} = JSON.parse(raw)
    const costs = new Map()
    if (plan !== input.plan.id || (through !== undefined && through !== events.at(-1).id) ||
        !Array.isArray(charges) || !Array.isArray(interventions) ||
        !['complete','partial',undefined].includes(coverage)) return unknown('invalid')
    const ids = new Set(events.filter(launch).map(e => e.id))
    for (const {event,usd} of charges) {
      if (!ids.has(event) || costs.has(event) || !Number.isFinite(usd) || usd < 0 || usd > 1e9) return unknown('invalid')
      costs.set(event,usd)
    }
    if (interventions.some(row => !input.tasks.some(task => task.id === row.task) ||
        !kinds.includes(row.kind) || !Number.isSafeInteger(row.seconds) || row.seconds < 0 || row.seconds > 86400)) {
      return unknown('invalid')
    }
    return {source:'operator-reported',charges:costs,coverage:coverage ?? 'unknown',interventions,
      through,assessments,incidents}
  } catch { return unknown('invalid') }
}

function summarize(events,observations,task) {
  const selected = task ? events.filter(e => e.task === task) : events
  const counted = observations.interventions.filter(e => !task || e.task === task)
  const complete = observations.coverage === 'complete'
  const interventions = Object.fromEntries(kinds.map(kind =>
    [kind,complete ? counted.filter(e => e.kind === kind).length : null]))
  interventions.activeSeconds = complete ? counted.reduce((total,e) => total+e.seconds,0) : null
  const checks = selected.flatMap(e => [e.preflight,e.from === 'checking' ? e.check : null]).filter(Boolean)
  return {attempts:count(selected,'working'),retries:count(selected,'retry'),reviews:count(selected,'reviewing'),
    checks:checks.length,preflights:selected.filter(e => e.preflight).length,interventions,
    checkMs:checks.every(c => Number.isFinite(c.durationMs)) ? checks.reduce((n,c) => n+c.durationMs,0) : null}
}

function totals(turns,observations) {
  let tokens = 0, measured = 0, usd = 0, priced = 0, duration = 0, timed = 0
  for (const {start,end} of turns) {
    const usage = end?.usage
    if (Number.isSafeInteger(usage?.input_tokens) && Number.isSafeInteger(usage.output_tokens)) {
      measured++
      tokens += usage.input_tokens + usage.output_tokens
    }
    if (Number.isFinite(end?.durationMs)) { timed++; duration += end.durationMs }
    if (observations.charges.has(start.id)) { priced++; usd += observations.charges.get(start.id) }
  }
  const toolRuns = turns.filter(t => t.start.to === 'working' && t.start.tool).length
  const modelTurns = turns.length - toolRuns
  return {turns:turns.length,toolRuns,modelTurns,turnMs:timed === turns.length ? duration : null,
    tokens:measured === modelTurns && turns.length ? tokens : null,measuredTurns:measured,
    knownCostUSD:priced ? usd : null,actualCostUSD:priced === turns.length && priced ? usd : null,pricedTurns:priced}
}

function matches(history,task,event) {
  try {
    if (event.to === 'done' || (event.to === 'approved' && digest(task) === event.revision)) {
      return digest(task) === event.revision
    }
    if (['checking','review','reviewing','approved'].includes(event.to)) {
      return stagedRevision(history,task,event) === event.revision
    }
    return true
  } catch { return false }
}

export function planReport(input,identity,{events},action) {
  const plan = events.findLast(e => e.kind === 'plan')
  if (!plan) return {status:'blocked',reason:'unplanned'}
  if (plan.fingerprint !== input.fingerprint) return {status:'blocked',reason:'revision-required'}
  input.plan = plan
  const outcomes = records(join(input.history,'tasks.jsonl'))
  const current = replay(events,outcomes,input,identity.model)
  const observed = measurements(input,events)
  const turns = events.flatMap((start,i) => launch(start) ? [{start,end:events[i+1]}] : [])
  const actors = [...new Set(turns.map(t => role(t.start)))]
  const roles = Object.fromEntries(actors.map(actor => [actor,{
    ...totals(turns.filter(t => role(t.start) === actor),observed),
    delivered:events.filter(e => e.to === 'done' && e.worker === actor).length,
    approvals:events.filter(e => e.to === 'approved' && e.review === actor).length,
    corrections:events.filter(e => e.to === 'working' && e.worker === actor && e.number === 2).length,
  }]))
  const criteria = []
  for (const step of plan.steps) {
    const task = input.tasks.find(t => t.id === step.id)
    const last = current.get(step.id)
    const waiting = step.after.filter(id => !criteria.some(s => s.id === id && s.state === 'done'))
    const stale = last && !matches(input.history,task,last)
    const reason = stale ? 'stale-work' : step.reason ?? last?.reason
    const state = stale || step.reason ? 'blocked' : waiting.length ? 'waiting' : last?.to ?? 'ready'
    const version = last?.version ?? plan.version
    const boundary = events.findLastIndex(e => e.kind === 'plan' && e.invalidated.includes(step.id))
    const rows = events.slice(boundary+1).filter(e => e.task === step.id)
    const owned = turns.filter(t => rows.includes(t.start))
    const approval = state === 'done' ? {attempt:last.attempt,proof:last.proof,revision:last.revision,
      reviewer:last.review,decision:last.decision,event:last.id} : null
    criteria.push({id:step.id,requirement:task.goal,version,state,reason,waiting,worker:last?.worker ?? step.worker,
      inputs:task.inputs,files:task.files,after:task.after,context:task.context,
      learning:rows.find(e => e.to === 'working')?.learning ?? null,
      reference:step.reference ? (approval ? 'matched' : reason === 'reference-mismatch' ? 'mismatch' : 'pending') : null,
      check:last?.check ?? null,approval,tool:last?.tool ?? null,lesson:last?.reuse ?? null,
      ...totals(owned,observed),...summarize(rows,observed,step.id)})
  }
  const accepted = criteria.filter(task => task.state === 'done').length
  const remaining = Math.max(0,plan.maxTurns - turns.length)
  const status = accepted === criteria.length ? 'complete' : criteria.some(task => task.state === 'blocked')
    ? 'blocked' : !turns.length ? 'planned' : 'paused'
  if (!input.unchanged()) return {status:'blocked',reason:'inputs-changed'}
  const report = {name:input.name,status,accepted,remaining,criteria,roles,through:events.at(-1).id,
    plan:{id:plan.id,version:plan.version,author:plan.author,parent:plan.parent,reason:plan.reason,
      invalidated:plan.invalidated,maxTurns:plan.maxTurns,model:plan.model},
    ...totals(turns,observed),...summarize(events,observed),
    measurements:observed.source,coverage:observed.coverage}
  return action === 'pilot' ? pilotReport(report,events,observed) : report
}
