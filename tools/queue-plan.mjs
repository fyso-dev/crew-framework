import { randomUUID } from 'node:crypto'
import { hash, queueEnvironment, revision, safeOutputs, validFile, validId } from './queue-check.mjs'
import { join } from 'node:path'
import { journal, records } from './queue-journal.mjs'
import { lessonRestrictions } from './project.mjs'
import { releaseQuarantine } from './queue-quarantine.mjs'
import { digest as artifactDigest, replay, terminal } from './queue-evidence.mjs'
import { discard } from './queue-work.mjs'
import { planReport } from './queue-report.mjs'
import { chooseTeam } from './queue-memory.mjs'
import { readTool, toolDirectory, validName } from './tool-registry.mjs'

const digest = value => hash(JSON.stringify(value))
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const fields = (value,keys) => object(value) && Object.keys(value).every(key => keys.includes(key))
const text = value => typeof value === 'string' && value.trim() && value.length <= 4000 && !value.includes('\0')
const allowed = path => validFile(path) && path.length <= 512 &&
  !path.split('/').some(part => part.startsWith('.') || /^(agents|claude|gemini)\.md$/i.test(part))
const files = paths => Array.isArray(paths) && paths.length <= 100 &&
  new Set(paths).size === paths.length && paths.every(allowed)

function pin(root,tool) {
  try {
    const {active} = readTool(toolDirectory(root),tool.name)
    if (active?.proof === tool.proof) return {name:tool.name,proof:active.proof,revision:active.revision}
  } catch { /* An unavailable definition never falls back to a model run in that role. */ }
  return null
}

function workers({policy,timeoutMs}) {
  const roles = policy.roles ?? {}
  if (!object(roles) || Object.keys(roles).length > 100) throw Error('Invalid roles')
  return Object.keys(roles).sort().map(name => {
    const role = roles[name]
    const limit = role?.timeoutMs ?? timeoutMs
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || name.length > 48 ||
        ['tool-maker','reviewer','autopilot','supervisor'].includes(name) ||
        !fields(role,['capabilities','read','write','timeoutMs','proposeTool','tool']) ||
        (role.tool !== undefined && (!fields(role.tool,['name','proof']) || !validName(role.tool.name) ||
          typeof role.tool.proof !== 'string' || !/^[a-f0-9]{64}$/.test(role.tool.proof))) ||
        !Array.isArray(role.capabilities) || !role.capabilities.length ||
        !role.capabilities.every(c => policy.checks.includes(c)) || !files(role.read) || !files(role.write) ||
        !Number.isInteger(limit) || limit < 500 || limit > timeoutMs ||
        (role.proposeTool !== undefined && typeof role.proposeTool !== 'boolean')) throw Error('Invalid role')
    return {name,...role,timeoutMs:limit}
  })
}

// Exact expected bytes are an operator decision. A configured project must
// cover this entire plan, including any output added by a later revision.
function references({policy,name},producers) {
  const registry = policy.references
  if (registry === undefined) return
  const files = object(registry) && Object.hasOwn(registry,name) && registry[name]
  if (!object(files) || Object.keys(files).length !== producers.size ||
      [...producers.keys()].some(path => !Object.hasOwn(files,path) ||
        typeof files[path] !== 'string' || !/^[a-f0-9]{64}$/.test(files[path]))) {
    throw Error('Invalid queue references')
  }
  return files
}

// These controls affect selection on a subsequent plan, never the final
// acceptance process. Omitted settings preserve older plan keys.
function reusePolicy({reuse,checks}) {
  if (reuse === undefined) return
  if (!fields(reuse,['mode','draftOnly'])) throw Error('Invalid reuse policy')
  const {mode = 'both',draftOnly = []} = reuse
  if (!['off','diagnostic','worker','both'].includes(mode) ||
      !Array.isArray(draftOnly) || new Set(draftOnly).size !== draftOnly.length ||
      !draftOnly.every(id => checks.includes(id))) throw Error('Invalid reuse policy')
  return {mode,draftOnly}
}

