// Crew executes the ordered steps, with bounded backward edges on rejection.
// Only the in-memory representation below is projected into an audit.
import {flowDefinition,validateFlowSteps,validateFlowPath} from './flows.mjs'
import {crewSupplies} from './operator.mjs'
import {workflow} from './task-status.mjs'
import {createHash} from 'node:crypto'

export const pointer = value => createHash('sha256').update(value).digest('hex').slice(0,16)
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const load = (files,path) => {
  if (!files.has(path)) return {}
  const value = JSON.parse(files.get(path))
  if (!object(value)) throw Error('Invalid definition')
  return value
}
const stages = new Set(['design','dev','review','qa','docs'])

// These declarations describe the graph only. They never grant a permission,
// create a profile or count as a receipt that a stage actually ran.
function readCapabilities(files,roles) {
  const values = load(files,'.crew/config.json').audit?.roles
  if (values === undefined) return new Map()
  if (!object(values) || Object.keys(values).length > 512) throw Error('Invalid role capabilities')
  const capabilities = new Map()
  for (const [name,spec] of Object.entries(values)) {
    if (!roles.has(name) || !object(spec) || Object.keys(spec).length !== 2 ||
        typeof spec.edits !== 'boolean' || typeof spec.reviews !== 'boolean')
      throw Error('Invalid role capabilities')
    capabilities.set(name,spec)
  }
  return capabilities
}

function effects({agent,status,interactive},capabilities) {
  const role = capabilities.get(agent)
  if (status === 'dev' || status === 'docs') return {edits:true,reviews:false}
  if (status === 'review') return {edits:role?.edits ?? false,reviews:!interactive && (role?.reviews ?? true)}
  if (status === 'qa' || (status === 'design' && interactive)) return {edits:role?.edits ?? false,reviews:false}
  return role && {edits:role.edits,reviews:!interactive && role.reviews}
}

// Check each author independently. The walk has only two states per node
// and author, including on returns. A rejection never clears an open edit.
function reviewPath(nodes) {
  // An unmapped step could have reviewed an earlier edit only if the
  // role differs and the step allows review. It never establishes a pass.
  const unmapped = nodes.some(node => node.edits === undefined)
  const authors = new Set(nodes.filter(node => node.edits).map(node => node.role))
  for (const author of authors) {
    const visited = new Set(), queue = [[1,false,[]]]
    for (const [index,open,path] of queue) {
      if (index === null) {
        if (open) return {state:'gap',path}
        continue
      }
      const key = index+'/'+open
      if (visited.has(key)) continue
      visited.add(key)
      const node = nodes[index-1]
      const pending = open || (node.role === author && node.edits)
      const couldReview = node.role !== author && node.reviews !== false
      const route = [...path,index]
      queue.push([node.next,pending && !couldReview,route])
      if (node.onRejected) queue.push([node.onRejected,pending,route])
    }
  }
  return {state:authors.size && !unmapped ? 'pass' : 'unknown'}
}

// The manual task table may have paths absent from the saved templates.
// A status used by several roles must require review on every such path.
function manualBypass(policy,config,definitions,capabilities) {
  if (!Object.hasOwn(policy.taskTransitions,'done')) return false
  const stages = new Map()
  const add = step => {
    if (!stages.has(step.status)) stages.set(step.status,[])
    stages.get(step.status).push({role:step.agent?.toLowerCase(),...effects(step,capabilities)})
  }
  for (const {steps} of definitions) for (const step of steps) add(step)
  for (const [status,agent] of Object.entries(policy.taskRoles)) add({status,agent})
  // An unassigned manual edit still creates work. A review requires a
  // real role in the template or the project transition table.
  for (const status of ['dev','docs']) {
    if (!stages.has(status) && config.transitions?.[status]) add({status})
  }
  const reviewers = new Map()
  for (const [status,options] of stages) {
    if (options.every(s => s.reviews)) reviewers.set(status,new Set(options.map(s => s.role)))
  }
  for (const [status,options] of stages) {
    for (const author of new Set(options.filter(s => s.edits).map(s => s.role))) {
      const reachable = new Set([status])
      for (const id of reachable) for (const target of policy.taskTransitions[id] ?? []) {
        if (target === 'done') return true
        if (!author || !reviewers.has(target) || reviewers.get(target).has(author)) reachable.add(target)
      }
    }
  }
  return false
}

