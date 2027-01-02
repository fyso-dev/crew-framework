import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {createHandler} from './mcp-crew.mjs'
import {flowViews,saveFlow,stopFlow} from './flows.mjs'
import {listJobs,startScheduler} from './scheduler.mjs'

const call = (handle,name,args={}) => handle({jsonrpc:'2.0',id:1,method:name==='tools/list'?'tools/list':'tools/call',params:name==='tools/list'?{}:{name,arguments:args}})
const data = result => JSON.parse(result.result.content[0].text)

test('operator reserves one Etendo flow and scheduler reconciles that Dagu run at its first checkpoint', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'operator-flow-e2e-')))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const state=join(workspace,'.crew'), ticket='ETP-7401'
  const checkout=join(workspace,'worktrees',ticket)
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(checkout,{recursive:true})
  execFileSync('git',['init','-q'],{cwd:checkout})
  for (const [role,text] of Object.entries({developer:'# developer',reviewer:'# reviewer'}))
    await writeFile(join(state,'agents',role+'.md'),text)
  const dagu=await mockDagu(t,state)
  const stages=[{status:'dev',agent:'developer'},{status:'review',agent:'reviewer',instruction:'Inspect evidence'}]
  await saveFlow({workspace,state,flow:'delivery',mode:'create',steps:stages,after:[]})
  const operator=createHandler({workspace,state,etendo:true,mode:'operator',chatSession:'e2e-session'})
  const listed=await call(operator,'tools/list')
  assert.ok(listed.result.tools.some(tool=>tool.name==='crew_start_flow'))
  const started=await call(operator,'crew_start_flow',{flow:'delivery',task:ticket,prompt:'Review the isolated fixture',model:'sonnet'})
  assert.equal(started.result.isError,undefined,started.result.content?.[0]?.text)
  const reserved=(await flowViews(state))[0]
  assert.equal(reserved.task,ticket)
  assert.equal(reserved.status,'queued')
  assert.equal(dagu.starts.length,1)
  assert.equal(dagu.starts[0].dagRunId,reserved.dagu.runId)
  assert.equal(dagu.starts[0].name,reserved.dagu.name)
  const scheduler=startScheduler({state,now:()=>0,dispatch:async()=>assert.fail('first human checkpoint must not launch a provider')})
  await scheduler.tick()
  await scheduler.stop()
  const snapshot=data(await call(operator,'ui_snapshot'))
  const visible=snapshot.flows.find(flow=>flow.task===ticket)
  assert.ok(visible)
  assert.equal(visible.dagu.runId,reserved.dagu.runId)
  assert.equal(visible.status,'queued')
  assert.equal(visible.step,1)
  assert.deepEqual(snapshot.flowEngine,{name:'dagu',startup:'on-demand',daguRuns:1,legacyRuns:0})
  const compact=data(await call(operator,'ui_snapshot',{view:'flows',task:ticket}))
  assert.deepEqual(compact.flowNames,['delivery'])
  assert.deepEqual(compact.scheduler,snapshot.scheduler)
  assert.equal(compact.flows.length,1)
  assert.equal(compact.flows[0].dagu.runId,reserved.dagu.runId)
  assert.ok(JSON.stringify(compact).length<4000)
  assert.doesNotMatch(JSON.stringify(compact),/Private task description|timeline|prompt/)
  const args = {task:ticket,runId:data(started).runId,timeout_s:1}
  const {timedOut,waitedMs,...observed} = data(await call(operator,'crew_wait_flow',args))
  assert.equal(timedOut,true)
  assert.ok(waitedMs >= 990)
  assert.deepEqual(observed,compact.flows[0])
  for (const invalid of [{runId:randomUUID()},{runId:args.runId.slice(0,8)},{timeout_s:0},{timeout_s:601},
    {timeout_s:1.5},{task:'../flows'},{approve:true}]) {
    assert.equal((await call(operator,'crew_wait_flow',{...args,...invalid})).result.isError,true)
  }
  for (const args of [{view:'other'},{view:'flows',ticket},{view:'flows',task:['ETP-7401']},{task:ticket}])
    assert.equal((await call(operator,'ui_snapshot',args)).result.isError,true)
  assert.equal(dagu.starts.length,1,'scheduler must reconcile the reserved run, not create a second one')
  assert.deepEqual((await listJobs(state)).filter(job=>job.target?.session===ticket).length,1)
  const waiting = call(operator,'crew_wait_flow',{...args,timeout_s:5})
  await stopFlow({state,task:ticket,runId:args.runId,source:'ui'})
  const stopped = data(await waiting)
  assert.deepEqual([stopped.status,stopped.timedOut,stopped.runId],['stopped',false,args.runId])
})

