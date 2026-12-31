// Only a UI server holding the external Dagu settings calls that service. The other processes of the project
// ask it through private files. The server checks the pid a request names against Crew's launch records
// and repeats every check itself. This catches mistakes. It does not stop a hostile process of the same
// user, which can name another pid: the pid is not proof of identity. See docs/dagu.md.
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { declaringServer } from './dagu-external.mjs'

const id = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const folder = state => join(state,'scheduler','dagu-requests')
const lifetimes = {grant:15000, authorize:30000, retry:60000, recover:180000, stop:60000, relaunch:60000, discard:60000}
const longest = Math.max(...Object.values(lifetimes))
const maxWaiting = 32
const maxRunning = 4
const maxRequest = 8192
const maxAnswer = 1024 * 1024

async function publish(path, value) {
  const temporary = path+'.'+process.pid+'.tmp'
  await writeFile(temporary,JSON.stringify(value),{mode:0o600,flag:'wx'})
  await rename(temporary,path)
}

async function readPrivate(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077 || info.size > limit) throw Error('Invalid Dagu request file')
    return JSON.parse(await file.readFile('utf8'))
  } finally { await file.close() }
}

/** The server's result, or an error that says why there is none. */
export async function askServer(state, operation, args, {timeout = lifetimes[operation]} = {}) {
  if (!declaringServer(state))
    throw Error('No Crew server with the external Dagu settings is running. Nothing was granted or changed.')
  const directory = folder(state)
  await mkdir(directory,{recursive:true,mode:0o700})
  if ((await readdir(directory)).filter(name => name.endsWith('.request.json')).length >= maxWaiting)
    throw Error('Too many requests are waiting for the Crew server. Nothing was granted or changed.')
  const request = randomUUID()
  const paths = ['request','answer'].map(kind => join(directory,request+'.'+kind+'.json'))
  const expiresAt = Date.now()+timeout
  await publish(paths[0],{id:request,operation,args,pid:process.pid,expiresAt})
  try {
    while (Date.now() < expiresAt) {
      const answer = await readPrivate(paths[1],maxAnswer)
        .catch(error => { if (error.code === 'ENOENT') return null; throw error })
      if (answer) {
        if (answer.id !== request) throw Error('Invalid answer from the Crew server')
        if (typeof answer.error === 'string') throw Error(answer.error)
        return answer.value
      }
      await delay(50)
    }
    throw Error('The Crew server with the external Dagu settings did not answer in time. Nothing was granted. ' +
      'Check the flow status before asking for a change again.')
  } finally {
    for (const path of paths) await rm(path,{force:true})
  }
}

async function operatorCaller(state, workspace, pid) {
  const {resolveCaller} = await import('./scheduler.mjs')
  const caller = await resolveCaller({state,pid})
  if (caller?.kind !== 'claude-operator') throw Error('Verified project caller required')
  if (caller.jobThread) {
    const {operatorJobSession, verifiedOperatorJob} = await import('./operator-jobs.mjs')
    if (!await operatorJobSession(state,workspace,caller.sessionId) ||
        !await verifiedOperatorJob({workspace,state,sessionId:caller.sessionId,pid:caller.pid,scope:caller.scope}))
      throw Error('Verified operator job required')
  }
  return caller
}

// A person's stop, relaunch and discard of a stopped flow, asked for by their operator turn.
const operatorFlow = (name, fields) => async ({state, workspace, pid, args}) => {
  const caller = await operatorCaller(state,workspace,pid)
  const job = caller.jobThread && await (await import('./operator-jobs.mjs')).verifiedOperatorJob(
    {workspace,state,sessionId:caller.sessionId,pid:caller.pid,scope:caller.scope})
  if (caller.scheduled || job?.scheduled || job?.delegated) throw Error('A person has to ask for this in their own turn')
  const flows = await import('./flows.mjs')
  return flows[name]({state,...Object.fromEntries(['task','runId','attended',...fields].map(key => [key,args[key]])),
    source:'operator',...(name === 'discardFlow' ? {stoppedOnly:true} : {})})
}

