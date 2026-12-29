import { Worker, parentPort, workerData } from 'node:worker_threads'
import { isDeepStrictEqual } from 'node:util'
import { deliver, recordedPublication } from './delivery.js'
import { inspectPR } from './pr-status.js'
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
  if (state?.phase !== 'review' || !state.task.delivery) return
  const status = state.publication ?? initialPublication
  return { ...status, url: state.delivery?.pr?.url ?? status.url }
}

export function publicationDetails({ status, ci, reason, url }) {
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

export async function refreshPublication({ root, state, store, log }, displayUnchanged = false) {
  let report
  let inspected = null
  try {
    const { pr, parent, requiredChecks, delivery, needsVerificationReceipt } = recordedPublication(root, state)
    if (!state.delivery?.pr) state.delivery = delivery
    const { url, number, sha, branch, base, repository } = pr
    inspected = {
      pr: { url, number, sha, branch, base, repository },
      parent,
      requiredChecks: requiredChecks ?? [],
      candidate: delivery.identity.candidate,
      attempt: delivery.identity.attempt,
    }
    report = await inspectInBackground(root, pr, parent, requiredChecks)
    if (needsVerificationReceipt && ['ready', 'pending', 'merged'].includes(report.status)) {
      log({ type: 'delivery-pr-verified', ...inspected.pr })
    }
  } catch (error) {
    report = { status: 'blocked', ci: 'pending', reason: error.message }
  }
  log({ type: 'publication-inspection', inspected, result: inspectionResult(report) })
  state.publicationCheckedAt = Date.now()
  record(state, store, log, { stage: 'inspected', ...report }, displayUnchanged)
  return report.status === 'blocked' ? 1 : 0
}

export async function publishReviewed({ root, state, store, log, deferInspection = false }) {
  if (!publicationStatus(state)) throw new Error('La ejecución no tiene una entrega revisada')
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
