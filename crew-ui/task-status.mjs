import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { area, identityPattern, withMutex, writeJson } from './operator.mjs'

export const taskStatusLabels = Object.freeze({
  unset:'Sin estado', planned:'Planificada', dev:'En desarrollo', review:'En revisión',
  qa:'En QA', docs:'Documentación', waiting:'En espera', blocked:'Bloqueada',
  approval:'Por aprobar', done:'Finalizada',
})

// Resolve only observed session names. Stage definitions never create sidebar
// entries. Historical row keys still resolve even before a flow was recorded.
async function taskResolver(state) {
  const {flowTaskKeys} = await import('./flows.mjs')
  const keys = await flowTaskKeys(state)
  return session => keys.get(session) ?? session.replace(/^(.+-\d+)-(dev|review|qa|doc)$/i, '$1')
}
const pathFor = state => join(area(state), 'task-status.json')
const valid = status => typeof status === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(status) && !Object.hasOwn(Object.prototype, status)
const record = value => value && typeof value === 'object' && !Array.isArray(value)

function workflow(config, error = null) {
  const labels = config.labels ?? taskStatusLabels
  if (!record(config) || Object.keys(config).some(key => !['labels','transitions','roles','retry','requireEvidence'].includes(key)) ||
      !record(labels) || config.labels === null || !Object.keys(labels).some(code => code !== 'unset') ||
      Object.entries(labels).some(([code,label]) => !valid(code) || typeof label !== 'string' || !label.trim() || label.length > 80))
    throw Error('Invalid workflow labels')
  const names = {unset:taskStatusLabels.unset, ...labels}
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
  if (!record(roles) || Object.entries(roles).some(([code, role]) => !codes.includes(code) ||
    typeof role !== 'string' || !identityPattern.test(role))) throw Error('Invalid workflow roles')
  if (retry !== undefined && (!record(retry) || !Array.isArray(retry.from) || !retry.from.length ||
    !Number.isSafeInteger(retry.limit) || retry.limit < 1 || !codes.includes(retry.to) ||
    !codes.includes(retry.escalate) || retry.to === retry.escalate || retry.from.some(code =>
      !codes.includes(code) || code === retry.to || code === retry.escalate ||
      !transitions[code].includes(retry.to) || !transitions[code].includes(retry.escalate))))
    throw Error('Invalid workflow retry policy')
  return {taskRequireEvidence:requireEvidence, taskRoles:roles, taskRetry:retry ?? null, taskStatusLabels:names, taskTransitions:transitions, taskWorkflowError:error}
}

export async function readWorkflow(state) {
  let file
  try {
    file = await open(join(state, 'workflow.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.size > 65536) throw Error('Invalid workflow file')
    return workflow(JSON.parse(await file.readFile('utf8')))
  } catch (error) {
    return error.code === 'ENOENT' ? workflow({}) : workflow({}, 'Revisá .crew/workflow.json. La edición de estados está deshabilitada.')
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

export async function taskView(state, sessions) {
  const {tasks, history} = await load(state)
  const taskKey = await taskResolver(state)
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
  return {...view, taskKeys, taskStatuses, taskHistory}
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

export async function setTaskStatus(state, session, status, handoff) {
  const note = checkedHandoff(handoff)
  if (typeof session !== 'string' || !identityPattern.test(session) || !valid(status))
    throw Object.assign(Error('Sesión o estado inválido.'), {status:400})
  return withMutex(state, 'task-status', async () => {
    const task = (await taskResolver(state))(session)
    const {tasks, history} = await load(state)
    const {taskStatusLabels:labels, taskTransitions, taskWorkflowError, taskRoles, taskRequireEvidence, taskRetry:retry} = await readWorkflow(state)
    if (taskWorkflowError) throw Object.assign(Error(taskWorkflowError), {status:409})
    if (!Object.hasOwn(labels, status)) throw Object.assign(Error('Estado inválido.'), {status:400})
    const current = tasks.get(task) ?? 'unset'
    if (current !== status && !(taskTransitions[current] ?? ['unset']).includes(status))
      throw Object.assign(Error('Transición no permitida por el proyecto.'), {status:409})
    if (current === status && !handoff) return {task,status}
    const entries = history.get(task) ?? []
    const entry = {...note, session, at:new Date().toISOString(), from:current, status}
    if (retry && retry.from.includes(current) && status === retry.to) {
      entry.attempt = 1 + entries.filter(item => retry.from.includes(item.from) &&
        (item.requested ?? item.status) === retry.to).length
      if (entry.attempt >= retry.limit) {
        entry.requested = status
        entry.status = status = retry.escalate
        entry.blocker = 'Se alcanzó el límite de devoluciones (' + retry.limit + '). ' + (note.blocker ?? '')
        entry.next = 'Requiere intervención antes de reanudar.'
        delete entry.role
      }
    }
    if (current !== status && taskRequireEvidence.includes(status) && !note.evidence)
      throw Object.assign(Error('Esta etapa requiere evidencia mediante el operador.'), {status:409})
    entry.role ??= taskRoles[status]
    entries.push(entry)
    history.set(task,entries)
    if (status === 'unset') tasks.delete(task)
    else tasks.set(task, status)
    await writeJson(pathFor(state), {version:1, tasks:Object.fromEntries(tasks), history:Object.fromEntries(history)})
    return {task, status}
  })
}
