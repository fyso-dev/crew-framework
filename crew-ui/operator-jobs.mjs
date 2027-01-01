// One durable queue per workspace. Reserve before spawn, and never replay an
// interrupted running turn: its tools may already have changed the project.
import {randomUUID} from 'node:crypto'
import {lstat,readFile,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {alive,area,cleanTurn,groupedTaskView,identityPattern,maxText,runOperatorJobTurn,uuidPattern,withMutex,writeJson} from './operator.mjs'
import {processIdentity,sameProcess,stopRecordedProcess} from './processes.mjs'
import {redact} from './redact.mjs'
import {publicSummary,readSummaries} from './operator-summary.mjs'
import {fallback} from './log-once.mjs'

const capacity = 3, queueLimit = 50, retained = 100
const file = state => join(area(state),'jobs.json')
const active = job => ['queued','running'].includes(job.status)
const fail = (message,status=409) => { throw Object.assign(Error(message),{status}) }
const live = new Map(), workers = new Set(), unfinished = new Set()
let closing = false, ownerStarted
const scopeOf = job => job.scope === 'global' ? 'global' : 'thread'
const sourceOf = job => ({...(job.task ? {task:job.task} : {}),delegated:job.delegated===true,scheduled:job.scheduled===true})
const visible = job => {
  const {id,parentId,text,status,at,answer='',error='',ms} = job
  return {id,parentId,...sourceOf(job),...(job.actionId ? {actionId:job.actionId} : {}),...(job.appliesAction ? {appliesAction:job.appliesAction} : {}),...(job.autopilot ? {autopilot:job.autopilot} : {}),scope:scopeOf(job),threadId:job.thread,text,status,at,tools:[],answer,error,ms,...cleanTurn(job)}
}

async function read(state,workspace,writing=false) {
  const path = file(state)
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return null
  if (!info.isFile() || info.size > 32*1024*1024) fail('Invalid operator job file')
  const data = JSON.parse(await readFile(path,'utf8'))
  if (data.workspace !== await realpath(workspace)) {
    if (writing) fail('Operator queue belongs to another workspace')
    return null
  }
  if (!Array.isArray(data.jobs) || !Array.isArray(data.sessions) ||
      data.jobs.some(j=>!uuidPattern.test(j.id) || !uuidPattern.test(j.sessionId) || !uuidPattern.test(j.thread)))
    fail('Invalid operator job records')
  // Retain the stable thread binding after its turns leave the visible window.
  data.taskThreads ??= {}
  if (!data.taskThreads || Array.isArray(data.taskThreads) || typeof data.taskThreads!=='object' ||
      Object.entries(data.taskThreads).some(([key,item])=>!validTask(key) || !uuidPattern.test(item?.thread) ||
        (item.sessionId && !uuidPattern.test(item.sessionId)))) fail('Invalid task thread index')
  for (const j of data.jobs) if (j.task!==undefined) {
    if (!validTask(j.task) || scopeOf(j)!=='thread' || data.taskThreads[j.task]?.thread!==j.thread)
      fail('Invalid task thread binding')
  }
  data.actionThreads ??= {}
  if (typeof data.actionThreads !== 'object' || Array.isArray(data.actionThreads) ||
      Object.entries(data.actionThreads).some(([id,item])=>!uuidPattern.test(id) || !uuidPattern.test(item?.thread) ||
        (item.sessionId !== undefined && (typeof item.sessionId !== 'string' || !uuidPattern.test(item.sessionId))))) fail('Invalid action thread index')
  const actionThreads = new Set(Object.values(data.actionThreads).map(item=>item.thread))
  if (actionThreads.size !== Object.keys(data.actionThreads).length) fail('Duplicate action thread binding')
  const actionSessions = new Map()
  const bindActionSession = (sessionId, id) => {
    if (actionSessions.has(sessionId) && actionSessions.get(sessionId) !== id) fail('Duplicate action session binding')
    actionSessions.set(sessionId, id)
  }
  for (const [id,item] of Object.entries(data.actionThreads)) {
    if (item.sessionId) {
      if (!data.sessions.includes(item.sessionId)) fail('Unknown action session')
      bindActionSession(item.sessionId, id)
    }
  }
  for (const j of data.jobs) if (j.actionId !== undefined) {
    if (typeof j.actionId !== 'string' || !uuidPattern.test(j.actionId) || j.scope !== 'thread' || j.task !== undefined ||
        data.actionThreads[j.actionId]?.thread !== j.thread || j.delegated || j.scheduled || j.replyTo)
      fail('Invalid action thread binding')
    bindActionSession(j.sessionId, j.actionId)
  }
  const applying = data.jobs.filter(j=>j.appliesAction !== undefined)
  if (applying.some(j=>typeof j.appliesAction !== 'string' || !uuidPattern.test(j.appliesAction) || j.scope !== 'thread' ||
      j.actionId !== undefined || j.task !== undefined || j.delegated || j.scheduled) ||
      new Set(applying.map(j=>j.appliesAction)).size !== applying.length) fail('Invalid applied action binding')
  if (data.jobs.some(j=>j.autopilot !== undefined && (typeof j.autopilot !== 'string' || !identityPattern.test(j.autopilot) || j.scope !== 'thread' ||
      j.actionId !== undefined || j.appliesAction !== undefined || j.task !== undefined || j.delegated || j.scheduled))) fail('Invalid autopilot job binding')
  for (const binding of [...Object.values(data.taskThreads), ...data.jobs.filter(j=>j.actionId === undefined)]) {
    if (actionThreads.has(binding.thread) || actionSessions.has(binding.sessionId)) fail('Invalid operator thread binding')
  }
  return data
}

// The mutex covers only local read-modify-write. No provider calls, process
// probing or waits for cancellation occur while holding it.
async function update({state,workspace},change) {
  return withMutex(state,'operator-jobs',async()=>{
    const data = await read(state,workspace,true) ?? {workspace:await realpath(workspace),jobs:[],sessions:[],taskThreads:{},actionThreads:{}}
    const result = change(data)
    if (result !== false) await writeJson(file(state),data)
    return result
  })
}

export async function operatorJobSessions(state,workspace) {
  return (await read(state,workspace))?.sessions.filter(id=>uuidPattern.test(id)) ?? []
}

function scheduledParent(data,id) {
  const job = data.jobs.findLast(j=>j.sessionId===id && !j.actionId)
  if (job) return job
  // A scheduled continuation may outlive the retained job window.
  const archived = Object.entries(data.taskThreads).find(([,record])=>record.sessionId===id)
  if (archived && data.sessions.includes(id))
    return {thread:archived[1].thread,task:archived[0],scope:'thread'}
}

export async function operatorJobSession(state,workspace,id) {
  if (!uuidPattern.test(id)) return false
  const data = await read(state,workspace)
  return Boolean(data && scheduledParent(data,id))
}

/** A retained, unambiguous operator session can identify a pre-threadId proposal's origin. */
export async function operatorDecisionOrigins({workspace,state,thread}) {
  const data = await read(state,workspace)
  if (!data) return new Set()
  const known = new Set(data.sessions)
  const origins = new Map()
  const candidates = [...data.jobs.filter(job => job.actionId === undefined),...Object.values(data.taskThreads)]
  for (const {sessionId,thread:bound} of candidates) {
    if (!known.has(sessionId)) continue
    origins.set(sessionId,origins.has(sessionId) && origins.get(sessionId) !== bound ? null : bound)
  }
  return new Set([...origins].filter(([,bound]) => bound === thread).map(([sessionId]) => sessionId))
}

export async function listJobs({workspace,state}) {
  const jobs = (await read(state,workspace))?.jobs.map(visible) ?? []
  if (!jobs.length) return jobs
  // Model-written thread descriptions live beside the queue. Absent or unreadable: the row keeps its plain fallback.
  const summaries = await readSummaries(state)
  return jobs.map(job => { const summary = job.actionId ? undefined : publicSummary(summaries[job.threadId]); return summary ? {...job,summary} : job })
}

// Require a live provider process bound to this project, job and native session.
export async function verifiedOperatorJob({workspace,state,sessionId,pid,task,scope}) {
  if (!uuidPattern.test(sessionId) || !Number.isSafeInteger(pid) || pid<=1) return null
  const find = async () => (await read(state,workspace))?.jobs.find(j=>
    !j.actionId && j.sessionId===sessionId && j.pid===pid && j.status==='running' && j.spawned && !j.cancelling &&
    (!task || !j.task || j.task===task) && (!scope || j.scope===scope))
  const job=await find()
  if (!job || !sameProcess(job,await processIdentity(pid))) return null
  const current=await find()
  if (current?.id!==job.id) return null
  return {id:current.id,scope:scopeOf(current),threadId:current.thread,...sourceOf(current)}
}

/** What a person wrote for this job's turn, or '' for a turn that Crew wrote itself. */
export async function jobMessage({workspace,state,id}) {
  const job = (await read(state,workspace))?.jobs.find(item => item.id === id)
  return job && !job.autopilot && !job.appliesAction && !job.actionId && !job.scheduled && !job.delegated ? job.text : ''
}

export async function isGlobalOperator({workspace,state,sessionId,pid}) {
  return Boolean(await verifiedOperatorJob({workspace,state,sessionId,pid,scope:'global'}))
}

const validTask = value => typeof value==='string' && identityPattern.test(value) && !Object.hasOwn(Object.prototype,value)
async function taskKey(state,value) {
  if (!validTask(value)) fail('Invalid operator task',400)
  const key = (await groupedTaskView(state,[value])).taskKeys[value]
  if (!validTask(key)) fail('Invalid operator task',400)
  return key
}

function resolveThread(jobs,id) {
  if (typeof id!=='string' || !(uuidPattern.test(id) || /^[a-f0-9]{8}$/.test(id)))
    fail('Invalid thread id',400)
  const ids = new Set(jobs.filter(j=>!j.actionId && scopeOf(j)==='thread' && j.thread.startsWith(id)).map(j=>j.thread))
  if (!ids.size) fail('Unknown operator thread',404)
  if (ids.size!==1) fail('Ambiguous thread id. Use the full UUID.')
  return [...ids][0]
}

function summaries(jobs) {
  const groups = new Map()
  for (const j of jobs) {
    if (j.actionId || scopeOf(j)!=='thread') continue
    const item = groups.get(j.thread) ?? {threadId:j.thread,text:redact(j.text.slice(0,240)),turns:0}
    item.turns++
    Object.assign(item,{...sourceOf(j),at:j.at,status:j.status,answer:redact((j.answer || j.error || '').slice(-400))})
    groups.set(j.thread,item)
  }
  return [...groups.values()].sort((a,b)=>b.at-a.at).slice(0,50)
}

export async function listOperatorThreads({workspace,state,task}) {
  const jobs = (await read(state,workspace))?.jobs ?? []
  if (task===undefined) return summaries(jobs)
  const key = await taskKey(state,task)
  return summaries(jobs.filter(j=>j.task===key))
}

function excerpt(j) {
  return {id:j.id,parentId:j.parentId,...sourceOf(j),threadId:j.thread,at:j.at,status:j.status,
    text:redact(j.text.slice(0,600)),answer:redact((j.answer ?? '').slice(-1200)),error:redact((j.error ?? '').slice(0,250))}
}

export async function readOperatorThread({workspace,state,threadId,task}) {
  if (task!==undefined && threadId!==undefined) fail('Specify either task or threadId',400)
  const jobs = (await read(state,workspace))?.jobs ?? []
  if (task!==undefined) {
    const key = await taskKey(state,task)
    return jobs.filter(j=>j.task===key).slice(-12).map(excerpt)
  }
  const id = resolveThread(jobs,threadId)
  return jobs.filter(j=>scopeOf(j)==='thread' && j.thread===id).slice(-12).map(excerpt)
}

export async function submitJob({workspace,state,text,etendo=false,parentId=null,sessionId,threadId,scope,task,actionId,
  delegated=false,queueOnly=false,env=process.env,appliesAction,autopilot}) {
  const hasAction = actionId !== undefined, applies = appliesAction !== undefined
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text)>maxText ||
      (scope!==undefined && !['global','thread'].includes(scope)) ||
      (parentId!==null && !uuidPattern.test(parentId)) || (sessionId!==undefined && !uuidPattern.test(sessionId)) ||
      [sessionId,parentId,threadId,task].filter(x=>x!=null).length>1 ||
      (hasAction && (typeof actionId !== 'string' || !uuidPattern.test(actionId) || scope !== 'thread' ||
        parentId !== null || sessionId !== undefined || threadId !== undefined || task !== undefined || delegated)) ||
      (delegated && (sessionId || parentId || scope==='global')) || ((threadId!==undefined || task!==undefined) && scope==='global') ||
      // Only the server code that accepted a manual action sets this: always a new thread of its own.
      (applies && (typeof appliesAction !== 'string' || !uuidPattern.test(appliesAction) || scope !== 'thread' || delegated ||
        hasAction || parentId !== null || sessionId !== undefined || threadId !== undefined || task !== undefined)) ||
      // Only the autopilot of this server sets this, for one of its tasks: a new thread with its own narrow permissions.
      (autopilot !== undefined && (typeof autopilot !== 'string' || !identityPattern.test(autopilot) || scope !== 'thread' || delegated ||
        hasAction || applies || parentId !== null || sessionId !== undefined || threadId !== undefined || task !== undefined)))
    fail('Invalid operator request',400)
  const options = {workspace,state,env,etendo}
  if (hasAction) {
    const {actionHelpContext} = await import('./human-action-help.mjs')
    await actionHelpContext({workspace,state,actionId})
  }
  if (applies) {
    const {acceptedAction} = await import('./human-action-apply.mjs')
    if (acceptedAction({workspace,state,id:appliesAction}).ownerPid !== process.pid) fail('Another process accepted this action')
  }
  const key = task===undefined ? undefined : await taskKey(state,task)
  const job = await update(options,data=>{
    const {jobs,taskThreads,actionThreads} = data
    const target = threadId===undefined ? null : resolveThread(jobs,threadId)
    const parent = hasAction ? jobs.findLast(j=>j.actionId===actionId) : key ? jobs.findLast(j=>j.task===key) :
      target ? jobs.findLast(j=>j.thread===target && scopeOf(j)==='thread') :
      sessionId ? scheduledParent(data,sessionId) : jobs.find(j=>j.id===parentId && !j.actionId)
    if ((parentId || sessionId || target) && !parent) fail('Unknown operator thread',404)
    const role = parent ? scopeOf(parent) : scope ?? 'thread'
    if ((scope && scope!==role) || (delegated && role!=='thread')) fail('Cannot change operator scope')
    if (applies && jobs.some(j=>j.appliesAction===appliesAction)) fail('This action is already being applied')
    if (jobs.filter(j=>j.status==='queued').length >= queueLimit) fail('Operator queue full',429)
    const bound = parent?.task ?? key
    const id = randomUUID()
    const thread = hasAction ? (actionThreads[actionId] ??= {thread:id}).thread : parent?.thread ?? (bound && taskThreads[bound]?.thread) ?? id
    if (bound) taskThreads[bound] ??= {thread}
    const item = {id,...(bound ? {task:bound} : {}),...(hasAction ? {actionId} : {}),...(applies ? {appliesAction} : {}),...(autopilot ? {autopilot} : {}),parentId:parent?.id ?? null,thread,scope:role,scheduled:Boolean(sessionId),delegated:Boolean(delegated),sessionId:randomUUID(),
      status:'queued',at:Date.now(),text,etendo:Boolean(etendo),tools:[]}
    // Preserve the explicit selection across queue delays and retention
    // rollover. Auto-linking a task turn does not imply a quoted reply.
    if (parentId) item.replyTo = excerpt(parent)
    jobs.push(item)
    // Keep old operator session ownership even after the visible window moves.
    const recent = new Set(jobs.filter(j=>!active(j)).slice(-retained))
    data.jobs = jobs.filter(j=>active(j) || recent.has(j))
    return visible(item)
  })
  if (!queueOnly) await drainOperatorJobs(options).catch(report)
  return job
}

