import { createHash, randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readStateFile, stateDirectory } from './state-root.mjs'
import { validateSteps, verifyRecipe } from './tool-recipe.mjs'

export const validName = name => typeof name === 'string' && name.length <= 48 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const exists = path => Boolean(lstatSync(path,{throwIfNoEntry:false}))
const entry = (directory,name,n) => join(directory, name + (n ? '.' + n + '.event' : '.json'))

export function toolDirectory(root, create = false) {
  const history = stateDirectory(join(root,'.crew','history'),{optional:!create})
  return history && stateDirectory(join(history,'tools'),{create,optional:!create})
}

// Install a complete event without replacing an existing sequence number.
// Concurrent writers on the same snapshot cannot both publish a decision.
function publish(directory, path, data) {
  const tmp = join(directory,'.' + randomUUID() + '.tmp')
  const proof = digest(data)
  writeFileSync(tmp,JSON.stringify({...data,proof}) + '\n',{mode:0o600,flag:'wx',flush:true})
  try {
    // Reserve this sequence number before publishing the decision. Losing a
    // tail event or crashing in between must never reactivate the older tool.
    if (data.sealed) writeFileSync(path+'.seal',proof,{mode:0o600,flag:'wx',flush:true})
    linkSync(tmp,path)
  } finally { unlinkSync(tmp) }
  return proof
}

function read(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw Error('Invalid tool file')
  const {proof,...data} = JSON.parse(readStateFile(path))
  if (proof !== digest(data)) throw Error('Tool verification mismatch')
  if (data.sealed) {
    const seal = path+'.seal'
    const stat = lstatSync(seal)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64 || readStateFile(seal) !== proof) {
      throw Error('Invalid tool decision seal')
    }
  }
  return {...data,proof}
}

function stamp({session,agent}) {
  return {at:new Date().toISOString(),session,agent}
}

export function available(directory,name) {
  return validName(name) && !exists(entry(directory,name,0)) && !exists(join(directory,name+'.disabled')) &&
    !exists(entry(directory,name,1)) && !exists(entry(directory,name,1)+'.seal')
}

function definition(name,spec,identity,origin,generation) {
  const verified = verifyRecipe(spec)
  return {version:2,name,...verified,examplesHash:digest(spec.examples),
    inputs:spec.examples.map(pair => digest(pair.input)),createdBy:identity.agent,createdAt:new Date().toISOString(),
    session:identity.session,origin,generation}
}

export function proposeTool(directory,name,spec,identity,origin,generation) {
  if (!available(directory,name)) throw Error('Tool name already in use or invalid')
  const data = definition(name,spec,identity,origin,generation)
  const proof = publish(directory,entry(directory,name,0),data)
  return {name,active:false,stage:'candidate',revision:1,tests:data.tests,proof}
}

function checkDefinition(tool,name) {
  if (tool.name !== name || ![1,2].includes(tool.version)) throw Error('Invalid tool identity')
  validateSteps(tool.steps)
  if (tool.version === 2 && (!Array.isArray(tool.inputs) || tool.inputs.length !== tool.tests ||
      tool.tests < 2 || tool.tests > 10 || !tool.inputs.every(v => /^[a-f0-9]{64}$/.test(v)))) {
    throw Error('Invalid design examples')
  }
}

