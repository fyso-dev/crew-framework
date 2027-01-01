import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { daguKind } from './dagu-external.mjs'
import { daguConnection } from './dagu-local.mjs'

export const daguUnavailable = 'Dagu is unavailable. Workflow reconciliation will retry.'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const runName = id => `crew-${id.replaceAll('-', '')}`
const stageId = index => `stage_${index + 1}`
const iterationNumber = value => Number.isSafeInteger(value) && value >= 0
const transientRuns = new Set(['not_started', 'queued', 'running'])
const nodeStates = new Set(['not_started', 'running', 'waiting', 'succeeded'])
const allowedError = Symbol('allowed Dagu HTTP error')
const conflict = message => Object.assign(Error(message), {code:'dagu_conflict'})
// Dagu's state for the run disagrees with Crew's. Crew may open a new run when it can prove the work, unlike a conflict
// about the identity, the definition, the service, the credentials or a response it cannot read.
const mismatch = message => Object.assign(conflict(message), {reconcilable:true})
const unavailable = message => Object.assign(Error(message), {code:'unavailable'})
const pending = () => Object.assign(unavailable('Dagu has not reached the next checkpoint yet'), {pending:true})

function graph(run) {
  const {steps} = run
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12)
    throw conflict('Invalid Dagu flow definition')
  const form = {type:'object', properties:{receipt:{type:'string'}}, required:['receipt']}
  const stages = []
  const positions = new Map()
  for (const [index, step] of steps.entries()) {
    if (typeof step?.status !== 'string' || positions.has(step.status)) throw conflict('Invalid Dagu flow stage')
    const withTask = {prompt:`Crew stage ${index + 1}`, form}
    if (step.onRejected !== undefined) {
      const target = positions.get(step.onRejected)
      if (!target) throw conflict('Invalid Dagu rewind target')
      withTask.push_back = {rewind_to:target, form}
    }
    const id = stageId(index)
    positions.set(step.status, id)
    stages.push({id, action:'human.task', depends:index === 0 ? [] : [stageId(index - 1)], with:withTask})
  }
  return {type:'graph', steps:stages}
}

export function newDaguRun() {
  const runId = randomUUID()
  return {name:runName(runId), runId, status:'starting'}
}

export function validDaguIdentity(dagu) {
  return typeof dagu?.runId === 'string' && uuid.test(dagu.runId) && dagu.name === runName(dagu.runId)
}

/** Why this run cannot continue here, or ''. Records without the marker belong to the private service. */
export function daguServiceProblem(state, dagu) {
  const owner = dagu?.service ?? 'private'
  const current = daguKind(state)
  const label = kind => kind === 'private' ? 'the private Dagu service' : 'an external Dagu'
  return owner === current ? '' :
    `This run belongs to ${label(owner)}, but the project now uses ${label(current)}. It cannot continue.`
}

export function daguSpec(run) {
  return serialize(graph(run))
}

const serialize = definition => JSON.stringify(definition, null, 2) + '\n'

async function request(connection, path, {body, allow = [], empty = false} = {}) {
  const headers = {Accept:'application/json', Authorization:connection.authorization}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let response
  try {
    response = await globalThis.fetch(connection.url + path, {
      method:body === undefined ? 'GET' : 'POST', headers, redirect:'error',
      signal:AbortSignal.timeout(2000), ...(body === undefined ? {} : {body:JSON.stringify(body)}),
    })
  } catch {
    throw unavailable('Dagu API connection is unavailable')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => { /* Discarding an unused response body. */ })
    if (allow.includes(response.status)) return allowedError
    if (response.status >= 500 || [408, 425, 429].includes(response.status))
      throw unavailable('Dagu API is temporarily unavailable')
    const refused = path.includes('/human-tasks/') && [400, 409].includes(response.status)
    throw (refused ? mismatch : conflict)('Dagu refused the workflow request')
  }
  let content
  try {
    content = await response.text()
  } catch {
    throw unavailable('Dagu API response could not be read completely')
  }
  if (empty && !content) return null
  try {
    return JSON.parse(content)
  } catch {
    throw conflict('Dagu returned an invalid workflow response')
  }
}

async function readContext(state, run) {
  const {dagu, step} = run
  const definition = graph(run)
  if (!validDaguIdentity(dagu)) throw conflict('Invalid Dagu run identity')
  const problem = daguServiceProblem(state, dagu)
  // A run kept for an external service waits for its settings. A private run never moves to another service.
  if (problem) throw Object.assign(Error(problem), {code:dagu.service === 'external' ? 'unavailable' : 'dagu_service'})
  const source = Number.isSafeInteger(step) && definition.steps[step - 1]
  if (!source) throw conflict('Invalid Dagu checkpoint index')
  const connection = await daguConnection(state)
  return {connection, dagu, definition, source, path:`/dag-runs/${dagu.name}/${dagu.runId}`}
}