const report = () => console.error('Crew: operator queue update deferred')
async function gone({pid,started}={}) {
  if (!pid || !alive(pid)) return true
  if (!started) return false
  const identity = await processIdentity(pid)
  return Boolean(identity && identity.started !== started)
}

function complete(job,status,error='') {
  job.status = status
  job.error = error
  if (job.startedAt) job.ms = Date.now()-job.startedAt
  for (const tool of job.tools) if (tool.status==='pending') tool.status='unknown'
  delete job.owner
  delete job.pid
  delete job.started
  delete job.cancelling
}

async function drain(options) {
  const {state,workspace} = options
  const snapshot = await read(state,workspace)
  if (!snapshot || closing) return
  const abandoned = new Set()
  for (const job of snapshot.jobs) {
    if (job.status!=='running' || live.has(job.id)) continue
    // Never reclaim an orphaned worker while its pid is still plausible.
    if ((unfinished.has(job.id) || await gone(job.owner)) && await gone(job)) abandoned.add(job.id)
  }
  if (!abandoned.size && !snapshot.jobs.some(j=>j.status==='queued')) return
  ownerStarted ??= processIdentity(process.pid).then(info=>info?.started ?? null)
  const owner = {pid:process.pid,started:await ownerStarted}
  const claimed = await update(options,data=>{
    const {jobs} = data
    if (closing) return false
    for (const job of jobs) if (abandoned.has(job.id) && job.status==='running')
      complete(job,job.cancelling?'cancelled':'failed','Operador interrumpido. Verifica los efectos antes de reenviar.')
    const running = jobs.filter(j=>j.status==='running')
    const busy = new Set(running.filter(j=>scopeOf(j)==='thread').map(j=>j.thread))
    // A priority boost moves the whole thread, never a continuation ahead
    // of the earlier turn whose transcript it depends on.
    const waiting = jobs.filter(j=>j.status==='queued')
    const rank = new Map()
    for (const j of waiting) rank.set(j.thread,Math.max(rank.get(j.thread)??0,j.priority??0))
    const ready = waiting.sort((a,b)=>rank.get(b.thread)-rank.get(a.thread))
    const batch = []
    for (const job of ready) {
      if (running.length+batch.length>=capacity) break
      job.scope = scopeOf(job)
      if (job.scope==='thread' && busy.has(job.thread)) continue
      // Old provider transcripts contain snippets from unrelated chats.
      // Start clean on the first continuation; only isolated turns may resume.
      const prior = job.scope==='thread' && jobs.findLast(j=>j.thread===job.thread && j.spawned &&
        j.scope==='thread' && j.isolated===true)
      const saved = job.actionId ? data.actionThreads[job.actionId].sessionId : prior?.sessionId ?? (job.task && data.taskThreads[job.task].sessionId)
      job.resume = Boolean(saved)
      job.sessionId = saved || randomUUID()
      job.isolated = true
      if (!data.sessions.includes(job.sessionId)) data.sessions.push(job.sessionId)
      Object.assign(job,{status:'running',owner,startedAt:Date.now()})
      if (job.scope==='thread') busy.add(job.thread)
      batch.push(job)
    }
    return batch.length || abandoned.size ? batch : false
  })
  if (claimed) for (const id of abandoned) unfinished.delete(id)
  for (const job of claimed || []) {
    const slot = {}
    live.set(job.id,slot)
    track(execute(options,job,slot).catch(()=>{
      // A failed final write must not strand a slot until this server exits.
      // The next pass marks it interrupted only once the child is gone.
      unfinished.add(job.id)
      report()
    }).finally(()=>{
      live.delete(job.id)
      if (!closing) return drainOperatorJobs(options)
    }))
  }
}