export function auditGraph(files, finding) {
  const graph = [], definitions = [], supplied = new Set()
  let invalid = false, unsupported = false, policy
  try {
    const entries = Object.entries(load(files,'.crew/flows.json'))
    if (entries.length > 64) {
      finding('graph-limit')
      unsupported = true
    } else for (const [index,[name,spec]] of entries.entries()) {
      const location = {flow:index+1,subject:pointer(name)}
      try {
        const definition = flowDefinition(name,spec)
        definitions.push({...definition,location})
        if (definition.extends) for (const {agent} of definition.steps) if (crewSupplies(agent)) supplied.add(agent)
      } catch (error) {
        if (['template_missing','template_unreadable'].includes(error.code) && spec?.extends === 'design') {
          unsupported = true
          finding('template-unknown',location)
          continue
        }
        invalid = true
        finding('invalid-flow',location)
      }
    }
  } catch {
    invalid = true
    finding('invalid-flow')
  }
  const roles = new Set()
  for (const [file,text] of files) {
    const role = /^\.crew\/agents\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,79})\.md$/.exec(file)?.[1]
    if (role && role !== 'tool-maker' && text?.trim()) roles.add(role)
  }
  for (const role of supplied) if (!files.has('.crew/agents/'+role+'.md')) roles.add(role)
  let capabilities
  try { capabilities = readCapabilities(files,roles) }
  catch {
    invalid = true
    finding('invalid-capabilities')
  }
  try {
    const config = load(files,'.crew/workflow.json')
    if (Buffer.byteLength(files.get('.crew/workflow.json') ?? '') > 65536) throw Error()
    if (Object.keys(config.labels ?? {}).length > 128) {
      finding('workflow-limit')
      finding('review-unmapped')
      return {graph}
    }
    const design = definitions.some(d => d.extends && d.steps.some(s => s.status === 'design'))
    policy = workflow(config,null,design)
    for (const [status,role] of Object.entries(policy.taskRoles)) {
      if (!roles.has(role)) {
        invalid = true
        finding('workflow-role',{subject:pointer(status+'/'+role)})
      }
    }
    if (!policy.flowPolicy.strict && manualBypass(policy,config,definitions,capabilities ?? new Map()))
      finding('manual-bypass')
  } catch {
    invalid = true
    finding('invalid-workflow')
  }
  const identities = new Map()
  for (const {steps,location} of definitions) {
    let valid = !!policy
    const nodes = steps.map((step,index) => {
      const {agent,status,onRejected,maxReturns = 1} = step
      if (!roles.has(agent)) {
        valid = false
        finding('missing-role',{...location,subject:pointer(location.subject+'/'+agent),step:index+1})
      }
      const key = agent.toLowerCase()
      if (!identities.has(key)) identities.set(key,identities.size+1)
      const effect = capabilities && effects(step,capabilities)
      return {stage:stages.has(status) ? status : effect ? 'custom' : 'unmapped',role:identities.get(key),
        ...(effect ?? (step.interactive ? {reviews:false} : {})),
        next:index+1 === steps.length ? null : index+2,
        ...(onRejected ? {onRejected:steps.findIndex(s => s.status === onRejected)+1,maxReturns} : {})}
    })
    if (valid) {
      try {
        validateFlowSteps(steps,[...roles],policy)
        validateFlowPath(steps,policy.flowPolicy)
      } catch {
        valid = false
        finding('invalid-path',location)
      }
    }
    if (!valid) invalid = true
    const review = valid ? reviewPath(nodes) : {state:'unknown'}
    graph.push({...location,steps:nodes,review})
    if (review.state === 'gap') finding('review-bypass',location)
    if (review.state === 'unknown') unsupported = true
  }
  if (!graph.length || unsupported || invalid) finding('review-unmapped')
  return {graph,policy:policy?.flowPolicy}
}
