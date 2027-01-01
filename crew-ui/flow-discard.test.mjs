// A person discards a blocked flow from the page: the engine's refusals and the route. Real claims, queue and HTTP;
// Dagu's API and the provider launch are fixtures.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {request as httpRequest} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {advanceFlows, discardDesign, discardFlow, flowViews, outsideLimit, startFlow} from './flows.mjs'
import {markersPresent} from './human-action-guard.mjs'
import {readLaunchRecord, writeLaunchRecord} from './operator.mjs'
import {listJobs, runDue} from './scheduler.mjs'
import {startUi} from './server.mjs'
import {acquireLock} from './task-locks.mjs'

const task = 'sample-42'
const json = async path => JSON.parse(await readFile(path,'utf8'))
const refused = pattern => error => {
  assert.equal(error.status,409,error.message)
  assert.match(error.message,pattern)
  return true
}

async function project(t, {steps = [{status:'dev',agent:'developer'}]} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'cd-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(join(state,'operator-chat'),{recursive:true})
  for (const role of ['developer','designer']) await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  await writeFile(join(state,'live.log'),'')
  await writeFile(join(state,'flows.json'),JSON.stringify({delivery:{steps,after:[]}}))
  const dagu = await mockDagu(t,state)
  dagu.queueCompletions = true
  const start = (key = task, extra = {}) => startFlow({workspace,state,flow:'delivery',task:key,prompt:'Private',...extra})
  const file = (key = task) => join(state,'flows',key + '.json')
  const run = () => json(file())
  const save = async change => writeFile(file(),JSON.stringify({...await run(),...change}))
  const view = async (key = task) => (await flowViews(state)).find(item => item.task === key)
  const tick = async (result = 'BLOCKED') => {
    await runDue({state,now:() => Date.now()+5000,identity:async () => ({started:'fixture'}),dispatch:async job => {
      const {session,agent} = job.target
      const sessionId = job.nativeId, pid = 2147483646, label = 'claude-' + sessionId.slice(0,8)
      await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume:false,flowJobId:job.id})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
      const end = ' executor=process execution=' + randomUUID() + '\n'
      await appendFile(join(state,'live.log'),row + 'START' + end + row + 'END exit=0' + end)
      await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),'Handoff\nCREW_RESULT: '+result+'\n')
      return {session,sessionId,pid}
    }})
    await advanceFlows(state)
  }
  const blocked = async () => {
    await start()
    await tick()
    assert.equal((await view()).status,'blocked')
    return view()
  }
  const discard = async (extra = {}) => discardFlow({state,task,attemptId:(await run()).jobId ?? null,...extra})
  const archived = async () => (await readdir(join(state,'flows','discarded')).catch(() => [])).sort()
  return {workspace,state,dagu,start,tick,blocked,discard,view,run,save,file,archived}
}

test('a blocked flow is discarded: Dagu run ended, record archived, task key free and files left alone', async t => {
  const p = await project(t)
  const before = await p.blocked()
  assert.equal(before.canDiscard,true)
  await mkdir(join(p.state,'design',task),{recursive:true})
  await writeFile(join(p.state,'design',task,'plan.md'),'plan')
  await writeFile(join(p.workspace,'work.mjs'),'code')
  const {dagu} = await p.run()
  const result = await p.discard({person:'alice'})
  assert.equal(result.status,'discarded')
  const last = result.timeline.at(-1)
  assert.deepEqual([last.event,last.source,last.person],['discarded','local-ui','alice'])
  assert.deepEqual(p.dagu.removed,[dagu.runId])
  assert.equal(await p.view(),undefined)
  assert.deepEqual(await p.archived(),[task + '-' + dagu.runId + '.json'])
  assert.equal((await json(join(p.state,'flows','discarded',task+'-'+dagu.runId+'.json'))).status,'discarded')
  assert.equal(await readFile(join(p.workspace,'work.mjs'),'utf8'),'code')
  assert.equal(await readFile(join(p.state,'design',task,'plan.md'),'utf8'),'plan')
  await p.start()
})

test('only a blocked flow is discarded, and only under its current attempt', async t => {
  const p = await project(t)
  await p.start()
  await assert.rejects(p.discard(),refused(/Only a blocked flow/))
  await p.blocked().catch(() => {})
  await p.tick()
  assert.equal((await p.view()).status,'blocked')
  await assert.rejects(p.discard({attemptId:randomUUID()}),refused(/Invalid or stale flow discard/))
  await assert.rejects(p.discard({attemptId:null}),refused(/Invalid or stale flow discard/))
  await assert.rejects(p.discard({attemptId:'nonsense'}),refused(/Invalid or stale flow discard/))
  const saved = await p.run()
  for (const status of ['running','queued','approval','waiting-ci','waiting-human','completed','advancing','starting']) {
    await p.save({status})
    await assert.rejects(p.discard(),refused(/Only a blocked flow/),status)
    assert.equal((await p.view()).canDiscard,false,status)
  }
  await p.save(saved)
  assert.equal((await p.discard()).status,'discarded')
})