function track(work) {
  workers.add(work)
  work.then(()=>workers.delete(work),()=>{ workers.delete(work); report() })
  return work
}
export const operatorQueueClosing = () => closing
export function drainOperatorJobs(options) {
  return track(drain(options))
}

export async function waitForOperatorJobs() {
  closing = true
  while (workers.size) await Promise.allSettled([...workers])
}

async function references({workspace,state},job) {
  if (job.actionId) {
    const {actionHelpContext} = await import('./human-action-help.mjs')
    return [{action:await actionHelpContext({workspace,state,actionId:job.actionId})}]
  }
  if (job.appliesAction) {
    // Read again when the turn starts: a job that waited past the end of its action applies nothing.
    const {acceptedAction} = await import('./human-action-apply.mjs')
    const {ownerPid,...proposal} = acceptedAction({workspace,state,id:job.appliesAction})
    return [proposal]
  }
  if (job.autopilot) {
    const {unblockContext} = await import('./autopilot.mjs')
    const {protectedRules} = await import('./launch.mjs')
    return [{...await unblockContext({state,key:job.autopilot}),denied:await protectedRules(state)}]
  }
  const jobs = (await read(state,workspace))?.jobs ?? []
  const earlier = jobs.slice(0,Math.max(0,jobs.findIndex(j=>j.id===job.id)))
    .filter(j=>scopeOf(j)===job.scope && j.thread===job.thread && j.task===job.task)
  if (job.replyTo || (job.scope==='global' && job.parentId && !job.scheduled)) {
    // Prefer a reply that finished while waiting over the submit-time snapshot.
    const selected = earlier.find(j=>j.id===job.parentId)
    const replyTo = selected ? excerpt(selected) : job.replyTo
    if (!replyTo || replyTo.id!==job.parentId || replyTo.threadId!==job.thread || replyTo.task!==job.task)
      fail('Selected operator message unavailable')
    const recent = earlier.filter(j=>j.id!==job.parentId && !['cancelled','queued'].includes(j.status))
    return [{replyTo, recentInSameThread:job.resume ? [] : recent.slice(-5).map(excerpt)}]
  }
  if (job.scope==='thread') {
    if (job.resume) return []
    return earlier.filter(j=>j.status!=='cancelled').slice(-6).map(excerpt)
  }
  const others = jobs.filter(j=>j.id!==job.id && j.status!=='cancelled')
  const global = others.filter(j=>j.scope==='global' && j.status!=='queued').slice(-6)
  return [{recentGlobal:global.map(excerpt),projectThreads:summaries(others).slice(0,10)}]
}