// The request names verifiable results. The operator alone supplies roles,
// grants and executable checks. No user-specified order or worker is accepted.
export function compile(environment,identity) {
  const {request,permissions,check,cwd,name} = environment
  if (!permissions.includes('plan')) throw Error('Queue permissions required')
  if (!request || Buffer.byteLength(request) > 262144) throw Error('Expected a request')
  const input = JSON.parse(request)
  if (!fields(input,['objective','criteria','constraints']) || !text(input.objective) ||
      !fields(input.constraints,['maxTurns']) || !Number.isInteger(input.constraints.maxTurns) ||
      input.constraints.maxTurns < 1 || input.constraints.maxTurns > 100 ||
      !Array.isArray(input.criteria) || input.criteria.length < 1 || input.criteria.length > 100) {
    throw Error('Invalid request')
  }
  const {maxTurns} = input.constraints
  const goal = environment.goal.trim() + '\nRequested objective: ' + input.objective
  const roles = workers(environment)
  const pending = new Map()
  const producers = new Map()
  const paths = new Set()
  for (const row of input.criteria) {
    if (!fields(row,['id','requirement','check','inputs','output']) ||
        !validId(row.id) || pending.has(row.id) || !text(row.requirement) || !validId(row.check) ||
        !files(row.inputs) || !allowed(row.output) || producers.has(row.output) ||
        !safeOutputs({files:[...row.inputs,row.output]})) throw Error('Invalid criterion')
    producers.set(row.output,row.id)
    pending.set(row.id,row)
    for (const file of [...row.inputs,row.output]) paths.add(file)
  }
  for (const path of paths) {
    const segments = path.split('/')
    while (segments.length > 1) {
      segments.pop()
      if (paths.has(segments.join('/'))) throw Error('Overlapping paths')
    }
  }
  const expected = references(environment,producers)
  const learning = reusePolicy(environment.policy)
  const external = [...paths].filter(path => !producers.has(path)).sort()
  const snapshots = new Map(external.map(file => [file,revision({files:[file]})]))
  const tasks = [], steps = [], keys = new Map(), pinned = new Map()
  while (pending.size) {
    const id = [...pending.keys()].sort().find(key =>
      pending.get(key).inputs.every(file => !pending.has(producers.get(file))))
    if (!id) throw Error('Cyclic request')
    const {inputs,output,requirement,check:context} = pending.get(id)
    const after = inputs.filter(file => producers.has(file)).map(file => producers.get(file))
    const qualified = roles.filter(r => r.capabilities.includes(context))
    const scoped = qualified.filter(r => r.name !== identity.agent && r.write.includes(output) &&
      inputs.every(file => r.read.includes(file)) && (!r.tool || (permissions.includes('use-tool') && inputs.length === 1)))
    const grants = []
    for (const role of scoped) {
      const tool = role.tool && pin(environment.root,role.tool)
      if (role.tool && !tool) continue
      if (tool) pinned.set(tool.proof,tool)
      grants.push({name:role.name,timeoutMs:role.timeoutMs,tool,
        proposals:environment.proposals && role.proposeTool === true && !tool})
    }
    const eligible = grants.map(role => role.name)
    const reason = eligible.length ? undefined : scoped.length ? 'tool-unavailable' :
      qualified.length ? 'scope-denied' : 'missing-capability'
    const proposal = reason === 'missing-capability' || reason === 'scope-denied'
      ? {kind:'specialist',capabilities:[context],read:inputs,write:[output],
        timeoutMs:environment.timeoutMs,requires:'operator-approval'} : undefined
    const task = {id,goal:requirement,context,inputs,files:[output],after}
    const checkHash = check(context)
    const reference = expected?.[output]
    // Keep a comparable scope across samples while binding the actual
    // reference to this step. Preserve existing unpinned plan fingerprints.
    const scope = digest([cwd,goal,context,checkHash,identity.model,...(reference ? ['reference',requirement] : [])])
    const sources = inputs.map(file => snapshots.get(file) ?? keys.get(producers.get(file)))
    const reuse = learning && {mode:learning.mode,draftOnly:learning.draftOnly.includes(context)}
    const key = digest([name,scope,task,sources,grants,...(reference ? [reference] : []),...(reuse ? [reuse] : [])])
    keys.set(id,key)
    steps.push({id,context,inputs,files:task.files,after,key,scope,check:checkHash,reference,eligible,grants,proposal,
      requirementHash:hash(requirement),reuse,
      worker:eligible[0] ?? null,selection:reason ? 'unavailable' : 'capability',reason,reviewer:'reviewer'})
    tasks.push(task)
    pending.delete(id)
  }
  const workspace = hash(cwd)
  const fingerprint = digest([name,workspace,identity.model,maxTurns,steps.map(s => s.key),
    environment.retry,permissions.includes('substitute')])
  const unchanged = () => environment.unchanged() &&
    [...pinned.values()].every(tool => pin(environment.root,tool)) &&
    external.every(file => revision({files:[file]}) === snapshots.get(file))
  return {...environment,goal,tasks,steps,workspace,maxTurns,fingerprint,unchanged}
}

