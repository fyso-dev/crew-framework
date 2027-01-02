// Limits on the state the scheduler would otherwise grow for ever. See docs/scheduled-tasks.md.
import { execFile } from 'node:child_process'
import { closeSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { collectBackups, pruneBackups } from '../tools/backups.mjs'
import { archivedLiveLog, readLiveText } from '../tools/live-log.mjs'
import { loadProjectConfig, retentionDefaults } from '../tools/project.mjs'
import { closedExecutions, readHeartbeats } from '../tools/run-liveness.mjs'
import { openStateLog } from '../tools/state-root.mjs'
import { logEvents } from '../tools/wip.mjs'
import { liveLogHeld, openFlowRuns } from './flows.mjs'
import { area, withMutex } from './operator.mjs'

const execute = promisify(execFile)
const historyRetention = fileURLToPath(new URL('../tools/history-retention.mjs', import.meta.url))
const hour = 3600_000, day = 24 * hour
const jobFile = /^([0-9a-f-]{36})\.json$/
const missing = error => { if (error.code !== 'ENOENT') throw error; return null }
const names = async path => await readdir(path).catch(missing) ?? []

export function retentionSettings(state) {
  let config
  try { config = loadProjectConfig(dirname(state),{allowLegacy:true}) }
  catch (error) { if (error.message !== 'Project is not initialized; run init first') throw error }
  return {...retentionDefaults, ...config?.retention}
}

// Every job a run that is still open may read again.
const referenced = run => [run.jobId, run.ciResume?.previousJobId, run.humanResume?.previousJobId,
  run.retryAuthorization?.attemptId,
  ...(run.timeline ?? []).flatMap(event => [event.jobId, event.attemptId]),
  ...(run.completionJobs ?? []).map(item => item.jobId)]

async function outcome(folder, name) {
  const id = jobFile.exec(name)?.[1]
  if (!id) return null
  const path = join(folder,name)
  if (!(await lstat(path).catch(missing))?.isFile()) return null
  let job
  try { job = JSON.parse(await readFile(path,'utf8')) } catch { return null }
  const finished = Date.parse(job?.finishedAt)
  return job?.id === id && typeof job.status === 'string' && Number.isFinite(finished) ?
    {path, id, seriesId:job.seriesId, finished} : null
}

/** Removes old outcomes from scheduler/done, by age and then by count, keeping the evidence still in use. */
export async function pruneOutcomes(state, {doneJobs, doneDays}, now = Date.now) {
  const folder = join(state,'scheduler','done')
  const files = await names(folder)
  if (!files.length) return 0
  const jobs = []
  for (const name of files) {
    const job = await outcome(folder,name)
    if (job) jobs.push(job)
  }
  // Read after the outcomes, so a run that just took one of them into use is seen.
  const kept = new Set((await openFlowRuns(state)).flatMap(referenced).filter(Boolean))
  for (const name of await names(join(state,'scheduler','claimed'))) kept.add(name.split('.')[0])
  jobs.sort((a,b) => a.finished - b.finished)
  const current = now()
  let remaining = jobs.length, removed = 0
  for (const job of jobs) {
    if (!(job.finished < current - doneDays * day || remaining > doneJobs)) break
    if (job.finished > current - hour || kept.has(job.id) || kept.has(job.seriesId)) continue
    await rm(job.path,{force:true})
    remaining--
    removed++
  }
  return removed
}

const full = async (path, limit) => {
  const info = await lstat(path).catch(missing)
  return Boolean(info?.isFile() && info.nlink === 1 && info.size >= limit)
}

/**
 * Whether the previous segment holds the START of a run that is still alive. Capacity finds runs by that line,
 * and a run outside a flow or a session lock leaves no other trace.
 */
async function liveRunInArchive(state) {
  const ended = closedExecutions(logEvents(await readLiveText(state) ?? ''))
  const archived = logEvents(await readFile(archivedLiveLog(state),'utf8').catch(missing) ?? '')
  await readHeartbeats(state,archived,ended)
  return archived.some(event => event.live)
}

/** Keeps one previous segment of live.log and of the task lock audit. */
export async function rotateLogs(state, {logBytes}) {
  const live = join(state,'live.log')
  const audit = join(area(state),'task-lock-audit.jsonl')
  if (await full(audit,logBytes)) await withMutex(state,'retention-logs',async () => {
    if (await full(audit,logBytes)) await rename(audit,audit + '.1')
  })
  if (await full(live,logBytes)) await withMutex(state,'retention-logs',async () => {
    if (!await full(live,logBytes) || await liveLogHeld(state) || await liveRunInArchive(state)) return
    await mkdir(join(state,'history'),{recursive:true, mode:0o700})
    await rename(live,archivedLiveLog(state))
    // Appends to whatever a writer may have created in between, and makes it private.
    closeSync(openStateLog(live))
  })
}

/**
 * Runs the ledger compaction in a child, which takes the evolution lock and leaves the server's loop free.
 * A busy lock leaves it for the next pass.
 */
export async function boundHistory(state, {logBytes}) {
  if (!await full(join(state,'history','tasks.jsonl'),logBytes)) return
  try { await execute(process.execPath,[historyRetention,dirname(state),String(logBytes)]) }
  catch (error) { if (error.code !== 2) throw error }
}

export async function applyRetention(state, {now = Date.now} = {}) {
  const settings = retentionSettings(state)
  // Each limit is applied on its own: an unreadable run must not stop the logs from rotating, nor the reverse.
  const backups = async () => {
    await collectBackups(state,{now})
    await pruneBackups(state,settings,{now})
  }
  const results = await Promise.allSettled([rotateLogs(state,settings), pruneOutcomes(state,settings,now), backups(),
    boundHistory(state,settings)])
  const failed = results.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}
