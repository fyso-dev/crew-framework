import { Worker, parentPort, workerData } from 'node:worker_threads'
import { isDeepStrictEqual } from 'node:util'
import { deliver, recordedPublication } from './delivery.js'
import { inspectPR, unavailable } from './pr-status.js'
import { delegatedPrePush, publishToPullRequest } from './pull-request.js'
import { stopOrphan } from './process-group.js'

if (workerData?.crewPRInspection) {
  parentPort.postMessage(inspectPR(...workerData.crewPRInspection))
}

function inspectInBackground(...args) {
  // Keep the synchronous GitHub inspector off the scheduler's event loop.
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { crewPRInspection: args } })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', () => reject(new Error('La inspección del PR terminó sin resultado.')))
  })
}

export const initialPublication = {
  stage: 'queued', status: 'pending', ci: 'pending', reason: 'Publicación pendiente.',
}

export function publicationStatus(state) {
  // A run accepted without changes has nothing to publish.
  if (state?.outcome?.noChange) return
  const pullRequest = state?.task?.pullRequest
  if (pullRequest) {
    // Only approved fixes with push enabled are published.
    if (!pullRequest.push || state.phase !== 'review' || !state.outcome?.candidate?.tree) return
    return { ...(state.publication ?? initialPublication), url: pullRequest.source.url }
  }
  if (!state?.task?.delivery) return
  if (state.repair) return {
    stage: 'repair', status: state.phase === 'active' ? 'pending' : 'blocked',
    ci: 'pending', url: state.delivery?.pr?.url,
    reason: state.phase === 'active' ? 'Reparación en curso.' :
      'Hay una reparación reservada. Usá crew repair ' + state.task.id,
  }
  if (state.phase !== 'review') return
  const status = state.publication ?? initialPublication
  return { ...status, url: state.delivery?.pr?.url ?? status.url }
}

export function publicationDetails({ status, ci, reason, url }) {
  // A failed query says nothing about the PR or its CI.
  if (reason === unavailable) return ['sin datos', reason, url].filter(Boolean).join(' · ')
  return [status, 'CI: ' + ci, reason, url].filter(Boolean).join(' · ')
}

export function inspectionResult({ status, ci, mergeSha, humanMergeVerified }) {
  return { status, ci, mergeSha: mergeSha ?? null, humanMergeVerified: humanMergeVerified === true }
}

function record(state, store, log, publication, displayUnchanged = false) {
  const previous = state.publication
  state.publication = publication
  store.save(state)
  if (displayUnchanged || !isDeepStrictEqual(publication, previous)) {
    log({ type: 'publication', ...publication, url: state.delivery?.pr?.url ?? publication.url })
  }
}

export async function interruptPublication(state, store, log) {
  if (!publicationStatus(state) || !['queued', 'publishing'].includes(state.publication?.stage ?? 'queued')) return
  if (state.group) await stopOrphan(state.group)
  state.group = null
  record(state, store, log, {
    stage: 'interrupted', status: 'blocked', ci: 'pending',
    reason: 'Publicación interrumpida. Usá crew publish ' + state.task.id,
  })
}

export async function refreshPublication({ root, state, store, log, inspect = inspectInBackground }, displayUnchanged = false) {
  if (state.repair) return 1
  const previousInvalidCI = state.publication?.invalidCI === true
  let report
  let inspected = null
  try {
    const { pr, parent, requiredChecks, delivery, repaired, needsVerificationReceipt } = recordedPublication(root, state)
    if (!state.delivery?.pr) state.delivery = delivery
    const { url, number, sha, branch, base, repository } = pr
    inspected = {
      pr: { url, number, sha, branch, base, repository },
      parent,
      requiredChecks: requiredChecks ?? [],
      candidate: delivery.identity.candidate,
      attempt: delivery.identity.attempt,
    }
    report = await inspect(root, pr, parent, requiredChecks, { validateCI: repaired || previousInvalidCI })
    if (needsVerificationReceipt && ['ready', 'pending', 'merged'].includes(report.status)) {
      log({ type: 'delivery-pr-verified', ...inspected.pr })
    }
  } catch (error) {
    report = { status: 'blocked', ci: 'pending', reason: error.message }
  }
  const { invalidCI = previousInvalidCI, ...publication } = report
  log({ type: 'publication-inspection', inspected, result: inspectionResult(report) })
  state.publicationCheckedAt = Date.now()
  record(state, store, log, { stage: 'inspected', ...publication, ...(invalidCI && { invalidCI }) }, displayUnchanged)
  return report.status === 'blocked' ? 1 : 0
}

async function publishFixes({ root, state, store, log }) {
  if (state.publication?.stage === 'published') return 0
  const { number } = state.task.pullRequest.source
  record(state, store, log, {
    stage: 'publishing', status: 'pending', ci: 'none', reason: 'Publicando las correcciones en el PR #' + number + '.',
  })
  try {
    await publishToPullRequest({
      root, state, log, save: () => store.save(state),
      control: {
        signal: new AbortController().signal,
        setGroup(group) {
          state.group = group
          store.save(state)
        },
      },
    })
  } catch (error) {
    record(state, store, log, {
      stage: 'failed', status: 'blocked', ci: 'none',
      reason: error.message + ' Reintento: crew publish ' + state.task.id,
    })
    return 1
  }
  record(state, store, log, {
    stage: 'published', status: 'published', ci: 'none',
    reason: 'Correcciones publicadas en la rama del PR #' + number + '.' +
      (state.task.pullRequest.prePush === 'ci' ? ' ' + delegatedPrePush : ''),
  })
  return 0
}

export async function publishReviewed({ root, state, store, log, deferInspection = false }) {
  if (state.repair) throw new Error('La reparación requiere crew repair ' + state.task.id)
  if (!publicationStatus(state)) throw new Error('La ejecución no tiene una entrega revisada')
  if (state.task.pullRequest) return publishFixes({ root, state, store, log })
  const refresh = () => refreshPublication({ root, state, store, log }, true)
  if (state.delivery?.pr) return refresh()
  record(state, store, log, {
    stage: 'publishing', status: 'pending', ci: 'pending', reason: 'Verificando y publicando el candidato aprobado.',
  })
  try {
    await deliver({
      root, state, log, save: () => store.save(state),
      control: {
        signal: new AbortController().signal,
        setGroup(group) {
          state.group = group
          store.save(state)
        },
      },
    })
  } catch (error) {
    record(state, store, log, {
      stage: 'failed', status: 'blocked', ci: 'pending',
      reason: error.message + '. Usá crew publish ' + state.task.id,
    })
    return 1
  }
  if (deferInspection) {
    record(state, store, log, {
      stage: 'published', status: 'pending', ci: 'pending', reason: 'Primera inspección del PR pendiente.',
    })
    return 0
  }
  return refresh()
}