test('a design is not discarded as a flow, and a blocked stage is not discarded as a design', async t => {
  const p = await project(t)
  await p.blocked()
  const attemptId = (await p.run()).jobId
  await assert.rejects(discardDesign({state:p.state,task,attemptId}),refused(/waiting or stopped/))
  await p.save({steps:[{status:'design',agent:'designer',interactive:true}]})
  await assert.rejects(p.discard(),refused(/Only a blocked flow/))
  assert.equal((await p.view()).canDiscard,false)
})

test('a flow is not discarded while its task may still be running', async t => {
  const p = await project(t)
  await p.blocked()
  const lock = await acquireLock(p.state,task,process.pid,'session-'+task)
  await assert.rejects(p.discard(),error => error.status === 409 && error.code === 'busy')
  await lock.release()

  const sleeper = spawn(process.execPath,['-e','setInterval(() => {},1000)'],{stdio:'ignore',detached:true})
  t.after(() => { try { process.kill(-sleeper.pid,'SIGKILL') } catch { /* already gone */ } })
  const {sessionId,jobId} = await p.run()
  const record = await readLaunchRecord(p.state,task,sessionId)
  await writeLaunchRecord(p.state,{...record,pid:sleeper.pid})
  await assert.rejects(p.discard(),refused(/may still be running/))
  await writeLaunchRecord(p.state,record)

  await mkdir(join(p.state,'scheduler','claimed'),{recursive:true})
  await writeFile(join(p.state,'scheduler','claimed',jobId + '.json'),'{}')
  await assert.rejects(p.discard(),refused(/being dispatched/))
  await rm(join(p.state,'scheduler','claimed',jobId + '.json'))
  assert.equal((await p.view()).status,'blocked')
  assert.equal(p.dagu.removed.length,0)
})

test('discarding cancels a job that was still pending', async t => {
  const p = await project(t)
  await p.start()
  assert.equal((await listJobs(p.state))[0].status,'pending')
  await p.save({status:'blocked',reason:'Could not publish the stage and its status'})
  await p.discard()
  assert.equal((await listJobs(p.state)).filter(job => job.status === 'pending').length,0)
})

test('an unreachable Dagu keeps the flow, a run that is gone or finished does not', async t => {
  const p = await project(t)
  await p.blocked()
  p.dagu.offline = true
  await assert.rejects(p.discard(),error => error.code === 'unavailable')
  assert.equal((await p.view()).status,'blocked')
  await assert.rejects(p.start(),/already reserved/)
  p.dagu.offline = false

  // Finished in Dagu: nothing to end.
  p.dagu.inspect = details => ({...details,statusLabel:'aborted'})
  assert.equal((await p.discard()).status,'discarded')
  assert.equal(p.dagu.removed.length,0)

  // Gone from Dagu: it answers that there is no such run.
  p.dagu.inspect = details => details
  await p.blocked()
  const simulated = globalThis.fetch
  globalThis.fetch = async () => Response.json({message:'DAG run not found'},{status:404})
  t.after(() => { globalThis.fetch = simulated })
  assert.equal((await p.discard()).status,'discarded')
  globalThis.fetch = simulated
})

test('a run hidden for one read is still ended by a discard', async t => {
  const p = await project(t)
  await p.blocked()
  const {dagu} = await p.run()
  p.dagu.missingReads = 1
  assert.equal((await p.discard()).status,'discarded')
  assert.equal(p.dagu.missingReads,0)
  assert.deepEqual(p.dagu.removed,[dagu.runId])
})

test('a flow blocked before its first job is discarded with no attempt', async t => {
  const p = await project(t)
  await p.start()
  const {jobId,sessionId,...run} = await p.run()
  await writeFile(p.file(),JSON.stringify({...run,status:'blocked',reason:'Task status changed'}))
  await rm(join(p.state,'scheduler','pending',jobId + '.json'))
  assert.equal((await p.view()).attemptId,null)
  await assert.rejects(p.discard({attemptId:jobId}),refused(/Invalid or stale flow discard/))
  assert.equal((await p.discard()).status,'discarded')
})

test('a blocked run keeps Dagu available, so it can be discarded', async t => {
  const p = await project(t)
  await p.blocked()
  const {dagu} = await p.run()
  await p.save({dagu:{...dagu,status:'conflict'}})
  let ensured = 0
  await advanceFlows(p.state,async () => { ensured++ })
  assert.equal(ensured,1)
})

test('discarding a blocked flow frees one of the places of outside agents', async t => {
  const p = await project(t)
  const keys = Array.from({length:outsideLimit},(_,i) => 'outside-' + i)
  for (const key of keys) await p.start(key,{outside:true})
  await assert.rejects(p.start('one-more',{outside:true}),/a person discards a blocked one/)
  const run = await json(p.file(keys[0]))
  await writeFile(p.file(keys[0]),JSON.stringify({...run,status:'blocked',reason:'Task status changed',dagu:{...run.dagu,service:'private'}}))
  await discardFlow({state:p.state,task:keys[0],attemptId:null})
  assert.equal((await p.start('one-more',{outside:true})).status,'starting')
})

