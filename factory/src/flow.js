// A flow is the ordered list of stages that a trusted policy defines. This module
// only validates it and decides transitions. It never runs anything.
import { networkPolicy, resolveAgent } from './workflow.js'

const idPattern = /^[a-z][a-z0-9-]{0,39}$/
const idRule = 'de 1 a 40 caracteres: minúsculas, números y guiones, empezando con una letra'
const stageTypes = ['plan', 'work', 'checks', 'review']
const stageFields = ['id', 'type', 'instruction', 'worker', 'onRejected', 'maxReturns', 'when', 'next']
const maxStages = 12
const maxInstruction = 8000

function fail(message) {
  throw new Error('workflow.flow: ' + message)
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// A stage worker starts from workflow.worker. Network removed there stays removed
// unless the stage asks for it.
function stageWorker(value, base, name) {
  if (value !== undefined && (!isRecord(value) ||
      Object.keys(value).some(key => !['provider', 'model', 'network'].includes(key)))) {
    fail(name + ': worker admite solo provider, model y network')
  }
  const { provider = base.provider, network = base.network ?? true } = value ?? {}
  const model = value?.model === undefined && provider === base.provider ? base.model : value?.model
  try {
    const agent = resolveAgent({ provider, model }, true)
    return { ...agent, ...networkPolicy(agent.provider, network, 'worker.network') }
  } catch (error) {
    fail(name + ': ' + error.message)
  }
}

function resolveStage(value, index, ids, base, pullRequest) {
  if (!isRecord(value)) fail('la etapa ' + (index + 1) + ' debe ser un objeto')
  const { id, type, instruction, worker, onRejected, maxReturns, when, next } = value
  if (typeof id !== 'string' || !idPattern.test(id)) fail('etapa ' + (index + 1) + ': el id debe tener ' + idRule)
  const name = 'la etapa "' + id + '"'
  if (ids.has(id)) fail(name + ' no es única: repite un id')
  ids.add(id)
  const unknown = Object.keys(value).filter(key => !stageFields.includes(key))
  if (unknown.length) fail(name + ' tiene campos desconocidos: ' + unknown.join(', '))
  if (!stageTypes.includes(type)) fail(name + ': type debe ser ' + stageTypes.join(', '))
  if (instruction !== undefined) {
    if (type === 'checks') fail(name + ': instruction no se admite en checks')
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > maxInstruction ||
        instruction.includes('\0')) {
      fail(name + ': instruction debe ser texto no vacío de hasta ' + maxInstruction + ' caracteres')
    }
  }
  if (worker !== undefined && type !== 'work') fail(name + ': worker solo se admite en work')
  if (onRejected !== undefined && type !== 'checks' && type !== 'review') {
    fail(name + ': onRejected solo se admite en checks y review')
  }
  if (maxReturns !== undefined) {
    if (onRejected === undefined) fail(name + ': maxReturns solo se admite junto con onRejected')
    if (!Number.isInteger(maxReturns) || maxReturns < 1 || maxReturns > 3) {
      fail(name + ': maxReturns debe ser un entero entre 1 y 3')
    }
  }
  // With a pull request as source, the fix is planned only when something is rejected.
  const conditionals = pullRequest ? ['work', 'plan'] : ['work']
  if (when !== undefined && (!conditionals.includes(type) || when !== 'rejected')) {
    fail(name + ': when solo se admite en ' + conditionals.join(' y ') + ' y su único valor es rejected')
  }
  if ((when === undefined) !== (next === undefined)) {
    fail(name + (when === undefined ? ': next solo se admite junto con when' : ': when exige next'))
  }
  return {
    id, type,
    ...(instruction !== undefined && { instruction: instruction.trim() }),
    ...(type === 'work' && { worker: stageWorker(worker, base, name) }),
    ...(onRejected !== undefined && { onRejected, maxReturns: maxReturns ?? 1 }),
    ...(when !== undefined && { when, next }),
  }
}

const findStage = (flow, id) => flow.stages.find(stage => stage.id === id)

// The order of stages is the route. A conditional stage is skipped by it and
// continues at its next. Null means the end for ok, and no onRejected for rejected.
export function nextStage(flow, stageId, result) {
  const index = flow.stages.findIndex(stage => stage.id === stageId)
  const stage = flow.stages[index]
  if (result === 'rejected') return findStage(flow, stage.onRejected) ?? null
  if (stage.when) return findStage(flow, stage.next)
  return flow.stages.slice(index + 1).find(following => !following.when) ?? null
}