// Each operation runs the same function a server-side caller would, with the caller that Crew's records
// give for the pid the request names. That prevents mistakes; it is not a boundary against the same user.
const operations = {
  stop:operatorFlow('stopFlow',['reason']),
  relaunch:operatorFlow('relaunchFlow',['from','instruction']),
  discard:operatorFlow('discardFlow',[]),
  async grant({state, pid, args}) {
    const {resolveCaller} = await import('./scheduler.mjs')
    const {currentGrant} = await import('./flow-policy.mjs')
    const caller = await resolveCaller({state,pid})
    return currentGrant(state,args.ticket,async () => caller)
  },
  async authorize({state, pid, args:{task, attemptId, reason}}) {
    const {resolveCaller} = await import('./scheduler.mjs')
    const caller = await resolveCaller({state,pid})
    if (caller?.kind !== 'claude-session' || caller.agent !== 'supervisor' || caller.trustedSupervisor !== true)
      throw Error('A verified supervisor started manually from the project UI is required')
    const {authorizeFlowRetry} = await import('./flows.mjs')
    return authorizeFlowRetry({state,task,attemptId,reason,source:'supervisor',supervisor:caller.session})
  },
  async retry({state, workspace, pid, args:{task, attemptId, attended}}) {
    await operatorCaller(state,workspace,pid)
    const {retryFlow} = await import('./flows.mjs')
    return retryFlow({state,task,attemptId,source:'operator',attended:attended === true})
  },
  async recover({state, workspace, pid, args:{task, attemptId, confirmed, commit, attended}}) {
    const {resolveCaller} = await import('./scheduler.mjs')
    const {recoveryCallerProblem} = await import('./flow-policy.mjs')
    const caller = await resolveCaller({state,pid})
    const problem = await recoveryCallerProblem({state,workspace,caller,task,confirmed,commit})
    if (problem) throw Error(problem)
    const {recoverFlow} = await import('./flows.mjs')
    return recoverFlow({state,task,attemptId,confirmed,commit,source:'operator',attended:attended === true})
  },
}

async function answer({workspace, state}, name) {
  const directory = folder(state)
  const claimed = join(directory,name+'.claimed.json')
  // The rename is the single use of a request, even with several servers.
  try { await rename(join(directory,name+'.request.json'),claimed) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  let request
  try { request = await readPrivate(claimed,maxRequest) }
  finally { await rm(claimed,{force:true}) }
  const {operation, args, pid, expiresAt} = request
  const current = () => Date.now() < expiresAt
  if (request.id !== name || !Object.hasOwn(operations,operation) || !args || typeof args !== 'object' ||
      !Number.isSafeInteger(pid) || pid <= 1 || !Number.isFinite(expiresAt) || expiresAt > Date.now()+longest ||
      !current()) return
  let result
  try { result = {id:name,value:await operations[operation]({workspace,state,pid,args}) ?? null} }
  catch (error) { result = {id:name,error:String(error.message).slice(0,600)} }
  if (current()) await publish(join(directory,name+'.answer.json'),result)
}

// Whatever a stopped requester or server left behind.
async function sweep(directory, names) {
  for (const name of names) {
    const path = join(directory,name)
    const info = await stat(path).catch(() => null)
    if (info && Date.now()-info.mtimeMs > 2 * longest) await rm(path,{force:true})
  }
}

/** Answers the project's requests until the returned function is called. */
export function serveDaguRequests({workspace, state, intervalMs = 100}) {
  const running = new Set()
  let reading = false
  const pass = async () => {
    if (reading) return
    reading = true
    try {
      const directory = folder(state)
      const names = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error })
      for (const file of names) {
        if (running.size >= maxRunning) break
        const name = file.slice(0,-'.request.json'.length)
        if (!file.endsWith('.request.json') || !id.test(name)) continue
        const work = answer({workspace,state},name)
          .catch(() => console.error('Crew: could not answer a Dagu request'))
          .finally(() => running.delete(work))
        running.add(work)
      }
      await sweep(directory,names)
    } catch { console.error('Crew: could not read Dagu requests') }
    finally { reading = false }
  }
  const timer = setInterval(pass,intervalMs).unref()
  return async () => {
    clearInterval(timer)
    await Promise.allSettled(running)
  }
}
