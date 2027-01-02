import { recordedPublication } from './delivery.js'
import { events, latestPhase, queueDirectory, runIds } from './events.js'
import { publicationStatus } from './publication.js'
import { queueStatus } from './queue.js'
import { runState } from './run-state.js'

const statuses = new Set([
  'ready', 'blocked', 'accepted', 'intervention', 'starting', 'active',
  'awaiting-approval', 'review', 'failed', 'paused', 'interrupted', 'pending', 'merged', 'published',
])
const stages = new Set([
  'planning', 'executing', 'checking', 'verifying', 'reviewing',
  'queued', 'publishing', 'published', 'inspected', 'repair', 'failed', 'interrupted',
])
const ciValues = new Set(['none', 'pending', 'passed', 'failed'])
const reasons = new Set([
  'operator', 'scope', 'candidate-changed', 'worker-launch-unconfirmed', 'worker-launch-interrupted',
  'worker-spawn-failed', 'provider-error', 'check-failed', 'check-repeated', 'check-exhausted', 'check-environment', 'worker-no-changes',
  'no-change-needed', 'no-change-accepted',
  'review-exhausted', 'repair-review-rejected', 'flow-returns-exhausted', 'flow-rejected',
  'flow-attempts-exhausted', 'pr-out-of-scope', 'pr-changed', 'pr-unavailable',
  'pr-worktree-changed', 'setup-failed',
])

function verifiedUrl(root, state, history) {
  if (!state?.task?.delivery || !history.some(event => event.type === 'delivery-pr-verified')) return null
  try {
    const { pr } = recordedPublication(root, state, history)
    const canonical = 'https://github.com/' + pr.repository + '/pull/' + pr.number
    if (Number.isSafeInteger(pr.number) && pr.number > 0 && pr.url.toLowerCase() === canonical.toLowerCase()) {
      return canonical
    }
  } catch {
    // Incomplete or inconsistent evidence is never exposed as a link.
  }
  return null
}

function snapshot({ name, repository, root, directory }, errors) {
  const options = { root, directory }
  const queued = new Map()
  let definitions
  try {
    definitions = runState(queueDirectory(directory), 'state').read()?.definitions
    for (const row of queueStatus(options, { allowMissing: true, allowUnreadableReservations: true })) {
      queued.set(row.runId, row)
    }
  } catch {
    errors.push({ project: name, reason: 'No se pudo leer la cola local.' })
  }

  const rows = []
  const ids = [...new Set([...queued.keys(), ...runIds(directory)])].sort()
  for (const runId of ids) {
    try {
      const row = queued.get(runId)
      const state = runState(directory, runId).read()
      const history = events(directory, runId)
      const publication = publicationStatus(state)
      const status = row?.status ?? publication?.status ?? state?.phase ?? latestPhase(directory, runId, history)
      if (!statuses.has(status)) continue
      const stage = publication?.stage ?? state?.checkpoint?.stage ?? history.findLast(event => stages.has(event.stage))?.stage
      const attempt = state?.workerAttempts ?? state?.checkpoint?.attempt
      // Without its reason, an accepted run would read as a reviewed change.
      const reason = state?.outcome?.noChange ? 'no-change-accepted'
        : state?.outcome?.reason ?? history.findLast(event => event.type === status)?.reason
      const definition = definitions && Object.hasOwn(definitions, runId) ? definitions[runId] : null
      const taskId = row?.id ?? definition?.id ?? runId
      const ci = row?.ci ?? publication?.ci
      rows.push({
        project: name, repository, taskId: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(taskId) ? taskId : runId,
        runId, status, stage: stages.has(stage) ? stage : null,
        attempt: Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : null,
        reason: reasons.has(reason) ? reason : null,
        ci: ciValues.has(ci) ? ci : null,
        prUrl: verifiedUrl(root, state, history),
      })
    } catch {
      errors.push({ project: name, runId, reason: 'No se pudo leer la ejecución local.' })
    }
  }
  return rows
}

export function showProjectStatus(projects, json) {
  const result = {
    schemaVersion: 1,
    projects: projects.map(({ name, repository }) => ({ project: name, repository })),
    rows: [],
    errors: [],
  }
  for (const project of projects) {
    try {
      if (project.error) result.errors.push({ project: project.name, reason: project.error })
      else result.rows.push(...snapshot(project, result.errors))
    } catch {
      result.errors.push({ project: project.name, reason: 'No se pudo leer el estado local.' })
    }
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const { project, repository } of result.projects) {
      console.log([project, repository].filter(Boolean).join(' · '))
      const rows = result.rows.filter(row => row.project === project)
      if (!rows.length) console.log('  Sin ejecuciones.')
      for (const row of rows) {
        console.log('  ' + [row.runId, row.status, row.stage, row.ci, row.prUrl].filter(Boolean).join(' · '))
      }
    }
    for (const error of result.errors) console.error(error.project + ': ' + error.reason)
  }
}