export function launchesUntilChecks(flow, stageId) {
  let launches = 0
  for (let stage = findStage(flow, stageId); stage && stage.type !== 'checks'; stage = nextStage(flow, stage.id, 'ok')) {
    if (stage.type === 'work') launches++
  }
  return launches
}

// The stage itself if it is checks, or the next checks on its ok route.
export function checksAfter(flow, stageId) {
  let stage = findStage(flow, stageId)
  while (stage.type !== 'checks') stage = nextStage(flow, stage.id, 'ok')
  return stage
}

// Why no worker can start at a work stage.
export function launchShortage(flow, stageId, maxAttempts, used) {
  const needed = launchesUntilChecks(flow, stageId)
  const left = maxAttempts - used
  return 'La etapa "' + stageId + '" necesita ' + needed + (needed === 1 ? ' lanzamiento' : ' lanzamientos') +
    ' de worker hasta los próximos controles y ' + (left === 1 ? 'queda ' : 'quedan ') + left + ' de ' + maxAttempts +
    ' (workflow.maxAttempts).'
}

export function checksBefore(flow, stageId) {
  const index = flow.stages.findIndex(stage => stage.id === stageId)
  return flow.stages.slice(0, index + 1).findLast(stage => stage.type === 'checks')
}

function checkReferences(flow) {
  for (const [index, { id, type, onRejected, next }] of flow.stages.entries()) {
    const name = 'la etapa "' + id + '"'
    if (onRejected !== undefined) {
      const position = flow.stages.findIndex(stage => stage.id === onRejected)
      const target = flow.stages[position]
      if (!target) fail(name + ': onRejected nombra una etapa que no existe: ' + onRejected)
      // Only a pull request source can define a conditional plan.
      if (target.type !== 'work' && !(target.type === 'plan' && target.when)) {
        fail(name + ': onRejected debe nombrar una etapa work')
      }
      if (!target.when && position > index) {
        fail(name + ': onRejected debe nombrar un work anterior o uno condicional')
      }
    }
    if (next !== undefined) {
      const target = findStage(flow, next)
      if (!target) fail(name + ': next nombra una etapa que no existe: ' + next)
      if (type === 'plan') {
        if (target.type !== 'work' || !target.when) fail(name + ': next de un plan debe nombrar un work condicional')
      } else if (target.type !== 'checks') {
        fail(name + ': next debe nombrar una etapa checks')
      }
    }
  }
}

function checkStart(flow) {
  const late = flow.stages.slice(1).find(stage => stage.type === 'plan')
  if (late) fail('la etapa "' + late.id + '": solo puede haber un plan y es la primera etapa')
  const first = flow.stages.find(stage => stage.type !== 'plan')
  if (!first) fail('la etapa "' + flow.stages[0].id + '": falta una etapa work después del plan')
  if (first.type !== 'work' || first.when) {
    fail('la etapa "' + first.id + '": la primera etapa que no es plan debe ser un work incondicional')
  }
}

// The work to validate already exists, so the flow starts by judging it.
function checkSourceStart(flow) {
  const plans = flow.stages.filter(stage => stage.type === 'plan')
  if (plans.length > 1) fail('la etapa "' + plans[1].id + '": solo puede haber un plan')
  const late = plans.find(stage => !stage.when && stage !== flow.stages[0])
  if (late) fail('la etapa "' + late.id + '": un plan incondicional es la primera etapa')
  const first = flow.stages[0]
  if (first.when || !['plan', 'checks'].includes(first.type)) {
    fail('la etapa "' + first.id + '": con un PR la primera etapa es checks o plan, sin condición')
  }
  let checked = false
  for (let stage = first; stage && stage.type !== 'work'; stage = nextStage(flow, stage.id, 'ok')) {
    if (stage.type === 'checks') checked = true
    if (stage.type === 'review' && !checked) fail('la etapa "' + stage.id + '": una review necesita checks antes')
  }
}

// No worker may start without an approved plan. Without an initial one, every
// work has to be reached through the conditional plan.
function checkPlanned(flow) {
  if (flow.stages[0].type === 'plan') return
  for (const stage of flow.stages) {
    if (stage.type === 'work' && !stage.when) {
      fail('la etapa "' + stage.id + '": el modo supervised exige un plan aprobado antes de cada work')
    }
    if (stage.onRejected && findStage(flow, stage.onRejected).type === 'work') {
      fail('la etapa "' + stage.id + '": en modo supervised onRejected debe nombrar el plan, no un work')
    }
  }
}

