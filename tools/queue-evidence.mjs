import { hash, revision, validId } from './queue-check.mjs'

const terminal = phase => phase === 'done' || phase === 'blocked'
const strategy = 'preflight-check'
const retryable = new Set(['worker-timeout', 'interrupted', 'check-failed', 'reference-mismatch', 'review-changes', 'missing-output', 'transient'])
const digest = task => {
  try { return revision(task) } catch { return null }
}

const edges = {
  ready: ['working','blocked'], working: ['checking', 'retry', 'blocked'], retry: ['working', 'blocked'],
  checking: ['checking', 'review', 'retry', 'blocked'], review: ['reviewing', 'blocked'],
  reviewing: ['checking', 'approved', 'done', 'retry', 'blocked'], approved: ['done','blocked'],
}
const proofFor = (fingerprint, task, attempt, revision, check) =>
  hash(JSON.stringify([fingerprint, task, attempt, revision, check]))

function passed(event, expectedCheck, reference) {
  const { check, revision, proof } = event
  return check?.check === expectedCheck && check.reference === reference && check.exit === 0 && !check.reason &&
    Number.isSafeInteger(check.tests) && check.tests > 0 && check.tests === check.passed &&
    proof === proofFor(event.fingerprint, event.task, event.attempt, revision, check)
}

function improved(events, current) {
  return current.number === 2 && !current.reuse && events.some(e =>
    e.task === current.task && e.plan === current.plan && e.fingerprint === current.fingerprint && e.scope === current.scope &&
    e.from === 'checking' && e.to === 'retry' && e.reason === 'check-failed' && e.check?.exit === 1 &&
    e.check.check === current.check.check && e.check.run !== current.check.run &&
    e.attempt !== current.attempt && e.revision !== current.revision)
}

// A renamed role pointing to the same deterministic recipe cannot change the result.
export function replacement(task, prior) {
  return task.grants.find(g => g.name !== prior.worker &&
    (!prior.tool || g.tool?.proof !== prior.tool.proof))?.name
}

function validTransition(event, prior, task, state) {
  if (!task || event.fingerprint !== state.fingerprint || event.context !== task.context ||
      event.from !== (prior?.to ?? 'ready') || !edges[event.from]?.includes(event.to) ||
      !validId(event.id) || !validId(event.attempt)) return false
  const planned = state.kind === 'plan'
  if (planned) {
    if (event.plan !== state.id || event.version !== state.version || event.scope !== task.scope) return false
    if (event.from === 'ready' && event.to === 'blocked') {
      return !task.worker && event.number === 0 && event.reason === task.reason
    }
    const grant = task.grants.find(role => role.name === event.worker)
    if (!grant || JSON.stringify(grant.tool) !== JSON.stringify(event.tool) || !event.original ||
        (prior && prior.original !== event.original)) return false
    if (event.to === 'working') {
      if (event.declined && (prior || event.reuse || event.declined !== task.memory?.selected)) return false
      const initial = event.declined ? task.eligible[0] : task.worker
      const alternate = prior && state.substitute && replacement(task,prior)
      const expected = alternate || prior?.worker || initial
      if (event.worker !== expected || (prior?.tool && !alternate)) return false
    } else if (prior?.worker !== event.worker) return false
  } else if (event.plan || event.to === 'approved' || event.from === 'approved' ||
      (event.from === 'ready' && event.to === 'blocked')) return false
  // A later transition cannot attach a different source to a delivery.
  if (prior && event.reuse !== prior.reuse) return false
  if (event.to === 'working') return event.attempt !== prior?.attempt && event.number === (prior ? 2 : 1)
  if (event.attempt !== prior.attempt || event.number !== prior.number) return false
  if (event.to === 'retry') return event.number === 1 && retryable.has(event.reason)
  if (event.to === 'blocked') return validId(event.reason)
  if (event.to === 'checking') return event.from === 'working' ||
    (event.resumed && !prior.resumed && prior.revision === event.revision)
  if (event.to === 'done' && event.from !== (planned ? 'approved' : 'reviewing')) return false
  const digest = planned ? task.check : state.checks.get(task.context).digest
  return passed(event,digest,task.reference) && event.revision === prior.revision &&
    (event.to === 'review' || event.proof === prior.proof) &&
    (!['done','approved'].includes(event.to) || (event.decision === 'approve' && event.review === 'reviewer'))
}

// Rebuild the active frontier. A revision may retain a terminal receipt only
// when the criterion, inputs, permissions and all producer keys still match.
function replay(events, outcomes, input, model, scope) {
  const latest = new Map(), finals = new Map(), seen = new Set()
  const mismatch = () => { throw Error('checkpoint-mismatch') }
  let state = input.plan ? null : input
  for (const event of events) {
    if (event.model !== model || seen.has(event.id)) mismatch()
    seen.add(event.id)
    if (event.kind === 'plan') {
      if (!input.plan || event.name !== input.name || event.workspace !== input.workspace ||
          event.parent !== (state?.id ?? null) || event.version !== (state?.version ?? 0)+1 ||
          (state && event.maxTurns > state.maxTurns)) mismatch()
      let resumed = false
      for (const [id,prior] of latest) {
        const previous = state.steps.find(s => s.id === id)
        const keep = event.steps.some(s => s.key === previous.key) && !event.invalidated.includes(id)
        if (!terminal(prior.to)) {
          const resume = event.resume
          if (resumed || resume?.task !== id || resume.event !== prior.id || resume.from !== prior.to ||
              !['checking','review','retry'].includes(prior.to)) mismatch()
          if (!keep) {
            if (prior.to === 'retry' || resume.to !== 'superseded' || !event.invalidated.includes(id)) mismatch()
            latest.delete(id)
            resumed = true
            continue
          }
          if (resume.to !== (prior.to === 'retry' ? 'retry' : 'checking')) mismatch()
          // The linked plan is the transition. It never carries approval proof
          // into the new version. Recheck the same candidate before review.
          latest.set(id,{...prior,to:resume.to,check:undefined,proof:undefined})
          resumed = true
        } else if (!keep) latest.delete(id)
      }
      if (Boolean(event.resume) !== resumed) mismatch()
      state = event
      continue
    }
    const task = (state?.steps ?? state?.tasks)?.find(t => t.id === event.task)
    if (!state || !validTransition(event,latest.get(event.task),task,state) ||
        (event.learn && (event.to !== 'done' || !improved(events,event))) ||
        (!input.plan && event.scope !== scope(task)) || task.after?.some(id => latest.get(id)?.to !== 'done')) mismatch()
    latest.set(event.task,event)
    if (terminal(event.to)) finals.set(event.id,event)
  }
  for (const row of outcomes.filter(row => row.queue?.name === input.name)) {
    const final = finals.get(row.id)
    if (!final || row.queue.task !== final.task || row.queue.attempt !== final.attempt ||
        row.queue.proof !== final.proof || row.status !== (final.to === 'done' ? 'resolved' : 'blocked')) mismatch()
  }
  return latest
}

export { terminal, strategy, retryable, digest, proofFor, passed, improved, validTransition, replay }
