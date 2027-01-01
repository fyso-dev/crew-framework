import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { parseFlowPolicy, parseTaskCommands, mergedProof, taskOwners, assertStatusOwner, withTaskClaim } from './flow-policy.mjs'
import { area, identityPattern, withMutex, writeJson } from './operator.mjs'
import { extensionUse } from './flow-templates.mjs'
import { parseRouting } from './model-routing.mjs'
import { parseLimits } from './token-limits.mjs'

export const taskStatusLabels = Object.freeze({
  unset:'Sin estado', planned:'Planificada', design:'Diseño', dev:'En desarrollo', review:'En revisión',
  qa:'En QA', docs:'Documentación', waiting:'En espera', blocked:'Bloqueada',
  approval:'Por aprobar', done:'Finalizada',
})

const pathFor = state => join(area(state), 'task-status.json')
const valid = status => typeof status === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(status) && !Object.hasOwn(Object.prototype, status)
const record = value => value && typeof value === 'object' && !Array.isArray(value)

// Whether workflow.json itself names `design`. It then stays a status even if flows.json cannot be read.
function namesDesign({transitions, roles, retry, requireEvidence, flowPolicy}) {
  const keys = value => record(value) ? Object.keys(value) : []
  const list = value => Array.isArray(value) ? value : []
  return [
    ...keys(transitions), ...keys(transitions).flatMap(code => list(transitions[code])), ...keys(roles),
    ...list(retry?.from), retry?.to, retry?.escalate, ...list(requireEvidence),
    ...keys(flowPolicy?.requiredEvidence), ...list(flowPolicy?.allowedPaths).flatMap(list),
  ].includes('design')
}

// `design` is a status of a project only when one of its extended templates uses it or workflow.json names it.
// The command of each status whose stage has engine "local": an argument array, run without a shell.
function parseLocalStages(value = {}, codes) {
  if (!record(value) || Object.entries(value).some(([code,command]) => !codes.includes(code) ||
      !Array.isArray(command) || !command.length || command.length > 20 ||
      command.some(part => typeof part !== 'string' || !part || part.length > 200 || /[\u0000-\u001f\u007f]/.test(part))))
    throw Object.assign(Error('Invalid workflow localStages'),
      {detail:'localStages asocia un estado con 1 a 20 textos (el programa y sus argumentos), de hasta 200 caracteres.'})
  return value
}

export function workflow(config, error = null, extended = false) {
  const labels = config.labels ?? taskStatusLabels
  if (!record(config) || Object.keys(config).some(key => !['labels','transitions','roles','routing','retry','requireEvidence','flowPolicy','taskCommands','limits','localStages'].includes(key)) ||
      !record(labels) || config.labels === null || !Object.keys(labels).some(code => code !== 'unset') ||
      Object.entries(labels).some(([code,label]) => !valid(code) || typeof label !== 'string' || !label.trim() || label.length > 80))
    throw Error('Invalid workflow labels')
  const names = {unset:taskStatusLabels.unset, ...labels}
  const design = extended || namesDesign(config)
  if (!design && config.labels === undefined) delete names.design
  if (design && !Object.hasOwn(names,'design')) names.design = taskStatusLabels.design
  const codes = Object.keys(names)
  const rules = config.transitions
  if (rules !== undefined && (!record(rules) || Object.entries(rules).some(([code, next]) =>
    !codes.includes(code) || !Array.isArray(next) || next.some(target => !codes.includes(target)))))
    throw Error('Invalid workflow transitions')
  const transitions = Object.fromEntries(codes.map(code => [code,
    error ? [] : rules?.[code] ?? (rules && code !== 'unset' ? [] : codes.filter(target => target !== code))]))
  const {roles = {}, retry, requireEvidence = []} = config
  if (!Array.isArray(requireEvidence) || requireEvidence.some(code => !codes.includes(code)))
    throw Error('Invalid workflow evidence requirements')
  if (!record(roles) || Object.keys(roles).some(code => !codes.includes(code))) throw Error('Invalid workflow roles')
  // taskRoles stays a map of names. Routes travel apart, and only when the project sets them.
  const routed = parseRouting(roles, config.routing)
  if (retry !== undefined && (!record(retry) || !Array.isArray(retry.from) || !retry.from.length ||
    (retry.globalFlowLimit !== undefined && typeof retry.globalFlowLimit !== 'boolean') ||
    !Number.isSafeInteger(retry.limit) || retry.limit < 1 || !codes.includes(retry.to) ||
    !codes.includes(retry.escalate) || retry.to === retry.escalate || retry.from.some(code =>
      !codes.includes(code) || code === retry.to || code === retry.escalate ||
      !transitions[code].includes(retry.to) || !transitions[code].includes(retry.escalate))))
    throw Error('Invalid workflow retry policy')
  const commands = parseTaskCommands(config.taskCommands)
  const limits = parseLimits(config.limits)
  const localStages = parseLocalStages(config.localStages,codes)
  return {...(commands.length ? {taskCommands:commands} : {}), ...(limits ? {taskLimits:limits} : {}), ...(Object.keys(localStages).length ? {localStages} : {}), flowPolicy:parseFlowPolicy(config.flowPolicy,codes),taskRequireEvidence:requireEvidence, taskRoles:routed.roles,
    ...(Object.keys(routed.routes).length ? {taskRoutes:routed.routes} : {}),
    ...(routed.routing ? {taskRouting:routed.routing} : {}), taskRetry:retry ?? null, taskStatusLabels:names, taskTransitions:transitions, taskWorkflowError:error}
}