function checkInstructions(flow) {
  const works = flow.stages.filter(stage => stage.type === 'work' && !stage.when)
  const missing = works.length > 1 && works.find(stage => !stage.instruction)
  if (missing) fail('la etapa "' + missing.id + '": instruction es obligatoria cuando hay más de un work')
}

function checkReachable(flow) {
  const reached = new Set()
  const pending = [flow.stages[0]]
  while (pending.length) {
    const stage = pending.pop()
    if (!stage || reached.has(stage.id)) continue
    reached.add(stage.id)
    pending.push(nextStage(flow, stage.id, 'ok'), nextStage(flow, stage.id, 'rejected'))
  }
  const lost = flow.stages.find(stage => !reached.has(stage.id))
  if (lost) fail('la etapa "' + lost.id + '" no es alcanzable: una condicional necesita un onRejected que la nombre')
}

// Every change must be checked and then reviewed. A rejection always leads to a
// work stage, so following the ok route from each work covers every path. A
// review also needs passed checks before it, or it would judge an unchecked candidate.
function checkVerification(flow) {
  for (const work of flow.stages.filter(stage => stage.type === 'work')) {
    let checked = false
    let reviewed = false
    let stage = nextStage(flow, work.id, 'ok')
    for (; stage && stage.type !== 'work'; stage = nextStage(flow, stage.id, 'ok')) {
      if (stage.type === 'checks') checked = true
      if (stage.type === 'review') {
        if (!checked) fail('la etapa "' + stage.id + '": una review necesita checks después del work "' + work.id + '"')
        reviewed = true
      }
    }
    if (!stage && !reviewed) {
      fail('la etapa "' + work.id + '": todo camino desde un work debe pasar por checks y después por review')
    }
  }
  const last = flow.stages.findLast(stage => !stage.when)
  if (last.type !== 'review') fail('la etapa "' + last.id + '": la última etapa incondicional debe ser review')
}

export function resolveFlow(value, { mode, maxAttempts, blocks, worker, pullRequest = false }) {
  if (!isRecord(value) || Object.keys(value).some(key => !['name', 'stages'].includes(key))) {
    fail('admite solo name y stages')
  }
  const { name, stages } = value
  if (typeof name !== 'string' || !idPattern.test(name)) fail('name debe tener ' + idRule)
  if (!Array.isArray(stages) || stages.length < 1 || stages.length > maxStages) {
    fail('stages debe tener entre 1 y ' + maxStages + ' etapas')
  }
  const ids = new Set()
  const flow = { name, stages: Array.from(stages, (stage, index) => resolveStage(stage, index, ids, worker, pullRequest)) }
  checkReferences(flow)
  if (pullRequest) checkSourceStart(flow)
  else checkStart(flow)
  checkInstructions(flow)
  checkReachable(flow)
  checkVerification(flow)
  const works = flow.stages.filter(stage => stage.type === 'work' && !stage.when)
  if (maxAttempts < works.length) {
    fail('la etapa "' + works.at(-1).id + '": workflow.maxAttempts no alcanza para las ' + works.length + ' etapas work')
  }
  if (blocks !== undefined) fail('no se puede combinar con workflow.blocks')
  if (mode === 'supervised' && pullRequest) checkPlanned(flow)
  else if (mode === 'supervised' && flow.stages[0].type !== 'plan') {
    fail('la etapa "' + flow.stages[0].id + '": el modo supervised exige que la primera etapa sea plan')
  }
  return flow
}

// Everything a person approves: each resolved field that changes what runs.
export function describeFlow(flow, maxAttempts) {
  const stages = flow.stages.flatMap((stage, index) => {
    const returns = stage.maxReturns === 1 ? '1 vez' : stage.maxReturns + ' veces'
    const network = { true: ', con red', false: ', sin red' }[stage.worker?.network] ?? ''
    const line = '  ' + (index + 1) + '. ' + [
      stage.id + ' (' + stage.type + ')',
      stage.worker && stage.worker.provider + '/' + stage.worker.model + network,
      stage.onRejected && 'si rechaza va a ' + stage.onRejected + ', hasta ' + returns,
      !stage.onRejected && (stage.type === 'checks' || stage.type === 'review') && 'si rechaza, se pausa',
      stage.when && 'solo tras un rechazo, sigue en ' + stage.next,
    ].filter(Boolean).join(' · ')
    if (!stage.instruction) return [line]
    return [line, '     instrucción:', ...stage.instruction.split(/\r\n?|\n/).map(text => '       ' + text)]
  })
  return ['Flujo ' + flow.name + ' (hasta ' + maxAttempts + ' lanzamientos de worker):', ...stages].join('\n')
}
