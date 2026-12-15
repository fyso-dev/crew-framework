import { journal } from './queue-journal.mjs'
import { validId } from './queue-check.mjs'
import { improved, passed, strategy } from './queue-evidence.mjs'

// History locates a possible lesson. Select a strategy and an actor only
// from the original verified attempt. Never copy text into an instruction.
export function evidence(row,scope,check,retired,load) {
  const source = row.queue
  if (retired.has(row.id)) return {reason:'revoked'}
  if (source?.scope !== scope) return {reason:'different-context'}
  if (row.status === 'resolved' && row.lesson?.scope === 'local' && source.strategy === strategy &&
      validId(row.id) && validId(source.name)) {
    try {
      const events = load(source.name)
      const index = events.findIndex(e => e.id === row.id && e.task === source.task && e.attempt === source.attempt)
      const done = events[index]
      const approval = done.plan ? events[index-1] : done
      const step = done.plan && events.find(e => e.kind === 'plan' && e.id === done.plan)
        ?.steps.find(s => s.id === done.task)
      if (done.plan && (step?.scope !== scope || step.check !== check)) return {reason:'unverified'}
      if (done?.to === 'done' && done.learn && done.scope === scope && done.proof === source.proof &&
          done.review === 'reviewer' && done.decision === 'approve' && passed(done,check,step?.reference) && improved(events,done) &&
          approval.from === 'reviewing' && approval.decision === 'approve' && approval.proof === done.proof &&
          approval.attempt === done.attempt && approval.worker === done.worker) return {done}
    } catch { /* Ignore unreadable or incomplete sources. */ }
  }
  return {reason:'unverified'}
}

export function ineligible(step,done) {
  const grant = step.grants.find(g => g.name === done.worker)
  if (!grant) return 'worker-unavailable'
  if (grant.tool?.proof !== done.tool?.proof) return 'worker-changed'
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
    for (const row of lessons) {
      const result = evidence(row,step.scope,step.check,retired,load)
      let reason = result.reason ?? ineligible(step,result.done)
      if (!reason && memory.selected) reason = 'earlier'
      if (reason) {
        memory.skipped[reason] = (memory.skipped[reason] ?? 0) + 1
        if (memory.examples.length < 8 && validId(row.id)) memory.examples.push({id:row.id,reason})
      } else {
        memory.selected = row.id
        step.worker = result.done.worker
        step.selection = 'verified-correction'
      }
    }
    step.memory = memory
  }
}