export async function readWorkflow(state) {
  const design = (await extensionUse(state)).statuses.has('design')
  let file
  try {
    file = await open(join(state, 'workflow.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.size > 65536) throw Error('Invalid workflow file')
    return workflow(JSON.parse(await file.readFile('utf8')), null, design)
  } catch (error) {
    return workflow({}, error.code === 'ENOENT' ? null :
      ['Revisa .crew/workflow.json.',error.detail,'La edición de estados está deshabilitada.'].filter(Boolean).join(' '), design)
  } finally { await file?.close() }
}

async function load(state) {
  let file
  try { file = await open(pathFor(state), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { if (error.code === 'ENOENT') return {tasks:new Map(), history:new Map()}; throw error }
  try {
    const data = JSON.parse(await file.readFile('utf8'))
    if (data?.version !== 1 || !data.tasks || typeof data.tasks !== 'object' || Array.isArray(data.tasks) ||
        !Object.entries(data.tasks).every(([key, status]) => identityPattern.test(key) && valid(status)))
      throw Error('Invalid task status file')
    const {history = {}} = data
    if (!record(history) || Object.values(history).some(entries => !Array.isArray(entries) ||
        entries.some(entry => !record(entry) || !valid(entry.status)))) throw Error('Invalid task history')
    return {tasks:new Map(Object.entries(data.tasks)), history:new Map(Object.entries(history))}
  } finally { await file.close() }
}

/** The status of a task named by its own key, without reading every flow to resolve session aliases. */
export const taskStatusOf = async (state, task) => (await load(state)).tasks.get(task) ?? 'unset'

export async function taskView(state, sessions) {
  const {tasks, history} = await load(state)
  const {key:taskKey,tasks:owned} = await taskOwners(state)
  const taskKeys = Object.fromEntries([...new Set(sessions)].map(session => [session, taskKey(session)]))
  const taskStatuses = Object.fromEntries(Object.entries(taskKeys).map(([session,key]) => [session, tasks.get(key) ?? 'unset']))
  const view = await readWorkflow(state)
  for (const code of Object.values(taskStatuses)) {
    if (Object.hasOwn(view.taskStatusLabels, code)) continue
    view.taskStatusLabels[code] = code + ' (anterior)'
    view.taskTransitions[code] = view.taskWorkflowError ? [] : ['unset']
  }
  const taskHistory = Object.fromEntries([...new Set(Object.values(taskKeys))]
    .filter(key => history.has(key)).map(key => [key, history.get(key).slice(-10)]))
  const flowOwned = Object.fromEntries(view.flowPolicy.strict || view.flowPolicy.approvalActions.length ? [...owned].map(task => [task,true]) : [])
  return {...view, flowOwned, taskKeys, taskStatuses, taskHistory}
}

export const handoffLimits = {summary:500, evidence:1000, next:500, blocker:500, role:80}

function checkedHandoff(data) {
  if (data === undefined) return {}
  if (!record(data) || !Object.keys(data).length || Object.entries(data).some(([key, value]) =>
    !Object.hasOwn(handoffLimits,key) || typeof value !== 'string' || !value.trim() ||
    value.length > handoffLimits[key] || (key === 'role' && !identityPattern.test(value))))
    throw Object.assign(Error('Datos de entrega inválidos.'), {status:400})
  return data
}

// Which return of the task this one would be, by the project's `retry` policy.
const returnAttempt = (entries, retry) => 1 + entries.filter(item => retry.from.includes(item.from) &&
  (item.requested ?? item.status) === retry.to).length

/** Whether `retry.limit` would escalate a return from `from` to `to` instead of allowing it. */
export async function returnLimitReached(state, session, from, to) {
  const {taskRetry:retry} = await readWorkflow(state)
  if (!retry || !retry.from.includes(from) || retry.to !== to) return false
  const task = (await taskOwners(state)).key(session)
  return returnAttempt((await load(state)).history.get(task) ?? [], retry) >= retry.limit
}

export async function setTaskStatus(state, session, status, handoff, attempt) {
  const note = checkedHandoff(handoff)
  if (typeof session !== 'string' || !identityPattern.test(session) || !valid(status))
    throw Object.assign(Error('Sesión o estado inválido.'), {status:400})
  const change = merge => withMutex(state, 'task-status', async () => {
    const owners = await taskOwners(state)
    const task = owners.key(session)
    const {tasks, history} = await load(state)
    const {flowPolicy,taskStatusLabels:labels, taskTransitions, taskWorkflowError, taskRoles, taskRequireEvidence, taskRetry:retry} = await readWorkflow(state)
    if (taskWorkflowError) throw Object.assign(Error(taskWorkflowError), {status:409})
    if (!Object.hasOwn(labels, status)) throw Object.assign(Error('Estado inválido.'), {status:400})
    const current = tasks.get(task) ?? 'unset'
    await assertStatusOwner(state,flowPolicy,owners,task,status,attempt,merge,current)
    if (merge && !flowPolicy.strict) throw Object.assign(Error('Flow policy changed'), {status:409})
    if (attempt?.expectedStatus !== undefined && attempt.expectedStatus !== current)
      throw Object.assign(Error('Task status changed before launch'), {status:409})
    if (current !== status && !(taskTransitions[current] ?? ['unset']).includes(status))
      throw Object.assign(Error('Transición no permitida por el proyecto.'), {status:409})
    if (current === status && !handoff) return {task,status}
    const entries = history.get(task) ?? []
    const entry = {...note, session, at:new Date().toISOString(), from:current, status}
    if (retry && retry.from.includes(current) && status === retry.to) {
      entry.attempt = returnAttempt(entries, retry)
      // A flow's small-fix round (#98) is the one return let through past the limit.
      if (entry.attempt >= retry.limit && !attempt?.smallFix) {
        entry.requested = status
        entry.status = status = retry.escalate
        entry.blocker = 'Se alcanzó el límite de devoluciones (' + retry.limit + '). ' + (note.blocker ?? '')
        entry.next = 'Requiere intervención antes de reanudar.'
        delete entry.role
      }
    }
    if (merge) {
      const {head,mergeCommit,url,verifiedAt} = merge.proof
      entry.evidence = [url, 'head ' + head, 'merge ' + mergeCommit, verifiedAt].join(' · ')
      entry.merge = merge.proof
    }
    if (!merge && flowPolicy.strict && status === 'done') throw Object.assign(Error('La finalización requiere verificación remota.'), {status:409})
    if (current !== status && taskRequireEvidence.includes(status) && !entry.evidence)
      throw Object.assign(Error('Esta etapa requiere evidencia mediante el operador.'), {status:409})
    entry.role ??= taskRoles[status]
    entries.push(entry)
    history.set(task,entries)
    if (status === 'unset') tasks.delete(task)
    else tasks.set(task, status)
    await writeJson(pathFor(state), {version:1, tasks:Object.fromEntries(tasks), history:Object.fromEntries(history)})
    return {task, status}
  })
  if (attempt) return change()
  const owners = await taskOwners(state)
  const task = owners.key(session)
  return withTaskClaim(state,task,async () => {
    if (status === 'done' && owners.owned(task) && (await readWorkflow(state)).flowPolicy.strict) {
      const current = (await load(state)).tasks.get(task) ?? 'unset'
      return change(await mergedProof(state,task,current))
    }
    return change()
  })
}
