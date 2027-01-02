import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const mandate = { engine: 'factory', commit: 'local' }
const trusted = info => (!process.getuid || info.uid === process.getuid()) && !(info.mode & 0o022)

export const deliveryTools = ['crew_status','ui_snapshot','crew_save_flow','crew_start_flow','crew_wait_flow','crew_commit_flow',
  'crew_run_flow_chain','crew_continue_flow_chain']

export const deliveryHelp = [
  'Global operator. The owner requires Factory for all code and local delivery. This overrides general operator capabilities.',
  'Only Read, Glob, Grep and the listed Crew tools are available. No shell, edits, delegation, scheduling, approval or push.',
  'Read .crew/factory.json for scope, checks and approval. Inspect ui_snapshot({view:"flows"}) and crew_status. Reuse matching runs or templates.',
  'If needed use crew_save_flow with mode "create" and after:[]. Choose status from the exact keys of delivery.stages and agent from the corresponding list. Follow delivery.allowedPaths when present. Use exactly one Factory stage first. Only matching owner checks can follow as local steps. For additional Factory changes, use separate tasks and commit each before starting the next.',
  'For multiple dependent tasks, call crew_run_flow_chain once with one reusable flow and all ordered tasks. Each task needs a distinct task key and a concise prompt. Crew waits for checks and review and commits each approved task locally before starting the next. If waiting, call crew_continue_flow_chain with that same chainId until completed or blocked. Do not launch or commit those tasks separately.',
  'For a single task, use crew_start_flow with flow, a new task key and a concise prompt. Keep each goal and acceptance criteria well below 1800 UTF-8 bytes. Wait with crew_wait_flow on the returned task and runId. Repeat after a timeout on that same run.',
  'On approval or a blocker, report the exact next step in Crew. Never override the owner. For a completed standalone run use crew_commit_flow with the exact task and runId. Report each commit, review and checksPassed for that tree. Count Factory commands. Name individual test cases only with separate evidence. Never request a manual repeat of confirmed checks.',
].join('\n')

// Only the project owner can grant the local commit capability. Never infer it from a prompt or MCP input.
export async function operatorDelivery(state) {
  let file
  try {
    file = await open(join(state, 'factory.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error()
    const config = JSON.parse(await file.readFile('utf8'))
    if (!Object.hasOwn(config ?? {}, 'operatorDelivery')) return null
    const dir = await lstat(state)
    if (!dir.isDirectory() || !trusted(dir) || !trusted(info) || info.nlink !== 1 ||
        !isDeepStrictEqual(config.operatorDelivery, mandate)) throw new Error()
    return config.operatorDelivery
  } catch (error) {
    if (!file && error.code === 'ENOENT') return null
    throw new Error('Invalid or unsafe .crew/factory.json operatorDelivery policy.')
  } finally {
    await file?.close()
  }
}

// Use the same rules for creating a template and for launching an existing one.
export async function checkDeliveryFlow(state, {steps, after, plan}, pinned) {
  if (!Array.isArray(steps) || steps[0]?.engine !== 'factory' || !Array.isArray(after) || after.length || plan !== undefined)
    throw Error('Factory delivery requires a Factory stage first and after:[] without a separate plan.')
  const {factoryPolicy} = await import('./factory-target.mjs')
  const {taskPolicy} = await import('../factory/src/inbox.js')
  const {task} = await factoryPolicy(state)
  const {scope,checks,pullRequest} = taskPolicy(task)
  if (!scope) throw Error('Factory delivery requires task.scope in .crew/factory.json.')
  if (pullRequest || !checks?.length) throw Error('Local delivery requires a development policy with checks.')
  const {readWorkflow} = await import('./task-status.mjs')
  const {localStages = {}} = await readWorkflow(state)
  for (const [index, step] of steps.entries()) {
    if (!step || Object.keys(step).some(key => !['status','agent','engine','instruction'].includes(key)))
      throw Error('Use only status, agent, engine and optional instruction for a Factory delivery stage.')
    if (index === 0) continue
    if (step.engine === 'factory')
      throw Error('Use exactly one Factory stage per local delivery. Use separate tasks with one commit each for additional Factory work.')
    if (step.engine !== 'local' || !Object.hasOwn(localStages,step.status) ||
        (pinned !== undefined && !isDeepStrictEqual(pinned[step.status],localStages[step.status])) ||
        !checks.some(check => isDeepStrictEqual(check,localStages[step.status])))
      throw Error('After the Factory stage, only local commands already configured as Factory checks are allowed.')
  }
}
