import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { publicationDetails, publicationStatus } from './publication.js'
import { touchSocket } from './process-group.js'
import { runState, validateId } from './run-state.js'

const terminal = new Set(['review', 'failed', 'paused', 'interrupted', 'awaiting-approval'])
const active = new Set(['planning', 'worker-preparing', 'attempt', 'verifying', 'reviewing'])

function phaseEvent(history) {
  return history.findLast(event => event.type === 'starting' || active.has(event.type) || terminal.has(event.type))
}

export function queueDirectory(directory) {
  return join(directory, '..', 'crew-queue')
}

export function inboxIdentity(task) {
  if (typeof task?.key !== 'string' || typeof task.url !== 'string') return
  const { key, url } = task
  const github = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(key)
  let identity
  if (github) {
    const [, repo, number] = github
    if (url !== 'https://github.com/' + repo + '/issues/' + number ||
        !Number.isSafeInteger(Number(number))) return
    identity = ['github', repo, Number(number)]
  } else {
    if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key)) return
    const parsed = URL.parse(url)
    if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return
    const browse = /(?:^|\/)browse\/([^/]+)\/?$/.exec(parsed.pathname)
    if (browse) {
      const urlKey = decodeURIComponentSafe(browse[1])
      if (urlKey === undefined || (/^[A-Z][A-Z0-9_]*-[0-9]+$/i.test(urlKey) && urlKey !== key)) return
    }
    identity = ['jira', parsed.origin, key]
  }
  return identity[0] + '-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 40)
}

function decodeURIComponentSafe(value) {
  try { return decodeURIComponent(value) } catch { return undefined }
}

export function queueRunId(id, revision) {
  return 'queue-' + createHash('sha256').update(JSON.stringify([id, revision])).digest('hex').slice(0, 40)
}

export function inboxKey(row) {
  if (typeof row.id === 'string' && row.id === inboxIdentity(row.task) &&
      typeof row.revision === 'string' && /^[a-f0-9]{64}$/.test(row.revision)) return row.task.key
}

function inboxEventKey(queue, runId, { transition = false } = {}) {
  if (!/^queue-[a-f0-9]{40}$/.test(runId)) return
  const state = runState(queue, 'state').read()
  if (!transition && !state?.reserved?.[runId]) return
  const definition = state?.definitions?.[runId]
  const task = definition?.task
  if (task?.id !== runId) return
  const entry = definition?.id === undefined
    ? state?.manifest?.tasks?.find(item => item.runId === runId)
    : definition
  if (entry) {
    if (queueRunId(entry.id, entry.revision) !== runId) return
    return inboxKey({ id: entry.id, revision: entry.revision, task })
  }

  // A revision superseded by an older Crew may only have its task definition.
  // Match the normalized inbox title against its structured metadata.
  if (!inboxIdentity(task) || typeof task.title !== 'string' || typeof task.description !== 'string') return
  const heading = /^Issue title: [^\n]+\n/.exec(task.title)
  if (heading && task.title.slice(heading[0].length) ===
      `Issue key: ${task.key}\nIssue URL: ${task.url}\nIssue description: ${task.description}`) return task.key
}

const providerActivity = new Set([
  'Codex inició la tarea', 'Codex terminó la tarea',
  'Ejecutando un comando', 'Comando completado', 'Comando con error',
  'Claude inició la tarea', 'Claude está editando archivos', 'Claude terminó la tarea',
])
const checkExecutables = new Set(['bash', 'git', 'make', 'node', 'npm', 'npx', 'pnpm', 'pytest', 'python', 'python3', 'sh', 'true', 'yarn'])

export function monitorEventDetail({ type, message, command, checkNumber, exitCode }) {
  // Only render known labels and numeric metadata. Arguments, paths, output
  // and arbitrary error messages can contain credentials or private context.
  switch (type) {
    case 'activity':
      if (providerActivity.has(message)) return message
      if (typeof message !== 'string') return
      if (message.startsWith('Codex aplicó cambios: ')) return 'Codex aplicó cambios'
      if (message.startsWith('Claude inició la tarea · ')) return 'Claude inició la tarea'
      return
    case 'check':
    case 'checked': {
      const label = type === 'checked' ? 'Control exitoso' : 'Control'
      const executable = Array.isArray(command) ? command[0] : undefined
      return checkExecutables.has(executable) ? label + ' con ' + executable : label
    }
    case 'check-failed':
      return Number.isSafeInteger(checkNumber) && checkNumber > 0 && Number.isSafeInteger(exitCode)
        ? `Control ${checkNumber} falló (código ${exitCode})` : 'Control fallido'
    case 'failed':
      if (message === 'No changes to review') return 'No hay cambios para revisar'
      if (message === 'Candidate changed during verification' ||
          (typeof message === 'string' && message.startsWith('El candidato cambió durante la verificación'))) {
        return 'El candidato cambió durante la verificación'
      }
      if (message === 'Failed to prepare worktree') return 'No se pudo preparar el worktree'
      if (typeof message === 'string' && /^(?:Check failed: |Check [0-9]+ (?:failed |could not complete ))/.test(message)) {
        return 'Falló un control de la ejecución'
      }
      return 'Falló la ejecución'
  }
}