function nodeIteration(node) {
  return node.approvalIteration === undefined ? 0 : node.approvalIteration
}

function receiptForm(form) {
  return form?.type === 'object' && form.properties?.receipt?.type === 'string' &&
    Object.keys(form.properties).length === 1 && Array.isArray(form.required) &&
    form.required.length === 1 && form.required[0] === 'receipt' &&
    (form.additionalProperties === undefined || form.additionalProperties === false)
}

function matchesStage(step, expected) {
  const {id, depends, with:task} = expected
  const {humanTask} = step
  const actual = step.depends ?? []
  const rewindTo = task.push_back?.rewind_to
  return step.name === id && Array.isArray(actual) && actual.length === depends.length &&
    depends.every((id, index) => id === actual[index]) && humanTask?.prompt === task.prompt &&
    receiptForm(humanTask.form) && !step.inferredDepends?.length && !step.commands?.length &&
    !step.script && !step.call && !step.executorConfig && !step.approval &&
    (rewindTo ? humanTask.pushBack?.rewindTo === rewindTo && receiptForm(humanTask.pushBack.form) : !humanTask.pushBack)
}

// Dagu 2.25.2 resumes a queued run through a new attempt whose status file is empty for a few milliseconds, and answers
// 404 for a run that exists. A run is missing only once the 404 has repeated through these waits. Tests shorten them.
export const missingRunWaits = [100, 250, 500, 1000]

async function readEstablishedRun(connection, path) {
  const read = () => request(connection, path, {allow:[404]})
  let response = await read()
  for (const wait of missingRunWaits) {
    if (response !== allowedError) break
    await delay(wait)
    response = await read()
  }
  return response
}

// `allowMissing` is for a start, which may not have created the run yet: its 404 is returned at once, as null.
async function inspect(context, allowMissing = false) {
  const {connection, path, dagu, definition} = context
  const response = allowMissing ? await request(connection, path, {allow:[404]}) :
    await readEstablishedRun(connection, path)
  if (response === allowedError) {
    if (allowMissing) return null
    throw mismatch('Dagu no longer has the run')
  }
  const details = response?.dagRunDetails
  if (details?.name !== dagu.name || details?.dagRunId !== dagu.runId)
    throw conflict('Dagu run identity does not match')

  const {statusLabel:status, nodes, humanTaskResumePending} = details
  const transient = transientRuns.has(status)
  if (!transient && status !== 'waiting' && status !== 'succeeded')
    throw mismatch('Dagu run is no longer actionable')
  // A queued DAG can be recorded before its worker has constructed any nodes.
  if (transient && Array.isArray(nodes) && !nodes.length) return {checkpoint:null, nodes:new Map()}
  if (!Array.isArray(nodes) || nodes.length !== definition.steps.length) throw conflict('Dagu graph does not match the flow')
  const byId = new Map(nodes.map(node => [node?.step?.id, node]))
  const ordered = definition.steps.map(({id}) => byId.get(id))
  if (ordered.some((node, index) => !node || !nodeStates.has(node.statusLabel) || !iterationNumber(nodeIteration(node)) ||
      !matchesStage(node.step, definition.steps[index])))
    throw conflict('Dagu returned an invalid graph checkpoint')

  const firstOpen = ordered.findIndex(node => node.statusLabel !== 'succeeded')
  const openNode = ordered[firstOpen]
  if (firstOpen >= 0 && ordered.slice(firstOpen + 1).some(node => node.statusLabel !== 'not_started'))
    throw mismatch('Dagu returned out-of-order checkpoints')
  if (ordered.some((node, index) => index > 0 && nodeIteration(ordered[index - 1]) > nodeIteration(node)))
    throw mismatch('Dagu returned out-of-order checkpoint iterations')

  // Dagu can still report a waiting run after persisting an action and
  // before the queue opens a new checkpoint. Checkpoint data remains the
  // authority even when the resume-pending hint disappears on admission.
  const reopening = !openNode || (openNode.statusLabel === 'not_started' && (firstOpen > 0 || nodeIteration(openNode) > 0))
  let checkpoint = null
  if (status === 'waiting' && openNode?.statusLabel === 'waiting') {
    // Each Crew push-back resets a suffix and gives every reset node one
    // shared iteration. A waiting checkpoint must still own that suffix.
    const iteration = nodeIteration(openNode)
    if (ordered.slice(firstOpen).some(node => nodeIteration(node) !== iteration))
      throw mismatch('Dagu returned checkpoints from different iterations')
    checkpoint = {status, step:firstOpen + 1, stepId:openNode.step.id, iteration}
  } else if (status === 'succeeded' && firstOpen === -1) {
    checkpoint = {status, step:null, stepId:null, iteration:nodeIteration(ordered.at(-1))}
  } else if (!transient && (status !== 'waiting' || (!reopening && humanTaskResumePending !== true))) {
    throw mismatch('Dagu run status does not match its checkpoints')
  }
  return {checkpoint, nodes:byId, resumePending:humanTaskResumePending === true}
}

