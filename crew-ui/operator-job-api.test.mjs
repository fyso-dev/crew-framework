import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createHandler} from './mcp-crew.mjs'
import {listJobs} from './operator-jobs.mjs'
import {area,callerDirectory} from './operator.mjs'
import {processIdentity} from './processes.mjs'
import {createDispatcher,listJobs as scheduledJobs} from './scheduler.mjs'
import {startGlobalUi} from './server.mjs'

// Keep a synthetic turn busy so all follow-ups stay queued. Never run Claude.
async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-job-api-')))
  const state = join(workspace,'.crew')
  const prev = {...process.env}
  Object.assign(process.env,{CREW_UI_PORT:'0',CREW_SCHEDULER:'0',HOME:workspace,
    CREW_CLAUDE_BIN:join(workspace,'missing'),CLAUDE_CONFIG_DIR:join(workspace,'claude'),
    CODEX_HOME:join(workspace,'codex')})
  delete process.env.CREW_LAUNCH_ADAPTERS
  let server
  t.after(async () => {
    if (server) await new Promise(done => server.close(done))
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key]
    Object.assign(process.env,prev)
    await rm(workspace,{recursive:true,force:true})
  })
  await mkdir(area(state),{recursive:true})
  await mkdir(callerDirectory(state),{recursive:true})
  await writeFile(join(state,'live.log'),'')
  const id = randomUUID(), sessionId = randomUUID(), pid = process.pid
  const {started} = await processIdentity(pid)
  const root = {id,thread:id,sessionId,parentId:null,text:'root',status:'running',at:Date.now(),
    tools:[],owner:{pid,started},spawned:true}
  await writeFile(join(area(state),'jobs.json'),JSON.stringify({workspace,sessions:[sessionId],jobs:[root]}))
  async function start() {
    server = await startGlobalUi(workspace,{mode:'--claude',dev:true})
    const origin = 'http://127.0.0.1:'+server.address().port
    const base = origin+'/projects/'+createHash('sha256').update(workspace).digest('hex').slice(0,16)+'/'
    const headers = {origin,'x-crew-request':'operator','content-type':'application/json'}
    return {
      send:(data,extra={}) => fetch(base+'operator-job',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)}),
      read:async () => (await fetch(base+'operator-updates',{headers})).json(),
    }
  }
  return {workspace,state,id,sessionId,pid,started,start}
}

test('job HTTP API checks origin, schema, ownership and public history',async t => {
  const {start,id,sessionId} = await fixture(t)
  const {send,read} = await start()
  const request = {text:'follow up',parentId:id}
  for (const headers of [{origin:'https://example.org'},{'x-crew-request':'chat'},{'content-type':'text/plain'}])
    assert.equal((await send(request,headers)).status,403)
  for (const bad of [{...request,task:'issue-1'},{text:'work',task:'issue-1',scope:'global'},
    {text:'work',scope:'thread',task:'../bad'},{...request,scope:'global'},{...request,scope:'thread'},{text:'work',scope:'other'},
    {text:'work',delegated:true},{...request,sessionId},{text:' '},{id,action:'delete'},null,{...request,parentId:'bad'}])
    assert.equal((await send(bad)).status,400)
  assert.equal((await send({...request,text:'é'.repeat(2001)})).status,413)
  assert.equal((await send({...request,parentId:randomUUID()})).status,404)
  assert.equal((await send({text:'unknown',scope:'thread',task:'missing-42'})).status,404)
  assert.deepEqual((await read()).jobs.map(j=>j.id),[id])
  const {job} = await (await send(request)).json()
  assert.equal(job.parentId,id)
  assert.equal(job.scope,'thread')
  assert.equal(job.status,'queued')
  assert.equal((await send({id:job.id,action:'prioritize'})).status,200)
  assert.equal((await send({id:job.id,action:'cancel'})).status,200)
  const {jobs} = await read()
  assert.deepEqual(jobs.map(j=>j.status),['running','cancelled'])
  assert.ok(jobs.every(j=> !('sessionId' in j || 'owner' in j || 'pid' in j)))
})

test('schedule_current requires the recorded job process and dispatches only in that thread',async t => {
  const {workspace,state,id,sessionId,pid,started} = await fixture(t)
  const schedule = chatSession => createHandler({workspace,state,chatSession})({
    id:1,method:'tools/call',params:{name:'crew_schedule_current',arguments:{
      at:new Date(Date.now()+3600000).toISOString(),prompt:'scheduled child'}}})
  assert.equal((await schedule(sessionId)).result.isError,true)
  await writeFile(join(callerDirectory(state),pid+'.json'),JSON.stringify({
    kind:'operator',jobThread:true,pid,started,sessionId,ticket:''}))
  assert.equal((await schedule(randomUUID())).result.isError,true)
  assert.ok(!(await schedule(sessionId)).result.isError)
  const [scheduled] = await scheduledJobs(state)
  assert.equal(scheduled.target.jobThread,true)
  assert.ok(!('scope' in scheduled.target || 'pid' in scheduled.target))
  const dispatch = createDispatcher({workspace,state})
  await assert.rejects(dispatch({...scheduled,target:{...scheduled.target,sessionId:randomUUID()}}),/Unknown operator/)
  const {operatorJobId} = await dispatch(scheduled)
  const child = (await listJobs({workspace,state})).find(job=>job.id===operatorJobId)
  assert.equal(child.parentId,id)
  assert.equal(child.status,'queued')
  assert.equal(child.text,'scheduled child')
})
