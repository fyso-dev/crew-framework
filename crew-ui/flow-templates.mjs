// The flow templates Crew ships and how a project extends them. Resolving is pure: the project's entry in,
// plain steps out. Pinning, role and policy checks stay in flows.mjs.
import { readFileSync } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { modelPattern } from './operator.mjs'
import { efforts } from './model-routing.mjs'

// A standard is read only when something extends it, so a copy of Crew without templates/ still runs flat flows.
const standards = ['design'], cache = new Map()
function builtin(name) {
  if (!cache.has(name)) {
    const refuse = (code, problem) => {
      throw Object.assign(Error('Invalid flow extension: the Crew template ' + name + ' ' + problem), {code})
    }
    try {
      const template = JSON.parse(readFileSync(new URL('../templates/flows/' + name + '.json', import.meta.url), 'utf8'))
      if (!validPlan(template?.plan) || !Array.isArray(template.steps) ||
          !template.steps.every(step => plain(step) && typeof step.status === 'string' && typeof step.agent === 'string'))
        throw Error('Unexpected shape')
      cache.set(name, template)
    } catch (error) {
      if (error.code === 'ENOENT') refuse('template_missing', 'is not available in this installation')
      refuse('template_unreadable', 'is damaged or unreadable')
    }
  }
  return structuredClone(cache.get(name))
}
export const builtinTemplates = () => Object.fromEntries(standards.map(name => [name, builtin(name)]))
/** Where an interactive flat template keeps its plan; the design standard names the same path. */
export const defaultPlan = '.crew/design/{task}/plan.md'
export const planFor = (pattern, task) => pattern.replaceAll('{task}', task)

const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
export const isExtension = spec => plain(spec) && Object.hasOwn(spec, 'extends')

/** At most one stage talks with a person, and it comes before any stage that changes code. */
export function interactiveProblem(steps) {
  const talk = steps.findIndex(step => step.interactive)
  if (talk < 0) return ''
  if (steps.filter(step => step.interactive).length > 1) return 'only one interactive stage is allowed'
  const code = steps.findIndex(step => step.status === 'dev')
  return code >= 0 && code <= talk ? 'the interactive stage must come before dev' : ''
}

/** At most one stage writes the plan on its own, and it comes before any stage that changes code. Nobody answers it. */
export function planStageProblem(steps) {
  const at = steps.findIndex(step => step.plan)
  if (at < 0) return ''
  if (steps.filter(step => step.plan).length > 1) return 'only one plan stage is allowed'
  if (steps[at].interactive || steps[at].engine !== undefined) return 'the plan stage cannot be interactive or use an engine'
  const code = steps.findIndex(step => step.status === 'dev' || step.engine !== undefined)
  return code >= 0 && code <= at ? 'the plan stage must come before dev and any Factory stage' : ''
}

const options = ['extends', 'stages', 'steps', 'plan', 'after']
const fields = ['agent', 'instruction', 'append', 'retryable', 'onRejected', 'maxReturns', 'smallFixes', 'interactive', 'model', 'effort', 'engine', 'fallback', 'plan', 'resultSchema']

const validPlan = plan => typeof plan === 'string' && plan.length <= 200 && !/[\u0000-\u001f\u007f\\]|^[A-Za-z]:/.test(plan) &&
  plan.split('/').every(part => part && part !== '.' && part !== '..') && !/[{}]/.test(plan.replaceAll('{task}', ''))