function isCurrent(context, snapshot) {
  const {dagu, source} = context
  const current = snapshot.checkpoint
  return current?.stepId === source.id && current.iteration === dagu.iteration
}

function requireWaitingIdentity({dagu, source}) {
  if (dagu.status !== 'waiting' || dagu.stepId !== source.id || !iterationNumber(dagu.iteration))
    throw conflict('Crew does not have a valid Dagu checkpoint')
}

export async function verifyDagu(state, run) {
  const context = await readContext(state, run)
  requireWaitingIdentity(context)
  if (context.dagu.pending) throw conflict('Dagu has an unresolved workflow intent')
  await rebuild(context, run.step)
  const snapshot = await inspect(context)
  if (!snapshot.checkpoint) throw pending()
  if (!isCurrent(context, snapshot)) throw mismatch('Dagu is waiting at a different checkpoint')
  return snapshot.checkpoint
}

async function poll(context, snapshot, select, allowMissing = false) {
  for (const pause of [0, 40, 100, 200]) {
    if (pause) await delay(pause)
    const next = pause === 0 && snapshot !== undefined ? snapshot : await inspect(context, allowMissing)
    const checkpoint = next && select(next)
    if (checkpoint) return checkpoint
  }
  throw pending()
}

async function start(context) {
  const {dagu, definition, source} = context
  // A relaunch starts at a later stage: `from`.
  const from = dagu.pending.from ?? 1
  if (dagu.status !== 'starting' || source.id !== definition.steps[from - 1]?.id)
    throw conflict('Dagu start intent does not match the flow')
  return openRun(context, from)
}

// A run marked `rebuild` replaces one that disagreed with Crew: it is opened at the saved stage. Safe to repeat after a
// crash or a lost response. One that already moved on, even while being polled, is left for the caller to judge.
async function rebuild(context, from) {
  if (!context.dagu.rebuild) return
  const movedOn = checkpoint => checkpoint.status === 'succeeded' || checkpoint.step > from
  const found = (await inspect(context, true))?.checkpoint
  if (found && movedOn(found)) return
  await openRun(context, from, movedOn)
}

async function openRun(context, from, movedOn = () => false) {
  const {connection, path, dagu, definition} = context
  let snapshot = await inspect(context, true)
  if (!snapshot) {
    const response = await request(connection, '/dag-runs', {
      body:{name:dagu.name, dagRunId:dagu.runId, spec:serialize(definition)}, allow:[409],
    })
    if (response !== allowedError && response?.dagRunId !== dagu.runId) throw conflict('Dagu started a different run')
    snapshot = undefined
  }
  const reached = ({checkpoint}) => {
    if (checkpoint && (!(movedOn(checkpoint) || checkpoint.step <= from) || checkpoint.iteration !== 0))
      throw conflict('Dagu start did not reach the first checkpoint')
    return checkpoint
  }
  let checkpoint = await poll(context, snapshot, reached, true)
  // The earlier checkpoints of the new run are completed, which executes nothing. Safe to repeat after a failure.
  while (!movedOn(checkpoint) && checkpoint.step < from) {
    const {stepId} = checkpoint
    await request(connection, `${path}/human-tasks/${stepId}/complete`, {body:{receipt:dagu.runId}, allow:[400, 409]})
    checkpoint = await poll(context, undefined, next => next.checkpoint?.stepId === stepId ? null : reached(next))
  }
  return checkpoint
}