function display(directory, event, { details = false, position } = {}) {
  const { time, id, type, title, files, branch, cwd, command, message } = event
  // Any relevant result has its own publication event.
  if (type === 'publication-inspection' || type === 'agent-session') return
  const transition = type.startsWith('queue-')
  const key = transition ? inboxEventKey(directory, id, { transition })
    : !details && ['plan', 'workflow-plan', 'steered', 'review-verdict', 'block'].includes(type)
      ? inboxEventKey(queueDirectory(directory), id) : undefined
  // Queue transitions keep the original message in the event log.
  let detail = transition && key ? key + ' · ' + message : message
  switch (type) {
    case 'plan': {
      const network = event.network ?? event.workflow?.worker?.network
      detail = [key || title, JSON.stringify(files), event.provider, event.model || 'modelo por defecto',
        network !== undefined && (network ? 'worker con red' : 'worker sin red'),
        !key && event.workflow?.criteria && 'Criterios: ' + event.workflow.criteria.join(' | '),
        event.workflow?.flow && 'flujo ' + event.workflow.flow.name].filter(Boolean).join(' · ')
      break
    }
    case 'workflow-plan': if (key) detail = key + ' · Plan registrado'; break
    case 'context-compression':
      detail = event.status === 'compressed'
        ? 'Contexto auxiliar comprimido · ' + event.inputBytes + ' → ' + event.outputBytes + ' bytes'
        : 'Se conserva el contexto auxiliar original · ' + event.inputBytes + ' bytes'
      break
    case 'workspace': detail = branch + ' · ' + cwd; break
    case 'scope':
    case 'out-of-scope': detail = files.join(', '); break
    case 'planning':
    case 'verifying':
    case 'reviewing':
    case 'attempt': detail = event.stage ? '' : [event.attempt, event.provider, event.model].join(' · '); break
    case 'steered': detail = key ? key + ' · Instrucción registrada' : event.instruction; break
    case 'check': detail = command.join(' '); break
    case 'checked': detail = 'OK · ' + command.join(' '); break
    case 'review-verdict': detail = [key, event.verdict, ...event.findings.map(({ path, line, message }) => {
      const location = path + (line === null ? '' : ':' + line)
      return key ? location : location + ' · ' + message
    })].filter(value => value !== undefined).join(' · '); break
    case 'blocks': detail = event.mode === 'parallel' ? event.count + ' bloques' : 'Flujo serial · ' + event.reason; break
    case 'block': detail = [event.block, !key && event.name, event.status, event.detail].filter(Boolean).join(' · '); break
    case 'publication': detail = publicationDetails(event); break
    case 'review': detail = 'Listo para revisar · ' + cwd; break
    case 'stage-started':
    case 'stage-finished':
      detail = [event.flow, event.stageId + ' (' + event.stageType + ')', 'visita ' + event.visit, event.result]
        .filter(Boolean).join(' · ')
      break
    case 'awaiting-approval': if (event.flow) detail = message + '\n' + event.flow; break
  }
  if (event.stage && type !== 'publication') {
    // Validating a pull request starts before any worker, at attempt zero.
    detail = [event.stage, event.stageId && 'etapa ' + event.stageId, event.attempt !== 0 && 'intento ' + event.attempt, event.provider,
      event.model, detail].filter(Boolean).join(' · ')
  }
  if (position) detail = [detail, position].filter(Boolean).join(' · ')
  const cleanLine = line => line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  const value = String(detail ?? '')
  const multiline = type === 'workflow-plan' || (type === 'awaiting-approval' && event.flow)
  const rendered = multiline ? value.split('\n').map(cleanLine).join('\n    ') : cleanLine(value)
  // Stored in UTC, shown in the local time zone.
  console.log(new Date(time).toTimeString().slice(0, 8) + '  ' + id + '  ' + type + '  ' + rendered)
}

function pathFor(directory, id) {
  validateId(id)
  return join(directory, id + '.jsonl')
}

export function hasEvents(directory, id) {
  return existsSync(pathFor(directory, id))
}

export function openRun(directory, id) {
  const file = pathFor(directory, id)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  closeSync(openSync(file, 'wx', 0o600))
  return continueRun(directory, id)
}

function hasUnterminatedTail(fd) {
  const { size } = fstatSync(fd)
  const last = Buffer.alloc(1)
  return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10
}

// Only the run owner may seal a record left behind by an interrupted writer.
export function reconcileEventTail(directory, id) {
  const file = pathFor(directory, id)
  if (!existsSync(file)) return
  const fd = openSync(file, 'a+')
  try {
    if (hasUnterminatedTail(fd)) appendFileSync(fd, '\n')
  } finally {
    closeSync(fd)
  }
}