// Project immutable versions and decisions. A v1 file lacks independent tests
// and per-input hashes. Keep it readable for migration but require a revision.
export function readTool(directory,name) {
  if (!directory || !validName(name)) throw Error('Unknown tool')
  const first = read(entry(directory,name,0))
  checkDefinition(first,name)
  const versions = [{...first,revision:1,stage:first.version === 1 ? 'legacy' : 'candidate'}]
  const history = [{action:'make',agent:first.createdBy,session:first.session,at:first.createdAt,revision:1,proof:first.proof}]
  let active, disabled = false
  let last = first.proof
  const count = readdirSync(directory).filter(file => file.startsWith(name+'.') && file.endsWith('.event')).length
  if (exists(entry(directory,name,count+1)+'.seal')) throw Error('Incomplete tool history')
  for (let n=1; n<=count; n++) {
    const event = read(entry(directory,name,n))
    const {action,revision,previous,proof,agent,session,at} = event
    const target = versions[revision-1]
    if (disabled || event.name !== name || previous !== last || !Number.isSafeInteger(revision)) throw Error('Invalid tool history')
    if (action === 'revise' && revision === versions.length+1) {
      checkDefinition(event.definition,name)
      versions.push({...event.definition,proof,revision,stage:'candidate'})
    } else if (!target || target.proof !== event.definitionProof) throw Error('Wrong tool revision')
    else if (action === 'test' && target.stage === 'candidate') {
      target.stage = 'tested'
      target.receipt = proof
      target.holdouts = event.count
      target.holdoutInputs = event.inputs
    } else if (action === 'approve' && target === versions.at(-1) && target.stage === 'tested' &&
        target.receipt === event.receipt) {
      target.stage = 'approved'
      active = target
    } else if (action === 'evaluate' && target === active && target.stage === 'approved') {
      target.assessment = event.assessment
      if (!target.assessment.quality) {
        target.stage = 'quarantined'
        active = undefined
      }
    } else if (action === 'rollback' && target.stage === 'approved') active = target
    else if (action === 'quarantine' && ['candidate','approved'].includes(target.stage)) {
      target.stage = 'quarantined'
      if (target === active) active = undefined
    } else if (action === 'disable') disabled = true
    else throw Error('Invalid tool transition')
    history.push({action,revision,agent,session,at,proof,reason:event.reason,assessment:event.assessment})
    last = proof
  }
  if (disabled || exists(join(directory,name+'.disabled'))) {
    disabled = true
    active = undefined
  }
  const latest = versions.at(-1)
  function record(action,target,data={}) {
    if (disabled) throw Error('Tool disabled')
    const event = {name,action,revision:target.revision,definitionProof:target.proof,previous:last,sealed:true,...data}
    return publish(directory,entry(directory,name,history.length),event)
  }
  return {name,active,latest,history,versions,disabled,last,
    revise(spec,identity,origin,generation) {
      const revision = versions.length+1
      const next = definition(name,spec,identity,origin,generation)
      const proof = record('revise',{revision},{...stamp(identity),definition:next})
      return {name,active:false,stage:'candidate',revision,tests:next.tests,proof}
    },
    test(examples,identity) {
      if (latest.stage !== 'candidate') throw Error('Expected a new candidate')
      if (!Array.isArray(examples) || examples.length < 2 || examples.length > 10 ||
          examples.some(pair => latest.inputs.includes(digest(pair?.input ?? null))) ||
          new Set(examples.map(pair => digest(pair?.input ?? null))).size !== examples.length) {
        throw Error('Supply 2–10 distinct held-out cases outside the design set')
      }
      const evidence = {...stamp(identity),count:examples.length,suite:digest(examples)}
      try { verifyRecipe({steps:latest.steps,examples}) }
      catch {
        record('quarantine',latest,{...evidence,reason:'holdout-failed'})
        throw Error('Held-out checks failed. Candidate quarantined')
      }
      const receipt = record('test',latest,{...evidence,inputs:examples.map(pair => digest(pair.input))})
      return {name,revision:latest.revision,stage:'tested',receipt}
    },
    approve(receipt,identity) {
      if (latest.stage !== 'tested' || !receipt || latest.receipt !== receipt) throw Error('Review the exact tested revision')
      record('approve',latest,{...stamp(identity),receipt})
      return {name,active:true,stage:'approved',revision:latest.revision}
    },
    rollback(value,identity) {
      const selected = versions.find(v => String(v.revision) === value)
      if (!selected || selected.stage !== 'approved' || selected === active) throw Error('Expected another approved revision')
      record('rollback',selected,stamp(identity))
      return {name,active:true,revision:selected.revision}
    },
    disable(identity) {
      record('disable',active ?? latest,stamp(identity))
      return {name,active:false,stage:'retired'}
    },
    evaluate(assessment,identity) {
      if (!active) throw Error('No active tool')
      const receipt = record('evaluate',active,{...stamp(identity),assessment})
      return {name,revision:active.revision,receipt,assessment}
    },
  }
}

export function toolIndex(root) {
  const directory = toolDirectory(root)
  if (!directory) return []
  const names = readdirSync(directory).filter(file => file.endsWith('.json')).map(f => f.slice(0,-5)).filter(validName).sort()
  return names.map(name => {
    try {
      const {active,latest,disabled} = readTool(directory,name)
      const tool = active ?? latest
      return {name,active:Boolean(active),revision:tool.revision,stage:disabled ? 'retired' : tool.stage,
        operations:tool.steps.map(s => s.op),tests:tool.tests,holdouts:tool.holdouts}
    } catch { return {name,active:false,reason:'invalid-definition'} }
  })
}