// A short-lived MCP server only persists delegated work. While the global
// provider is active its owner watches for queue file replacements and takes
// new reservations itself. There is no fast timer when the project is idle.
function watchDelegation(options) {
  let busy = false, last
  const timer = setInterval(async()=>{
    if (busy || closing) return
    busy = true
    try {
      const info = await lstat(file(options.state))
      const version = [info.ino,info.mtimeMs,info.size].join(':')
      if (last!==version) {
        await drainOperatorJobs(options)
        last = version
      }
    } catch { report() }
    finally { busy = false }
  },750)
  timer.unref()
  return () => clearInterval(timer)
}

async function execute(options,job,slot) {
  const {workspace,state,env} = options
  const mutate = change => update(options,data=>{
    const item = data.jobs.find(j=>j.id===job.id)
    if (item?.status!=='running' || item.owner?.pid!==process.pid) return false
    change(item,data)
    return true
  })
  const unwatch = job.scope==='global' ? watchDelegation(options) : null
  let latest, writes = Promise.resolve(), result, failure
  const publish = observed=>{
    latest = cleanTurn(observed)
    writes = writes.then(async()=>{
      const copy = latest
      latest = null
      if (copy) await mutate(item=>Object.assign(item,copy))
    }).catch(report)
  }
  try {
    const context = await references(options,job)
    result = await runOperatorJobTurn({workspace:await realpath(workspace),state:await realpath(state),
      job:{...job,etendo:options.etendo===true && job.etendo===true},context,env,publish,
      onSpawn:async(child,started)=>{
        slot.child = child
        const reserved = await mutate((item,data)=>{
          if (item.cancelling) fail('Operator job cancelled')
          Object.assign(item,{pid:child.pid,started,spawned:true})
          if (item.task) data.taskThreads[item.task].sessionId = item.sessionId
        })
        if (!reserved) fail('Lost operator reservation')
      }})
  } catch (error) {
    failure = error.status ? redact(error.message.slice(0,300)) : 'Operator request failed'
  } finally { unwatch?.() }
  await writes
  for (let attempt=0; ; attempt++) {
    try {
      await mutate((item,data)=>{
        if (item.cancelling) complete(item,'cancelled')
        else if (failure) complete(item,'failed',failure)
        else {
          Object.assign(item,result)
          if (item.actionId) data.actionThreads[item.actionId].sessionId = item.sessionId
          complete(item,'done')
        }
      })
      return
    } catch (error) {
      if (attempt>=2) throw error
      await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)))
    }
  }
}

