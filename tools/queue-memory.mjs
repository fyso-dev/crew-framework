import { journal } from './queue-journal.mjs'
import { validId } from './queue-check.mjs'
import { feedbackVeto } from './queue-measurements.mjs'
import { improved, passed, strategy } from './queue-evidence.mjs'

// History locates a possible lesson. Select a strategy and an actor only
// from the original verified attempt. Never copy text into an instruction.
export function evidence(row,scope,check,retired,load,history) {
  const source = row.queue
  if (retired.has(row.id)) return {reason:retired.get(row.id)}
  if (source?.scope !== scope) return {reason:'different-context'}
  if (row.status === 'resolved' && row.lesson?.scope === 'local' && source.strategy === strategy &&
      validId(row.id) && validId(source.name)) {
    try {
      const events = load(source.name)
      const index = events.findIndex(e => e.id === row.id && e.task === source.task && e.attempt === source.attempt)
      const done = events[index]
      if (!done) return {reason:'unverified'}
      check ??= done.check?.check // There is no target check during text recall.
      const approval = done.plan ? events[index-1] : done
      const step = done.plan && events.find(e => e.kind === 'plan' && e.id === done.plan)
        ?.steps.find(s => s.id === done.task)
      if (done.plan && (step?.scope !== scope || step.check !== check)) return {reason:'unverified'}
      if (done?.to === 'done' && done.learn && done.scope === scope && done.proof === source.proof &&
          done.review === 'reviewer' && done.decision === 'approve' && passed(done,check,step?.reference) && improved(events,done) &&
          approval.from === 'reviewing' && approval.decision === 'approve' && approval.proof === done.proof &&
          approval.attempt === done.attempt && approval.worker === done.worker) {
        const reason = done.plan && feedbackVeto(history,source.name,events,index)
        return reason ? {reason} : {done,step}
      }
    } catch { /* Ignore unreadable or incomplete sources. */ }
  }
  return {reason:'unverified'}
}

export function ineligible(step,{done,step:source}) {
  // The goal and test may be shared by several steps with different semantics.
  if (step.requirementHash && source?.requirementHash !== step.requirementHash) {
    return source?.requirementHash ? 'different-requirement' : 'unverified-requirement'
  }
  const grant = step.grants.find(g => g.name === done.worker)
  if (!grant) return 'worker-unavailable'
  if (grant.tool?.proof !== done.tool?.proof) return 'worker-changed'
}

// Decide at dispatch, since an operator may create or remove a draft after
// planning. A skipped lesson cannot be retired as a failed reuse.
export function reuseDecision(step,lesson,original) {
  const mode = step.reuse?.mode ?? 'both'
  const draft = !original.startsWith('absent-')
  const selected = step.memory?.selected
  const result = {mode,draft,source:selected ?? lesson?.id ?? null,diagnostic:false,preferred:false}
  if (mode === 'off') return {...result,reason:'disabled'}
  if (!lesson) return {...result,reason:selected ? 'source-unavailable' : 'no-match'}
  if (!draft && step.reuse?.draftOnly) return {...result,reason:'missing-draft'}
  // A lesson earned since the plan was made can only add a diagnostic.
  // It cannot silently replace a worker in a frozen plan.
  result.preferred = Boolean(selected && step.worker !== step.eligible[0])
  result.diagnostic = mode !== 'worker'
  if (!result.preferred && !result.diagnostic) result.reason = 'unchanged-worker'
  return result
}

export function chooseTeam(input, outcomes, retired, events) {
  const lessons = outcomes.filter(row => row.queue?.strategy === strategy).reverse()
  const cache = new Map([[input.name,events]])
  const load = name => {
    if (!cache.has(name)) cache.set(name,journal(input.history,name).events)
    return cache.get(name)
  }
  for (const step of input.steps) {
    const memory = {considered:lessons.length,selected:null,skipped:{},examples:[]}
    if (step.reuse?.mode === 'off') {
      if (lessons.length) memory.skipped.disabled = lessons.length
      step.memory = memory
      continue
    }
    for (const row of lessons) {
      const result = evidence(row,step.scope,step.check,retired,load,input.history)
      let reason = result.reason ?? ineligible(step,result)
      if (!reason && memory.selected) reason = 'earlier'
      if (reason) {
        memory.skipped[reason] = (memory.skipped[reason] ?? 0) + 1
        if (memory.examples.length < 8 && validId(row.id)) memory.examples.push({id:row.id,reason})
      } else {
        memory.selected = row.id
        if (step.reuse?.mode !== 'diagnostic') {
          step.worker = result.done.worker
          step.selection = 'verified-correction'
        }
      }
    }
    step.memory = memory
  }
}
