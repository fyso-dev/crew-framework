// Project-wide flow snapshots describe operations only. They are never
// evidence for a code revision, a successful delivery or a pending decision.
import {lstat,opendir,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {privateFolder} from './audit-context.mjs'
import {validDate} from './audit-attempt.mjs'
import {readEvidenceFile} from './delivery-evidence.mjs'
import {identityPattern} from './operator.mjs'

const maxEntries = 2000, maxFiles = 128, maxEvents = 4096
const counters = ['reviewRejections','qaRejections','pushBlocks','retries']
const empty = () => ({runs:0,blocked:0,completed:0,reviewRejections:0,qaRejections:0,pushBlocks:0,
  retries:0,duplicates:0,omitted:0,unreadable:0})
const valid = ok => { if (!ok) throw Error('Invalid operational observation') }
const name = value => typeof value === 'string' && identityPattern.test(value)

// Rebuild the projection on every read. No identifiers, prompts, verdicts,
// log text or paths pass through even if a local record was edited by hand.
export function sanitizeOperations(raw) {
  function summary(input) {
    const result = empty()
    for (const key of Object.keys(result)) {
      const count = input?.[key]
      valid(Number.isSafeInteger(count) && count >= 0 && count <= maxFiles*maxEvents)
      result[key] = count
    }
    valid(result.blocked+result.completed <= result.runs &&
      result.runs+result.duplicates+result.unreadable <= maxFiles &&
      result.runs+result.duplicates+result.unreadable+result.omitted <= maxEntries &&
      counters.reduce((sum,key) => sum+result[key],0) <= result.runs*maxEvents)
    return result
  }
  return {live:summary(raw?.live),archived:summary(raw?.archived)}
}

function observation(raw,task) {
  const run = JSON.parse(raw)
  valid(run?.task === task && name(run.status) && validDate(run.createdAt) && validDate(run.updatedAt) &&
    run.updatedAt >= run.createdAt && Array.isArray(run.timeline) && run.timeline.length <= maxEvents)
  const counts = empty()
  const seen = new Set()
  for (const e of run.timeline) {
    valid(name(e?.event) && validDate(e.at) && e.at >= run.createdAt && e.at <= run.updatedAt)
    const key = e.event === 'retry' ? 'retries' :
      e.event === 'blocked' && e.status === 'push' ? 'pushBlocks' :
      e.event === 'rejected' && e.status === 'review' ? 'reviewRejections' :
      e.event === 'rejected' && e.status === 'qa' ? 'qaRejections' : null
    if (!key) continue
    if (e.attemptId != null) valid(name(e.attemptId))
    const event = [key,e.attemptId ?? e.at].join('/')
    if (!seen.has(event)) counts[key]++
    seen.add(event)
  }
  return {id:task+'/'+run.createdAt,at:run.updatedAt,status:run.status,counts}
}

// Where records are and how their files are named: the first group is the task.
const livePlaces = [['flows',/^(.+)\.json$/]]
// flows/completed holds runs replaced by a new one, as <task>-<run id>.json beside their design records.
const archivePlaces = [['flows-archive',/^(.+?)\.json(?:\.archived-[\w.-]+)?$/],
  ['flows/completed',/^(.+?)-(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d+)\.json$/]]

async function inputs(directory,folder,pattern,entries) {
  const names = []
  for await (const entry of await opendir(directory)) {
    valid(--entries.left >= 0)
    const match = pattern.exec(entry.name)
    if (match && name(match[1])) names.push({folder,file:entry.name,task:match[1]})
  }
  return names.sort((a,b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
}

async function scan(base,places,files,live) {
  const result = empty()
  const names = []
  // One budget for all the folders of a summary: its consumer limits their total.
  const entries = {left:maxEntries}
  for (const [folder,pattern] of places) {
    const directory = join(base,'.crew',folder)
    try {
      valid(await realpath(base) === base)
      await privateFolder(join(base,'.crew'))
      if (!await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error })) continue
      await privateFolder(directory)
      names.push(...await inputs(directory,folder,pattern,entries))
    } catch { result.unreadable++ }
  }

  // Independent budgets keep an archive from consuming the live allowance.
  let budget = 8*1024*1024
  const runs = new Map()
  // A folder left unread takes its own place in the total.
  result.omitted = Math.max(0,Math.min(names.length,maxEntries-result.unreadable)-(maxFiles-result.unreadable))
  // Folders that could not be read count against the same limit.
  for (const {folder,file,task} of names.slice(0,maxFiles-result.unreadable)) {
    const parts = ['.crew',...folder.split('/'),file]
    try {
      valid(!files?.has(parts.join('/')))
      const info = await lstat(join(base,...parts))
      valid(info.isFile() && info.uid === process.getuid?.() && info.size <= 2*1024*1024)
      if (info.size > budget) { result.omitted++; continue }
      budget -= info.size
      const run = observation(await readEvidenceFile(base,parts,info.size),task)
      // Live wins over an archived snapshot of that same run. A new execution
      // of the same task has a different createdAt and counts separately.
      if (live?.has(run.id)) { result.duplicates++; continue }
      const prior = runs.get(run.id)
      if (prior) result.duplicates++
      if (!prior || run.at > prior.at) runs.set(run.id,run)
    } catch { result.unreadable++ }
  }
  for (const run of runs.values()) {
    result.runs++
    if (run.status === 'blocked' || run.status === 'completed') result[run.status]++
    for (const key of counters) result[key] += run.counts[key]
  }
  return {result,runs}
}

export async function readOperations(base,files) {
  const live = await scan(base,livePlaces,files)
  const archive = await scan(base,archivePlaces,files,live.runs)
  return {live:live.result,archived:archive.result}
}