// ---- The route ----------------------------------------------------------------------------------------------------

const send = (options,body) => new Promise((resolve,reject) => {
  const req = httpRequest(options,res => {
    const chunks = []
    res.on('data',chunk => chunks.push(chunk))
    res.on('end',() => resolve({status:res.statusCode,text:Buffer.concat(chunks).toString('utf8')}))
  })
  req.on('error',reject)
  req.end(body)
})

const hostedKeys = ['CREW_UI_SOCKET','CREW_UI_ORIGIN','CREW_UI_ADMIN_GROUP','CREW_UI_ADMIN_USERS','CREW_UI_APPROVALS']

async function served(t, env = {}) {
  const p = await project(t)
  const previous = {...process.env}
  let server
  t.after(async () => {
    server?.closeAllConnections()
    if (server) await new Promise(done => server.close(done))
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env,previous)
  })
  for (const name of [...markersPresent(),...hostedKeys,'CREW_UI_PORT','CREW_LAUNCH_ADAPTERS','CREW_STATE_ROOT']) delete process.env[name]
  Object.assign(process.env,{CREW_SCHEDULER:'0',CREW_THREAD_SUMMARIES:'0',CLAUDE_CONFIG_DIR:join(p.workspace,'claude'),
    CODEX_HOME:join(p.workspace,'codex')},env)
  server = await startUi(join(p.state,'live.log'),{mode:'--claude'})
  if (!server.listening) await new Promise(done => server.once('listening',done))
  return {...p,server}
}

test('the page route discards a blocked flow under the same checks as a retry', async t => {
  const p = await served(t,{CREW_UI_PORT:'0'})
  await p.blocked()
  const {port} = p.server.address()
  const origin = 'http://127.0.0.1:' + port
  const attemptId = (await p.run()).jobId
  const call = ({body = {task,attemptId},headers = {},method = 'POST'} = {}) => {
    const sent = {origin,'content-type':'application/json','x-crew-request':'project-session',...headers}
    for (const key of Object.keys(sent)) if (sent[key] === undefined) delete sent[key]
    return send({host:'127.0.0.1',port,path:'/flow-discard',method,headers:sent},method === 'GET' ? undefined : JSON.stringify(body))
  }
  for (const headers of [{origin:'http://evil.example'},{origin:undefined},{'x-crew-request':undefined},
    {'x-crew-request':'approval'},{'content-type':'text/plain'},{'sec-fetch-site':'cross-site'},{host:'evil.example'}])
    assert.equal((await call({headers}).catch(error => ({status:error.message}))).status,403,JSON.stringify(headers))
  assert.equal((await call({method:'GET'})).status,405)
  for (const body of [{task},{task,attemptId,person:'mallory'},{task:'../x',attemptId},{task,attemptId:''},[task]])
    assert.equal((await call({body})).status,400,JSON.stringify(body))
  const stale = await call({body:{task,attemptId:randomUUID()}})
  assert.equal(stale.status,409,stale.text)
  assert.match(JSON.parse(stale.text).error,/flujo ya cambió/)
  assert.equal((await p.view()).status,'blocked')
  const done = await call()
  assert.equal(done.status,200,done.text)
  assert.equal(JSON.parse(done.text).status,'discarded')
  assert.equal(await p.view(),undefined)
})

test('in hosted mode only an administrator discards, and is recorded',{skip:process.platform === 'win32'},async t => {
  const origin = 'http://crew.localhost:8080'
  const socket = join(await realpath(await mkdtemp(join(tmpdir(),'cds-'))),'ui.sock')
  t.after(() => rm(join(socket,'..'),{recursive:true,force:true}))
  // Browser decisions stay off: discarding a flow is not one, like retrying it.
  const p = await served(t,{CREW_UI_SOCKET:socket,CREW_UI_ORIGIN:origin,CREW_UI_ADMIN_GROUP:'crew-admins'})
  await p.blocked()
  const {jobId,dagu} = await p.run()
  const call = groups => send({socketPath:socket,path:'/flow-discard',method:'POST',headers:{host:'crew.localhost:8080',origin,
    'remote-user':'alice','remote-groups':groups,'content-type':'application/json','x-crew-request':'project-session'}},
    JSON.stringify({task,attemptId:jobId}))
  assert.equal((await call('org')).status,403)
  assert.equal((await p.view()).status,'blocked')
  const done = await call('crew-admins')
  assert.equal(done.status,200,done.text)
  const record = await json(join(p.state,'flows','discarded',task+'-'+dagu.runId+'.json'))
  assert.equal(record.timeline.at(-1).person,'alice')
})
