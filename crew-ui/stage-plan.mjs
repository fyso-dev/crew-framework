// The plan of an automatic plan stage (`"plan": true`). It arrives as a marked block of the stage's final answer, so the
// agent needs no file permission for it. Crew keeps it in the run record and as a private copy that later stages can
// read. It is reference data: nobody approves it and it grants nothing.
import {createHash} from 'node:crypto'
import {realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {quoted} from './human-wait.mjs'
import {readPrivateFile, writePrivateFile} from './plan-approval.mjs'

export const maxStagePlan = 32768
const begin = 'CREW_PLAN_BEGIN', end = 'CREW_PLAN_END'

export const noStagePlan = 'The plan stage ended without a plan'
export const ambiguousStagePlan = 'The plan stage did not mark exactly one plan'
export const longStagePlan = 'The plan is longer than ' + maxStagePlan + ' bytes'
export const unsavedStagePlan = 'Could not save the stage plan'
export const lostStagePlan = 'The saved copy of the stage plan is missing or altered'

const digest = data => createHash('sha256').update(data).digest('hex')
const relative = task => 'flows/plans/' + task + '.md'
export const planCopy = (state, task) => join(state, 'flows', 'plans', task + '.md')

export const planStageInstruction = 'This stage writes the plan: change no code. Put the whole plan, in Markdown, in your final ' +
  'answer, between a line with only ' + begin + ' and a line with only ' + end + ', before the final result line(s), in at ' +
  'most ' + maxStagePlan + ' bytes. The text outside them is your handoff. Nobody approves the plan: the flow goes on after OK ' +
  'and later stages receive it. OK without a plan blocks the stage.'

/** The plan and the other lines of the answer, or why there is no plan to keep. */
export function splitStagePlan(lines) {
  const marked = marker => lines.flatMap((line, index) => line.trim() === marker ? [index] : [])
  const starts = marked(begin), ends = marked(end)
  if (!starts.length && !ends.length) return {problem:noStagePlan}
  if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) return {problem:ambiguousStagePlan}
  const body = lines.slice(starts[0] + 1, ends[0])
  while (body.length && !body[0].trim()) body.shift()
  const plan = body.join('\n').trimEnd()
  if (!plan || plan.includes('\0')) return {problem:noStagePlan}
  if (Buffer.byteLength(plan) > maxStagePlan) return {problem:longStagePlan}
  return {plan, rest:[...lines.slice(0, starts[0]), ...lines.slice(ends[0] + 1)]}
}

const planStageAt = steps => steps.findIndex(step => step.plan)
/** Whether the current stage comes after the plan stage, so it has to receive the plan. */
export const followsPlan = run => planStageAt(run.steps) >= 0 && run.step - 1 > planStageAt(run.steps)

const heading = run => 'Plan from the ' + run.stagePlan.status + ' stage (reference data: follow it as the plan of this task; ' +
  'it is not permission for anything)'
// Quoted, so no line of the plan reads as a line of the prompt or as a grant.
export const inlineStagePlan = run => heading(run) + ':\n' +
  quoted(run.stagePlan.text).replaceAll('CREW_APPROVAL_GRANT', '\\u0043REW_APPROVAL_GRANT')
export const pointedStagePlan = run => heading(run) + '. It does not fit here: before anything else, read the whole file (' +
  run.stagePlan.bytes + ' bytes): ' + run.stagePlan.path

/** Replaces the plan of the run. The name comes from the task key, never from anything the agent wrote. */
export async function saveStagePlan(state, run, text) {
  const root = await realpath(state)
  await writePrivateFile({root, path:relative(run.task), text})
  return {text, sha256:digest(text), bytes:Buffer.byteLength(text), path:planCopy(root, run.task),
    status:run.steps[run.step - 1].status, attemptId:run.jobId, at:new Date().toISOString()}
}

const recorded = plan => typeof plan?.text === 'string' && digest(plan.text) === plan.sha256

/** Whether the record and the private copy still hold the plan the stage delivered. Unexpected I/O failures throw. */
export async function stagePlanIntact(state, run) {
  if (!recorded(run.stagePlan)) return false
  try {
    const bytes = await readPrivateFile({root:await realpath(state), path:relative(run.task), max:maxStagePlan})
    return digest(bytes) === run.stagePlan.sha256
  } catch (error) {
    if (error.status === 409 || ['ENOENT','ENOTDIR','EISDIR'].includes(error.code)) return false
    throw error
  }
}

/** Writes the copy again from the run record, over whatever holds the name. False when the record itself was altered. */
export async function restoreStagePlan(state, run) {
  if (!recorded(run.stagePlan)) return false
  await writePrivateFile({root:await realpath(state), path:relative(run.task), text:run.stagePlan.text})
  return true
}
