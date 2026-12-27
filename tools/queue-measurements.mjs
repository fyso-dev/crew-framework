import { join } from 'node:path'
import { readStateFile } from './state-root.mjs'

export const kinds = ['approval','assistance','consultation']
export const incidentCodes = ['duplicate-effect','scope-violation']

export function readMeasurements(history,name) {
  const raw = readStateFile(join(history,name+'.measurements.json'),{optional:true})
  if (raw === null) return null
  if (Buffer.byteLength(raw) > 262144) throw Error('Invalid measurements')
  const data = JSON.parse(raw)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid measurements')
  return data
}

export function productFeedback(through,proofs,observed) {
  const verdicts = new Map()
  const {assessments=[],incidents=[]} = observed
  if (through !== observed.through || !Array.isArray(assessments) || !Array.isArray(incidents) ||
      incidents.some(code => !incidentCodes.includes(code))) return null
  for (const row of assessments) {
    if (!proofs.has(row?.task) || row.proof !== proofs.get(row.task) ||
        verdicts.has(row.task) || typeof row.correct !== 'boolean') return null
    verdicts.set(row.task,row.correct)
  }
  return {verdicts,incidents}
}

// A veto can only narrow an existing selection. It remains relevant if
// later events were appended after this exact product was assessed.
export function feedbackVeto(history,name,events,index) {
  const done = events[index]
  const later = events.slice(index+1)
  if (later.some(e => e.kind === 'plan' && e.invalidated.includes(done.task))) return 'superseded'
  const data = readMeasurements(history,name)
  if (!data) return
  const through = events.findIndex(e => e.id === data.through)
  if (through < index) return
  const snapshot = events[through]
  if ((snapshot.kind === 'plan' ? snapshot.id : snapshot.plan) !== data.plan) return
  if (data.incidents?.some(code => incidentCodes.includes(code))) return 'pilot-incident'
  if (data.assessments?.some(row => row?.task === done.task && row.proof === done.proof &&
      row.correct === false)) return 'rejected-product'
}

// Charges and human activity are external observations. Neither the model
// nor the absence of a channel can establish zero cost or zero assistance.
export function measurements(input,events,load = readMeasurements) {
  const unknown = source => ({source,charges:new Map(),coverage:'unknown',interventions:[]})
  try {
    const data = load(input.history,input.name)
    if (!data) return unknown('unmeasured')
    const {plan,through,charges=[],coverage,interventions,assessments=[],incidents=[]} = data
    const costs = new Map()
    if (plan !== input.plan.id || (through !== undefined && through !== events.at(-1).id) ||
        !Array.isArray(charges) || (interventions !== undefined && !Array.isArray(interventions)) ||
        !['complete','partial',undefined].includes(coverage)) return unknown('invalid')
    const ids = new Set(events.filter(e => e.to === 'working' || e.to === 'reviewing').map(e => e.id))
    for (const {event,usd} of charges) {
      if (!ids.has(event) || costs.has(event) || !Number.isFinite(usd) || usd < 0 || usd > 1e9) return unknown('invalid')
      costs.set(event,usd)
    }
    if (interventions?.some(row => !input.tasks.some(task => task.id === row.task) ||
        !kinds.includes(row.kind) || !Number.isSafeInteger(row.seconds) || row.seconds < 0 || row.seconds > 86400)) {
      return unknown('invalid')
    }
    // Omitting this channel is different from observing an empty channel.
    // Individual charges stay bound to their launch even without coverage.
    const pinned = interventions !== undefined && through === events.at(-1).id
    return {source:'operator-reported',charges:costs,coverage:pinned && coverage ? coverage : 'unknown',
      interventions:interventions ?? [],through,assessments,incidents}
  } catch { return unknown('invalid') }
}
