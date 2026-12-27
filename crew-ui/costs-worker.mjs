// Runs in a worker thread: reading the flows and transcripts is synchronous and takes seconds on a real project.
// Read only. With `known` equal to the current fingerprint nothing is computed again.
import { parentPort, workerData } from 'node:worker_threads'
import { operatorActivity, operatorFingerprint } from './costs-operator.mjs'
import { costReport } from './costs.mjs'
import { computeInsights, fingerprint } from './insights.mjs'

const {crew, home, known} = workerData
try {
  // Taken before computing: a change made meanwhile is computed again on the next read.
  const current = fingerprint(crew, {home}) + ':' + operatorFingerprint(crew, {home})
  parentPort.postMessage(current === known ? {fingerprint:current}
    : {fingerprint:current, body:JSON.stringify(costReport(computeInsights(crew, {home, sharedCost:true}), operatorActivity(crew, {home})))})
} catch { parentPort.postMessage({failed:true}) } // The error may name paths: it stays here.