async function transition(context, intent) {
  const {connection, path, dagu, definition, source} = context
  requireWaitingIdentity(context)
  const {kind, jobId} = intent
  if (typeof jobId !== 'string' || !uuid.test(jobId)) throw conflict('Invalid Dagu workflow receipt')
  const pushBack = kind === 'push-back'
  const rewindTo = source.with.push_back?.rewind_to
  if (pushBack && !rewindTo) throw conflict('The Dagu checkpoint does not permit push-back')
  // All descendants of the outgoing task had the verified waiting suffix's
  // iteration. Rewinding also resets any earlier stages up to that task.
  const iteration = dagu.iteration + Number(pushBack)
  if (!iterationNumber(iteration)) throw conflict('Invalid Dagu transition iteration')
  const child = definition.steps.find(step => step.depends.includes(source.id))
  const expectedId = pushBack ? rewindTo : child?.id ?? null

  const select = snapshot => {
    const {checkpoint, nodes} = snapshot
    if (!checkpoint || isCurrent(context, snapshot)) return null
    const outgoing = nodes.get(source.id)
    const expectedState = pushBack ? 'not_started' : 'succeeded'
    if (checkpoint.stepId !== expectedId || checkpoint.iteration !== iteration ||
        outgoing.statusLabel !== expectedState || nodeIteration(outgoing) !== iteration)
      throw mismatch('Dagu advanced outside the pending workflow intent')
    return checkpoint
  }

  await poll(context, undefined, snapshot => {
    if (isCurrent(context, snapshot) || select(snapshot)) return true
    if (!snapshot.resumePending) return false
    const outgoing = snapshot.nodes.get(source.id)
    if (!outgoing || outgoing.statusLabel !== (pushBack ? 'not_started' : 'succeeded') || nodeIteration(outgoing) !== iteration)
      throw mismatch('Dagu resume does not match the pending workflow intent')
    return true
  })

  // Replaying exactly the saved input also proves a transition persisted by a
  // request whose response was lost. Dagu rejects a different prior input.
  const endpoint = pushBack ? `push-back?expectedIteration=${dagu.iteration}` : 'complete'
  const response = await request(connection, `${path}/human-tasks/${source.id}/${endpoint}`, {body:{receipt:jobId}})
  if (response?.dagName !== dagu.name || response?.dagRunId !== dagu.runId || response?.stepId !== source.id ||
      (pushBack && (response.rewindTo !== rewindTo || response.iteration !== iteration)))
    throw conflict('Dagu confirmed a different workflow transition')

  return poll(context, undefined, select)
}

export async function syncDagu(state, run) {
  const context = await readContext(state, run)
  const intent = context.dagu.pending
  if (intent?.kind === 'complete') await rebuild(context, run.step)
  switch (intent?.kind) {
    case 'start': return start(context)
    case 'complete':
    case 'push-back': return transition(context, intent)
    default: throw conflict('Invalid Dagu workflow intent')
  }
}

const openRuns = new Set(['not_started', 'queued', 'running', 'waiting'])

// Ends a run that a person discarded, and returns only once Dagu has nothing left of it to run. Dagu stops what is
// running and dequeues what is queued, and offers neither for a waiting run. So the open checkpoint is completed, which
// queues the run, and the run is taken off the queue. One that Dagu dispatched first waits at its next checkpoint,
// where the same applies. Every checkpoint is a human task, so completing one executes nothing. Safe to repeat.
export async function endDagu(state, run) {
  const {dagu} = run
  if (!validDaguIdentity(dagu)) throw conflict('Invalid Dagu run identity')
  const problem = daguServiceProblem(state, dagu)
  if (problem) {
    // A private run never moves to another service, and nothing runs it there: there is nothing to end.
    if ((dagu.service ?? 'private') === 'private') return
    throw unavailable(problem)
  }
  const connection = await daguConnection(state)
  const path = `/dag-runs/${dagu.name}/${dagu.runId}`
  const receipt = run.jobId ?? dagu.runId
  const dequeue = () => request(connection, `${path}/dequeue`, {allow:[400, 404, 409], empty:true})
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await readEstablishedRun(connection, path)
    if (response === allowedError) return
    const details = response?.dagRunDetails
    if (details?.name !== dagu.name || details?.dagRunId !== dagu.runId)
      throw conflict('Dagu run identity does not match')
    const {statusLabel:status, nodes} = details
    if (!openRuns.has(status)) return
    const open = status === 'waiting' && Array.isArray(nodes) && nodes.find(node => node?.statusLabel === 'waiting')
    if (open) {
      if (!/^stage_([1-9]|1[0-2])$/.test(open.step?.id)) throw conflict('Dagu returned an invalid graph checkpoint')
      await request(connection, `${path}/human-tasks/${open.step.id}/complete`, {body:{receipt}, allow:[400, 409]})
      await dequeue()
    } else if (status === 'queued') await dequeue()
    else if (status === 'running') await request(connection, `${path}/stop`, {body:{}, allow:[400, 404, 409], empty:true})
    await delay(250)
  }
  throw unavailable('Dagu has not ended the run yet')
}
