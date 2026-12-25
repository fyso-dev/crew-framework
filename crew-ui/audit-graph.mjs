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

// The review must follow the last edit. A rejection can reopen work, so a
// visit to the same stage with a pending edit is a different state.
function reviewPath(steps) {
  const visited = new Set(), queue = [[0,[],[]]]
  if (steps.some(s => !stages.has(s.status) || (s.status === 'design' && !s.interactive))) return {state:'unknown'}
  let changes = false
  for (const [index,authors,path] of queue) {
    const key = index+'/'+authors.join(',')
    if (visited.has(key)) continue
    visited.add(key)
    if (index === steps.length) {
      if (authors.length) return {state:'gap',path}
      continue
    }
    const step = steps[index]
    const role = step.agent.toLowerCase()
    let pending = authors
    if (step.status === 'dev' || step.status === 'docs') {
      if (!authors.includes(role)) pending = [...authors,role].sort()
      changes = true
    }
    const reviewed = step.status === 'review' && !step.interactive && !pending.includes(role)
    const route = [...path,index+1]
    queue.push([index+1,reviewed ? [] : pending,route])
    if (step.onRejected) queue.push([steps.findIndex(s => s.status === step.onRejected),pending,route])
  }
  return {state:changes ? 'pass' : 'unknown'}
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
    // Without configured edges the native manual transition table is permissive.
    if (!policy.flowPolicy.strict) {
      const reachable = new Set(['dev','docs'].filter(id => policy.taskTransitions[id] &&
        (config.transitions?.[id] || config.roles?.[id] || definitions.some(d => d.steps.some(s => s.status === id)))))
      for (const id of reachable) for (const target of policy.taskTransitions[id]) {
        if (target !== 'review') reachable.add(target)
      }
      if (reachable.has('done')) finding('manual-bypass')
    }
  } catch {
    invalid = true
    finding('invalid-workflow')
  }
  const identities = new Map()
  for (const {steps,location} of definitions) {
    let valid = !!policy
    const nodes = steps.map(({agent,status,onRejected,maxReturns = 1},index) => {
      if (!roles.has(agent)) {
        valid = false
        finding('missing-role',{...location,subject:pointer(location.subject+'/'+agent),step:index+1})
      }
      if (!identities.has(agent)) identities.set(agent,identities.size+1)
      return {stage:stages.has(status) ? status : 'unmapped',role:identities.get(agent),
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
    const review = valid ? reviewPath(steps) : {state:'unknown'}
    graph.push({...location,steps:nodes,review})
    if (review.state === 'gap') finding('review-bypass',location)
    if (review.state === 'unknown') unsupported = true
  }
  if (!graph.length || unsupported || invalid) finding('review-unmapped')
  return {graph,policy:policy?.flowPolicy}
}