export function resolveTemplate(spec) {
  const fail = reason => { throw Error('Invalid flow extension: ' + reason) }
  if (!plain(spec)) fail('expected an object')
  const unknown = Object.keys(spec).find(key => !options.includes(key))
  if (unknown !== undefined) fail('unknown option ' + unknown)
  if (!standards.includes(spec.extends)) fail('unknown base template')
  const base = builtin(spec.extends)
  const changes = spec.steps === undefined ? {} : spec.steps
  if (!plain(changes)) fail('steps must map each stage to its changes')
  const standard = new Map(base.steps.map(step => [step.status, step]))
  const stages = spec.stages === undefined ? [...standard.keys()] : spec.stages
  if (!Array.isArray(stages) || !stages.length || stages.some(stage => typeof stage !== 'string' || !stage))
    fail('stages must list the stage names in order')
  if (stages.length > 12) fail('a flow has at most 12 stages')
  if (new Set(stages).size !== stages.length) fail('duplicate stage')
  const stray = Object.keys(changes).find(key => !stages.includes(key))
  if (stray !== undefined) fail('unknown stage ' + stray)

  const steps = stages.map(status => {
    const change = Object.hasOwn(changes, status) ? changes[status] : undefined
    const original = standard.get(status)
    if (!original && change === undefined) fail('unknown stage ' + status)
    if (change !== undefined && !plain(change)) fail('the changes of ' + status + ' must be an object')
    const extra = Object.keys(change ?? {}).find(key => !fields.includes(key))
    if (extra !== undefined) fail('unknown field ' + extra + ' in ' + status)
    for (const key of ['instruction', 'append']) {
      const value = change?.[key]
      if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 500))
        fail(key + ' of ' + status + ' must have 1 to 500 characters')
    }
    const {append, ...replaced} = change ?? {}
    const step = {...original, ...replaced, status}
    if (typeof step.agent !== 'string' || !step.agent) fail(status + ' needs an agent')
    if (step.model !== undefined && (typeof step.model !== 'string' || !modelPattern.test(step.model)))
      fail('invalid model of ' + status)
    if (step.effort !== undefined && !efforts.includes(step.effort))
      fail('invalid effort of ' + status + ': supported efforts: ' + efforts.join(', '))
    if (step.interactive !== undefined && typeof step.interactive !== 'boolean') fail('interactive of ' + status + ' must be true or false')
    if (step.plan !== undefined && typeof step.plan !== 'boolean') fail('plan of ' + status + ' must be true or false')
    if (append !== undefined) {
      if (!step.instruction) fail('append of ' + status + ' needs an instruction to add to')
      step.instruction += '\n' + append
    }
    return step
  })
  for (const [index, {status, onRejected}] of steps.entries()) {
    if (onRejected !== undefined && !stages.slice(0, index).includes(onRejected))
      fail(status + ' returns to ' + onRejected + ', which is not an earlier stage')
  }
  const problem = interactiveProblem(steps) || planStageProblem(steps)
  if (problem) fail(problem)
  const plan = spec.plan === undefined ? base.plan : spec.plan
  if (!validPlan(plan)) fail('plan must be a relative path inside the task, with no "." or ".." and only {task} as placeholder')
  return {steps, after:spec.after, plan, extends:spec.extends}
}

/** Marks an open run of an extended template, so its roles can be found without reading every run file.
 * flows.mjs writes it before pinning the run and removes it when the run completes. */
export const pinnedMark = (state, task) => join(state, 'flows', 'pinned', task)

async function privateJson(path, limit) {
  const info = await lstat(path)
  if (!info.isFile() || info.size > limit) throw Error('Unsupported file')
  return JSON.parse(await readFile(path, 'utf8'))
}

/**
 * The roles and statuses in use beyond the standard ones: by the project's current extensions, and by open runs
 * already pinned from one, which must finish however flows.json changes. Projects that never launched an extended
 * template have no mark folder, and a completed run has no mark, so only open extended runs are ever parsed.
 */
export async function extensionUse(state) {
  const roles = new Set(), statuses = new Set()
  const add = steps => {
    for (const step of steps) {
      roles.add(step.agent)
      statuses.add(step.status)
    }
  }
  try {
    for (const spec of Object.values(await privateJson(join(state, 'flows.json'), 262144))) {
      if (!isExtension(spec)) continue
      try { add(resolveTemplate(spec).steps) }
      catch { /* One broken entry adds nothing. */ }
    }
  } catch { /* No readable definitions: nothing to add. */ }
  for (const task of await readdir(join(state, 'flows', 'pinned')).catch(() => [])) {
    try {
      const run = await privateJson(join(state, 'flows', task + '.json'), 2097152)
      // A crash can leave the mark of a run that already completed or was never written.
      if (run.planPattern && run.status !== 'completed') add(run.steps)
    } catch { /* No readable run: nothing to add. */ }
  }
  return {roles, statuses}
}