export function continueRun(directory, id, { display: show = true } = {}) {
  const file = pathFor(directory, id)
  return details => {
    const event = { time: new Date().toISOString(), id, ...details }
    const fd = openSync(file, 'a+', 0o600)
    try {
      appendFileSync(fd, (hasUnterminatedTail(fd) ? '\n' : '') + JSON.stringify(event) + '\n')
    } finally {
      closeSync(fd)
    }
    if (show) display(directory, event)
  }
}

export function events(directory, id) {
  try {
    // A writer may still be appending the last event.
    return readFileSync(pathFor(directory, id), 'utf8').split('\n').slice(0, -1).flatMap(line => {
      try {
        const event = JSON.parse(line)
        return typeof event?.type === 'string' && event.type ? [event] : []
      } catch {
        // An interrupted append can leave a partial JSON record before the next event.
        return []
      }
    })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return []
  }
}

export function hasEvent(directory, id, type) {
  return events(directory, id).some(event => event.type === type)
}

export function runIds(directory) {
  const entries = existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : []
  const ids = entries.filter(entry => entry.isDirectory() || entry.name.endsWith('.jsonl'))
    .map(entry => entry.isDirectory() ? entry.name : entry.name.slice(0, -6))
    .filter(id => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id))
  return [...new Set(ids)].sort()
}

export function latestPhase(directory, id, history = events(directory, id)) {
  const type = phaseEvent(history)?.type
  return active.has(type) ? 'active' : type
}

export function showRuns(directory) {
  const ids = runIds(directory)
  if (!ids.length) console.log('Sin ejecuciones.')
  for (const id of ids) {
    const history = events(directory, id)
    const phase = phaseEvent(history)
    const last = phase && terminal.has(phase.type) ? phase : history.at(-1)
    const state = runState(directory, id).read()
    const publication = publicationStatus(state)
    const flow = state?.task?.workflow?.flow
    const position = flow && state.flow && 'flujo ' + flow.name + ' · etapa ' + state.flow.stage
    if (publication) {
      display(directory, { time: last?.time ?? new Date().toISOString(), id, type: 'publication', ...publication }, { position })
    } else if (last) {
      const stage = history.findLast(event => active.has(event.type) && event.stage)
      display(directory, stage ? { stage: stage.stage, attempt: stage.attempt, provider: stage.provider, model: stage.model, ...last } : last, { position })
    }
  }
}

export async function ownerIsLive(directory, id) {
  const root = join(directory, id)
  for (const name of readdirSync(root)) {
    if (!/^owner-.*\.json$/.test(name)) continue
    let claim
    try {
      claim = JSON.parse(readFileSync(join(root, name), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    const { owner, socket } = claim
    if (owner === 'execution' && await touchSocket(socket)) return true
  }
  return false
}

export async function watchRun(directory, id, recover = async () => {}, { details = false } = {}) {
  if (id !== undefined) validateId(id)
  const offsets = new Map()
  const displayedPublications = new Map()
  let followingRepair = false
  while (true) {
    await recover()
    const ids = id === undefined ? runIds(directory) : [id]
    for (const runId of ids) {
      const store = runState(directory, runId)
      let state = store.read()
      let repairing = false
      if (id !== undefined && (state?.repair || followingRepair)) {
        followingRepair = true
        repairing = await ownerIsLive(directory, runId)
        // The owner may have recorded the result while the lease was checked.
        state = store.read()
      }
      const publication = publicationStatus(state)
      if (repairing && publication?.stage === 'repair') {
        publication.status = 'pending'
        publication.reason = 'Reparación en curso.'
      }
      const history = events(directory, runId)
      if (id !== undefined && !history.length && !hasEvents(directory, id)) {
        throw new Error('No existe la ejecución ' + id)
      }
      const legacyResult = id !== undefined && !state
        ? history.find(event => event.type === 'review' || event.type === 'failed')
        : undefined
      const persistedResult = id !== undefined && !publication && ['review', 'failed'].includes(state?.phase)
        ? history.findLast(event => event.type === state.phase)
        : undefined
      const phase = persistedResult ?? legacyResult ?? phaseEvent(history)
      const canStop = id !== undefined && !followingRepair && !publication && terminal.has(phase?.type) &&
        (!state || state.phase === phase.type)
      const replayEnd = canStop && ['review', 'failed'].includes(phase.type)
        ? history.lastIndexOf(phase) + 1
        : history.length
      for (const event of history.slice(offsets.get(runId) ?? 0, replayEnd)) {
        display(directory, event, { details })
        if (event.type === 'publication') displayedPublications.set(runId, publicationDetails(event))
      }
      offsets.set(runId, history.length)
      if (publication) {
        const detail = publicationDetails(publication)
        if (displayedPublications.get(runId) !== detail) {
          display(directory, { time: new Date().toISOString(), id: runId, type: 'publication', ...publication })
          displayedPublications.set(runId, detail)
        }
        if (id !== undefined && !followingRepair && (publication.status !== 'pending' ||
          ['paused', 'interrupted', 'awaiting-approval'].includes(phase?.type))) return
      }
      if (canStop || (followingRepair && !repairing)) return
    }
    await delay(250)
  }
}