/** Asks the running job just marked as cancelling to end. Fails when its process cannot be proven to be this job's. */
async function signalCancelled(job) {
  const child = live.get(job.id)?.child
  if (child && child.exitCode===null && child.signalCode===null) {
    // An unreaped ChildProcess is an exact OS handle. Never signal a bare
    // pid supplied by the page or one restored without its launch identity.
    child.kill('SIGTERM')
    setTimeout(()=>{
      if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
    },2000).unref()
  } else if (job.pid && !child) {
    const result = await stopRecordedProcess(job,{graceMs:2000})
    if (result.state!=='stopped' && !await gone(job)) fail('Unable to confirm operator process identity')
  }
}

async function autopilotJobsOf({workspace,state},matches) {
  return ((await read(state,workspace))?.jobs ?? []).filter(job=>job.autopilot && active(job) && matches(job.autopilot))
}
/** Is an unblock job of a unit that `matches` accepts queued or at work? */
export async function autopilotJobsAtWork(options,matches) {
  return (await autopilotJobsOf(options,matches)).length > 0
}

/**
 * Cancels those jobs and says whether all of them ended. A running one is signalled only with its identity proven.
 * It starts no other job, so a short-lived server may call it.
 */
export async function endAutopilotJobs(options,matches,{waitMs = 5000,pollMs = 100} = {}) {
  let left = await autopilotJobsOf(options,matches)
  if (!left.length) return true
  const running = await update(options,({jobs})=>jobs.filter(job=>left.some(item=>item.id===job.id)).filter(job=>{
    if (job.status==='queued') complete(job,'cancelled')
    else if (job.status==='running') return Boolean(job.cancelling = true)
    return false
  }))
  for (const job of running) await signalCancelled(job).catch(fallback('operator job cancel'))
  for (let waited = 0;; waited += pollMs) {
    left = await autopilotJobsOf(options,matches)
    // A job whose server died has nobody to record its end: the same proof as `drain` asks for.
    const orphans = []
    for (const job of left) if (job.status==='running' && !live.has(job.id) && await gone(job.owner) && await gone(job))
      orphans.push(job.id)
    if (orphans.length) await update(options,({jobs})=>{
      for (const job of jobs) if (orphans.includes(job.id) && job.status==='running') complete(job,'cancelled')
    })
    if (left.length === orphans.length) return true
    if (waited >= waitMs) return false
    await new Promise(resolve=>setTimeout(resolve,pollMs))
  }
}

export async function controlJob({workspace,state,id,action,etendo,env=process.env}) {
  if (!uuidPattern.test(id) || !['cancel','prioritize'].includes(action)) fail('Invalid job action',400)
  const options = {workspace,state,etendo,env}
  const job = await update(options,({jobs})=>{
    const item = jobs.find(j=>j.id===id)
    if (!item) fail('Unknown job',404)
    if (action==='prioritize') {
      if (item.status!=='queued') fail('Only queued jobs can be prioritized')
      item.priority = 1+Math.max(0,...jobs.map(j=>j.priority??0))
    } else if (item.status==='queued') complete(item,'cancelled')
    else if (item.status==='running') item.cancelling = true
    else if (item.status!=='cancelled') fail('Operator job has finished')
    return item
  })
  if (job.cancelling) try { await signalCancelled(job) } catch (error) {
    await update(options,({jobs})=>{
      const item = jobs.find(j=>j.id===id)
      if (item?.status!=='running' || item.pid!==job.pid) return false
      delete item.cancelling
    })
    throw error
  }
  await drainOperatorJobs(options).catch(report)
  return (await listJobs(options)).find(item=>item.id===id) ?? visible(job)
}
