import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { validateId } from './run-state.js'

const terminal = new Set(['review', 'failed', 'paused', 'interrupted', 'awaiting-approval'])
const active = new Set(['planning', 'attempt', 'verifying', 'reviewing'])

function phaseEvent(history) {
  return history.findLast(event => event.type === 'starting' || active.has(event.type) || terminal.has(event.type))
}

function display(event) {
  const { time, id, type, title, files, branch, cwd, command, message } = event
  let detail = message
  switch (type) {
    case 'plan': detail = [title, JSON.stringify(files), event.provider, event.model || 'modelo por defecto'].filter(Boolean).join(' · '); break
    case 'workspace': detail = branch + ' · ' + cwd; break
    case 'scope':
    case 'out-of-scope': detail = files.join(', '); break
    case 'planning':
    case 'verifying':
    case 'reviewing':
    case 'attempt': detail = event.stage ? '' : [event.attempt, event.provider, event.model].join(' · '); break
    case 'steered': detail = event.instruction; break
    case 'check': detail = command.join(' '); break
    case 'checked': detail = 'OK · ' + command.join(' '); break
    case 'review-verdict': detail = [event.verdict, ...event.findings.map(({ path, line, message }) =>
      path + (line === null ? '' : ':' + line) + ' · ' + message)].join(' · '); break
    case 'review': detail = 'Listo para revisar · ' + cwd; break
  }
  if (event.stage) {
    detail = [event.stage, 'intento ' + event.attempt, event.provider, event.model, detail].filter(Boolean).join(' · ')
  }
  const cleanLine = line => line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  const value = String(detail ?? '')
  const rendered = type === 'workflow-plan' ? value.split('\n').map(cleanLine).join('\n    ') : cleanLine(value)
  console.log(time.slice(11, 19) + 'Z  ' + id + '  ' + type + '  ' + rendered)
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

export function continueRun(directory, id, { display: show = true } = {}) {
  const file = pathFor(directory, id)
  return details => {
    const event = { time: new Date().toISOString(), id, ...details }
    const fd = openSync(file, 'a+', 0o600)
    try {
      const { size } = fstatSync(fd)
      const last = Buffer.alloc(1)
      const brokenTail = size && readSync(fd, last, 0, 1, size - 1) && last[0] !== 10
      appendFileSync(fd, (brokenTail ? '\n' : '') + JSON.stringify(event) + '\n')
    } finally {
      closeSync(fd)
    }
    if (show) display(event)
  }
}

export function events(directory, id) {
  try {
    // A writer may still be appending the last event.
    return readFileSync(pathFor(directory, id), 'utf8').split('\n').slice(0, -1).flatMap(line => {
      try {
        return [JSON.parse(line)]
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

export function latestPhase(directory, id) {
  const type = phaseEvent(events(directory, id))?.type
  return active.has(type) ? 'active' : type
}

export function showRuns(directory) {
  const ids = runIds(directory)
  if (!ids.length) console.log('Sin ejecuciones.')
  for (const id of ids) {
    const history = events(directory, id)
    const phase = phaseEvent(history)
    const last = phase && terminal.has(phase.type) ? phase : history.at(-1)
    if (last) {
      const stage = history.findLast(event => active.has(event.type) && event.stage)
      display(stage ? { stage: stage.stage, attempt: stage.attempt, provider: stage.provider, model: stage.model, ...last } : last)
    }
  }
}

export async function watchRun(directory, id, recover = async () => {}) {
  if (id !== undefined) validateId(id)
  const offsets = new Map()
  while (true) {
    await recover()
    const ids = id === undefined ? runIds(directory) : [id]
    for (const runId of ids) {
      const history = events(directory, runId)
      if (id !== undefined && !history.length && !hasEvents(directory, id)) {
        throw new Error('No existe la ejecución ' + id)
      }
      for (const event of history.slice(offsets.get(runId) ?? 0)) {
        display(event)
        if (id !== undefined && ['review', 'failed'].includes(event.type)) return
      }
      offsets.set(runId, history.length)
      const phase = phaseEvent(history)
      if (id !== undefined && ['paused', 'interrupted', 'awaiting-approval'].includes(phase?.type)) return
    }
    await delay(250)
  }
}
