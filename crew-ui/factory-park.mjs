// The one rule about the agent slot, and the record that lets a paused Factory stage give it up. Pure functions: the
// flow record `run.park` is written in flows.mjs under the task claim.

/** An agent is at work, or about to be. A flow that waits for CI or for a person has none. */
export const agentAtWork = run => ['starting','queued','running','advancing','stopping'].includes(run?.status)

/** The decisions that launch an agent again, so that they need the slot first. */
export const launching = ['approve','accept','resume']

/** The park record of exactly this attempt, or null. A missing, old or malformed record is none. */
export function validPark(run) {
  const park = run?.park
  return park?.version === 1 && park.task === run.task && park.jobId === run.jobId && park.step === run.step &&
    park.runId === (run.dagu?.runId ?? null) && typeof park.requestId === 'string' &&
    typeof park.settled?.checkpoint === 'string' && Number.isSafeInteger(park.generation) && park.generation > 0 &&
    ['parked','reserved','dispatched'].includes(park.state) ? park : null
}

/** A person answered this pause, and its stage has not launched yet. */
export const answered = run => {
  const park = validPark(run)
  return park?.state === 'parked' && park.answeredAt ? park : null
}

/** Whether a run counts for the agent slot: only a parked pause that nobody answered gives it up. */
export function holdsSlot(run) {
  if (!agentAtWork(run)) return false
  const park = validPark(run)
  return !(['queued','running'].includes(run.status) && park?.state === 'parked' && !park.answeredAt)
}
