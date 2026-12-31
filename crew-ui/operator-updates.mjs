import {createHash, randomUUID} from 'node:crypto'
import {stat} from 'node:fs/promises'
import {basename, join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {area, pendingUiActions, readProjectChat, readThread, uiActionTtlMs, workspaceId} from './operator.mjs'
import {listJobs} from './operator-jobs.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
async function stamp(path) {
  try {
    const info = await stat(path,{bigint:true})
    return [info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return '-'
  }
}

export async function operatorThread({workspace,state}) {
  const thread = await readThread(state,workspace)
  const sessions = (await readProjectChat(state,workspace)).sessions.length
  return {...thread,details:{name:basename(workspace),cwd:workspace,sessions}}
}

// One instance per project. Retain only public IDs, digests and metadata, never transcripts.
// A client cursor describes its own last delivered view, even if another tab advances.
export function operatorUpdates({state,workspace,timeout=25000,interval=400}) {
  const project = workspaceId(workspace)
  const history = new Map()
  const paths = ['jobs.json','thread-summaries.json','project-chat.json','chat-project.lock','chat-project.lockmeta.json','ui-actions.json']
    .map(name => join(area(state),name))
  let scan
  function metadata() {
    // Stamp before reading. A concurrent replacement will still wake the next poll.
    return scan ??= Promise.all(paths.map(stamp)).then(([jobs,summaries,chat,lock,owner,actions]) =>
      ({jobs:jobs+'|'+summaries,thread:[chat,lock,owner].join('|'),actions})).finally(()=>{scan=undefined})
  }

  return async function poll(cursor,signal) {
    const previous = history.get(cursor)
    const deadline = Date.now()+timeout
    let seen = previous?.seen
    let pending = previous?.pending, checkLive = previous?.checkLive
    let expires = previous?.expires ?? 0
    while (!signal?.aborted) {
      const next = await metadata()
      if (signal?.aborted) return null
      const checkThread = next.thread !== seen?.thread || (pending && Date.now() >= checkLive)
      const [jobs,thread,actions] = await Promise.all([
        next.jobs !== seen?.jobs ? listJobs({state,workspace}) : undefined,
        checkThread ? operatorThread({workspace,state}) : undefined,
        next.actions !== seen?.actions ? pendingUiActions(state,project) : undefined,
      ])
      if (signal?.aborted) return null
      if (actions) expires = actions.reduce((end,item)=>Math.max(end,Number(item.at)+uiActionTtlMs),0)
      if (thread) {
        pending = Boolean(thread.pending)
        checkLive = Date.now()+3000
      }
      const hashes = jobs ? new Map(jobs.map(job=>[job.id,digest(job)])) : previous.hashes
      const threadHash = thread ? digest(thread) : previous.threadHash
      const delta = {}
      if (!previous) Object.assign(delta,{reset:true,jobs,thread})
      else {
        if (jobs) {
          const changed = jobs.filter(job=>hashes.get(job.id)!==previous.hashes.get(job.id))
          const removed = [...previous.hashes.keys()].filter(id=>!hashes.has(id))
          if (changed.length) delta.jobs = changed
          if (removed.length) delta.removed = removed
        }
        if (threadHash !== previous.threadHash) delta.thread = thread
      }
      seen = next
      if (expires > Date.now()) delta.actionsPending = true
      if (Object.keys(delta).length) {
        const token = randomUUID()
        history.set(token,{seen,hashes,threadHash,pending,checkLive,expires})
        if (history.size>64) history.delete(history.keys().next().value)
        return {cursor:token,...delta}
      }
      const left = deadline-Date.now()
      if (left<=0) return null
      try { await delay(Math.min(interval,left),undefined,{signal}) }
      catch (error) { if (!signal?.aborted) throw error }
    }
    return null
  }
}