test('a flow wait releases stdio for other calls and honors cancellation without changing the run', {timeout:10000}, async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'operator-wait-')))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew'), task = 'sample-7', runId = randomUUID()
  await mkdir(join(state,'flows'),{recursive:true})
  const file = join(state,'flows',task+'.json')
  const run = {task,flow:'delivery',step:1,steps:[{status:'dev',agent:'developer'}],status:'running',jobId:runId,createdAt:Date.now()}
  await writeFile(file,JSON.stringify(run))
  const child = spawn(process.execPath,[fileURLToPath(new URL('./mcp-crew.mjs',import.meta.url))],{
    env:{...process.env,CREW_MCP_WORKSPACE:workspace,CREW_MCP_STATE:state,CREW_MCP_MODE:'operator'},
  })
  t.after(()=>child.kill())
  const replies = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const send = (id,method,params) => child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
  send(1,'tools/call',{name:'crew_wait_flow',arguments:{task,runId,timeout_s:60}})
  send(2,'ping',{})
  assert.equal(JSON.parse((await replies.next()).value).id,2)
  send(undefined,'notifications/cancelled',{requestId:1})
  send(3,'ping',{})
  assert.equal(JSON.parse((await replies.next()).value).id,3)
  const exit = once(child,'exit')
  child.stdin.end()
  assert.equal((await exit)[0],0)
  assert.equal((await replies.next()).done,true)
  assert.equal((await flowViews(state))[0].status,'running')
})

test('flow recovery is listed only for an Etendo operator and rejects malformed or expanded requests', async t => {
  const workspace=await realpath(await mkdtemp(join(tmpdir(),'operator-flow-permissions-')))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const state=join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  const etendo=createHandler({workspace,state,etendo:true,mode:'operator',chatSession:'permission-session'})
  const generic=createHandler({workspace,state,etendo:false,mode:'operator',chatSession:'permission-session'})
  const readonly=createHandler({workspace,state,etendo:true,mode:'readonly',ticket:'ETP-7401'})
  const flow=createHandler({workspace,state,etendo:true,mode:'flow',ticket:'ETP-7401'})
  const steward=createHandler({workspace,state,etendo:true,mode:'steward'})
  const names=async handle=>(await call(handle,'tools/list')).result.tools.map(tool=>tool.name)
  for (const handle of [etendo,generic]) assert.ok((await names(handle)).includes('crew_wait_flow'))
  for (const handle of [readonly,flow,steward]) {
    assert.ok(!(await names(handle)).includes('crew_wait_flow'))
    assert.equal((await call(handle,'crew_wait_flow',{task:'ETP-7401',runId:randomUUID()})).result.isError,true)
  }
  assert.ok((await names(etendo)).includes('crew_recover_flow'))
  for (const handle of [generic,readonly,flow,steward]) assert.ok(!(await names(handle)).includes('crew_recover_flow'))
  for (const args of [
    {task:'ETP-7401'},
    {task:'ETP-7401',attemptId:'bad'},
    {task:'ETP-7401',attemptId:'11111111-2222-4333-8444-555555555555',confirmed:'yes'},
    {task:'ETP-7401',attemptId:'11111111-2222-4333-8444-555555555555',confirmed:true},
    {task:'ETP-7401',attemptId:'11111111-2222-4333-8444-555555555555',unexpected:true},
  ]) assert.equal((await call(etendo,'crew_recover_flow',args)).result.isError,true)
  assert.equal((await call(generic,'crew_recover_flow',{task:'ETP-7401',attemptId:'11111111-2222-4333-8444-555555555555'})).result.isError,true)
})

test('a historical operator session without a live caller process cannot preview or confirm recovery', async t => {
  const workspace=await realpath(await mkdtemp(join(tmpdir(),'operator-flow-stale-')))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const state=join(workspace,'.crew'), session='11111111-2222-4333-8444-555555555555'
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(join(state,'operator-chat'),{recursive:true})
  await writeFile(join(state,'operator-chat','project-chat.json'),JSON.stringify({workspace,sessions:[session],current:session,started:true}))
  const handle=createHandler({workspace,state,etendo:true,mode:'operator',chatSession:session})
  for (const args of [
    {task:'ETP-7401',attemptId:session},
    {task:'ETP-7401',attemptId:session,confirmed:true,commit:'a'.repeat(40)},
  ]) assert.equal((await call(handle,'crew_recover_flow',args)).result.isError,true)
})
