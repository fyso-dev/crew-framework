// Runs in a worker thread: recomputing the stored insights is synchronous and takes seconds on a real project.
import { parentPort, workerData } from 'node:worker_threads'
import { refreshInsights } from './insights.mjs'

const {crew, home} = workerData
let failed = false
try { refreshInsights(crew, {home, onError:() => { failed = true }}) }
catch { failed = true }
parentPort.postMessage({failed}) // The error may name paths: it stays here.
