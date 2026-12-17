import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireLock } from './task-locks.mjs'

export const canonicalTask = session => session.replace(/^(.+-\d+)-(dev|review|qa|doc)$/i, '$1')

export async function withTaskClaim(state, task, fn) {
  const key = createHash('sha256').update(canonicalTask(task)).digest('hex')
  const lock = await acquireLock(state, 'flow-claim-' + key)
  if (!lock) throw Object.assign(Error('Task ownership busy'), {code:'busy',status:409})
  try { return await fn() } finally { await lock.release() }
}


const record = value => value && typeof value === 'object' && !Array.isArray(value)
const deny = message => { throw Object.assign(Error(message), {status:409}) }

export function parseFlowPolicy(value = {}, codes) {
  const {strict = false, requireBoard = false, allowStandalone = true, requiredEvidence = {}, allowedPaths} = value
  if (!record(value) || Object.keys(value).some(key => !['strict','requireBoard','allowStandalone','requiredEvidence','allowedPaths'].includes(key)) ||
      [strict,requireBoard,allowStandalone].some(flag => typeof flag !== 'boolean') ||
      !record(requiredEvidence) || Object.entries(requiredEvidence).some(([key,fields]) =>
        !codes.includes(key) || !Array.isArray(fields) || fields.some(field => typeof field !== 'string' || !/^[\w-]{1,80}$/.test(field))) ||
      (allowedPaths !== undefined && (!Array.isArray(allowedPaths) || !allowedPaths.length || allowedPaths.some(path =>
        !Array.isArray(path) || !path.length || path.some(code => !codes.includes(code))))))
    throw Error('Invalid flow policy')
  return {strict,requireBoard,allowStandalone,requiredEvidence,allowedPaths}
}

export async function policyFor(state) {
  const {readWorkflow} = await import('./task-status.mjs')
  const {taskWorkflowError,flowPolicy} = await readWorkflow(state)
  if (taskWorkflowError) deny(taskWorkflowError)
  return flowPolicy
}

async function reservation(state, task) {
  if (typeof task !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(task)) deny('Invalid flow task')
  const file = await open(join(state,'flows',task + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 2097152) deny('Invalid flow reservation')
    const run = JSON.parse(await file.readFile('utf8'))
    if (run.task !== task) deny('Flow task changed')
    return run
  } finally { await file.close() }
}

export async function taskOwners(state) {
  const {flowTaskKeys} = await import('./flows.mjs')
  const keys = await flowTaskKeys(state)
  const key = session => keys.get(session) ?? canonicalTask(session)
  return {key, owned:task => keys.has(task), tasks:new Set(keys.values())}
}

// Only this task is claimed while GitHub is queried. The caller then checks
// both the local status and the reservation again under the short write lock.
export async function mergedProof(state, task, current) {
  const run = await reservation(state,task)
  const {verifyMergedFlow} = await import('./flow-board.mjs')
  let proof
  try { proof = await verifyMergedFlow(state,run) }
  catch { deny('GitHub no confirmó el merge del PR y la revisión del flujo completado.') }
  return {task,current,jobId:run.jobId,itemId:run.board.itemId,version:run.version,proof}
}

export async function assertStatusOwner(state, policy, owners, task, status, attempt, merge, current) {
  if (!policy.strict) return
  if (status === 'done') {
    if (attempt || !merge || merge.task !== task || merge.current !== current || !owners.owned(task))
      deny('La finalización requiere verificación remota.')
    const run = await reservation(state,task)
    if (run.status !== 'completed' || run.jobId !== merge.jobId || run.version !== merge.version ||
        run.board?.itemId !== merge.itemId || run.board?.head !== merge.proof.head || run.board?.url !== merge.proof.url)
      deny('El flujo cambió durante la verificación del merge.')
    return
  }
  if (!attempt) {
    if (owners.owned(task) || !policy.allowStandalone) deny('El estado de esta tarea lo administra el flujo.')
    return
  }
  const run = await reservation(state,task)
  if (attempt.flowTask !== task || !run.jobId || attempt.attemptId !== run.jobId || run.status !== 'queued' ||
      run.steps[run.step-1]?.status !== status || (policy.requireBoard && !run.board))
    deny('El intento no corresponde al paso reservado.')
}

export async function assertStandalone(state, session, agent, trustedSupervisor = false) {
  const policy = await policyFor(state)
  if (!policy.strict) return
  if (agent === 'supervisor' && !trustedSupervisor) deny('Solo se admite un supervisor iniciado explícitamente desde la interfaz.')
  const owners = await taskOwners(state)
  if (owners.owned(owners.key(session)) || (!policy.allowStandalone && !trustedSupervisor))
    deny('La tarea requiere una ejecución de flujo.')
}

export async function verifyReservedJob(state, job) {
  const policy = await policyFor(state)
  if (!policy.strict) return
  const run = await reservation(state,job.origin?.session)
  const {kind,agent,session,model} = job.target
  if (!job.id || kind !== 'new-session' || (policy.requireBoard && !run.board)) deny('Invalid flow job')
  if (job.completion === true && !job.flow && run.status === 'completed' && model === 'sonnet' &&
      run.completionJobs?.some(item => item.jobId === job.id && item.agent === agent && item.session === session &&
        ['pending','queued'].includes(item.status))) return
  if (job.flow !== true || job.completion || run.status !== 'queued' || run.jobId !== job.id || run.session !== session ||
      !job.nativeId || run.sessionId !== job.nativeId || run.model !== model || run.steps[run.step-1]?.agent !== agent)
    deny('Flow reservation changed')
}