function clearSuperseded(history,events,plan) {
  if (plan.resume?.to !== 'superseded') return
  for (const event of events) {
    if (event.id === plan.id) break
    if (event.task === plan.resume.task && event.to === 'working') discard(history,event.attempt)
  }
}

export function ensurePlan(input,identity,audit,reason) {
  const {name,steps,workspace,maxTurns,fingerprint,permissions} = input
  const {events} = audit
  const current = events.findLast(e => e.kind === 'plan')
  if (events.length && (!current || current.name !== name || current.workspace !== workspace ||
      current.model !== identity.model)) throw Error('checkpoint-mismatch')
  if (current && !reason) {
    if (current.fingerprint !== fingerprint) throw Error('revision-required')
    clearSuperseded(input.history,events,current)
    return current
  }
  const outcomes = records(join(input.history,'tasks.jsonl'))
  const previous = current ? replay(events,outcomes,{...input,plan:current},identity.model) : new Map()
  const invalidated = []
  let resume
  for (const step of current?.steps ?? []) {
    const last = previous.get(step.id)
    const changed = !steps.some(s => s.key === step.key) || step.after.some(id => invalidated.includes(id)) ||
      (last?.to === 'done' && artifactDigest(step) !== last.revision)
    if (changed) invalidated.push(step.id)
    if (!last || terminal(last.to)) continue
    // In-flight writes or approvals need normal recovery under the prior plan.
    // An untouched candidate can move to a new plan only via a fresh check.
    if ((changed && last.to === 'retry') || resume || !['checking','review','retry'].includes(last.to)) throw Error('invalid-revision')
    resume = {task:step.id,event:last.id,from:last.to,
      to:changed ? 'superseded' : last.to === 'retry' ? 'retry' : 'checking'}
  }
  if (reason && (!current || !validId(reason) || !permissions.includes('revise') ||
      maxTurns > current.maxTurns || (current.fingerprint === fingerprint && !invalidated.length))) {
    throw Error('invalid-revision')
  }
  chooseTeam(input,outcomes,lessonRestrictions(input.root,outcomes,identity),events)
  const plan = {kind:'plan',name,id:randomUUID(),at:new Date().toISOString(),session:identity.session,
    author:identity.agent,model:identity.model,workspace,fingerprint,version:(current?.version ?? 0)+1,
    substitute:permissions.includes('substitute'),
    parent:current?.id ?? null,reason:reason ?? 'initial',maxTurns,steps,invalidated,resume,
    status:steps.some(step => !step.worker) ? 'blocked' : 'planned'}
  if (!input.unchanged()) throw Error('inputs-changed')
  audit.save(plan)
  clearSuperseded(input.history,events,plan)
  return plan
}

export function planCommand(root,name,identity,reason,action,review) {
  try {
    const input = compile(queueEnvironment(root,name,identity.agent),identity)
    if (action === 'release') {
      const result = releaseQuarantine(input,identity,reason,review)
      process.stdout.write(JSON.stringify(result) + '\n')
      return 0
    }
    const audit = journal(input.history,name)
    if (action === 'report' || action === 'pilot') {
      const result = planReport(input,identity,audit,action)
      process.stdout.write(JSON.stringify(result) + '\n')
      return result.status === (action === 'pilot' ? 'verified' : 'complete') ? 0 : 2
    }
    const plan = ensurePlan(input,identity,audit,reason)
    process.stdout.write(JSON.stringify(plan) + '\n')
    return plan.status === 'blocked' ? 2 : 0
  } catch (error) {
    const message = ['revision-required','checkpoint-mismatch','invalid-revision','inputs-changed','invalid-release'].includes(error.message)
      ? error.message : error.message === 'Queue permissions required' ? 'permission-denied' : 'invalid-plan'
    process.stdout.write(JSON.stringify({status:'blocked',reason:message}) + '\n')
    return 2
  }
}
