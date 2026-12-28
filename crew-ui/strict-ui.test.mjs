import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {newDaguRun,syncDagu} from './dagu.mjs'
import {bindBoard} from './flow-board.mjs'
import {assertStandalone, verifyReservedJob} from './flow-policy.mjs'
import {templateVersion} from './flows.mjs'
import {createHandler} from './mcp-crew.mjs'
import {processIdentity} from './processes.mjs'
import {setTaskStatus, taskView} from './task-status.mjs'

const task = 'sample-42'
const steps = [{status:'review',agent:'reviewer'},{status:'qa',agent:'qa'}]
const policy = {strict:true,requireBoard:true,allowStandalone:true,allowedPaths:[['review','qa']]}
async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-strict-ui-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  const save = (path,data) => writeFile(join(state,path),JSON.stringify(data))
  await mkdir(join(state,'operator-chat','launches'),{recursive:true})
  await mkdir(join(state,'flows'))
  await save('workflow.json',{flowPolicy:policy})
  await save('operator-chat/task-status.json',{version:1,tasks:{[task]:'qa'}})
  const run = {task,steps,policy,flow:'revision',step:2,status:'queued',model:'sonnet',session:task,
    jobId:randomUUID(),sessionId:randomUUID(),version:templateVersion(steps,[]),after:[],board:{type:'PullRequest'}}
  // The run waits at its second checkpoint.
  await mockDagu(t,state)
  const identity = newDaguRun()
  const sync = async dagu => {
    const {status,stepId,iteration} = await syncDagu(state,{...run,step:1,dagu})
    return {...identity,status,stepId,iteration}
  }
  const first = await sync({...identity,pending:{kind:'start'}})
  Object.assign(run,{engine:'dagu',dagu:await sync({...first,pending:{kind:'complete',jobId:randomUUID()}})})
  const path = 'flows/'+task+'.json'
  const persist = () => save(path,run)
  await persist()
  return {workspace,state,save,run,persist,read:async () => JSON.parse(await readFile(join(state,path),'utf8'))}
}

test('strict UI state covers legacy aliases and only admits the reserved job',async t => {
  const {state,run,persist} = await fixture(t)
  const alias = task+'-dev'
  const view = await taskView(state,[alias,task])
  assert.equal(view.flowOwned[task],true)
  assert.equal(view.taskStatuses[alias],'qa')
  for (const name of [task,alias]) {
    await assert.rejects(assertStandalone(state,name,'developer'),/flujo/)
    await assert.rejects(setTaskStatus(state,name,'dev'),/flujo/)
  }
  await assertStandalone(state,'other','developer')
  await assert.rejects(setTaskStatus(state,'other','done'))
  const job = {id:run.jobId,flow:true,nativeId:run.sessionId,origin:{session:task},
    target:{kind:'new-session',agent:'qa',session:task,model:'sonnet'}}
  await verifyReservedJob(state,job)
  for (const patch of [{id:randomUUID()},{nativeId:randomUUID()},{target:{...job.target,agent:'reviewer'}}])
    await assert.rejects(verifyReservedJob(state,{...job,...patch}),/reservation/)
  run.status = 'running'
  await persist()
  await assert.rejects(verifyReservedJob(state,job),/reservation/)
})

test('only a UI supervisor grants one audited retry of the exact exhausted attempt',async t => {
  const {workspace,state,save,run,persist,read} = await fixture(t)
  Object.assign(run,{status:'blocked',reason:'Return limit reached',retryAllowed:true,returns:{qa:1}})
  await persist()
  const ticket = 'supervision'
  const args = {task,attemptId:run.jobId,reason:'Human requested a second inspection'}
  const call = async (mode,patch={}) => {
    const handle = createHandler({state,workspace,ticket,mode})
    return (await handle({id:1,method:'tools/call',params:{name:'crew_authorize_flow_retry',arguments:{...args,...patch}}})).result
  }
  const {started} = await processIdentity(process.pid)
  const record = {started,pid:process.pid,sessionId:randomUUID(),ticket,agent:'supervisor'}
  const path = 'operator-chat/launches/fixture.json'
  await save(path,record)
  assert.equal((await call('supervisor')).isError,true)
  await save(path,{...record,trustedSupervisor:true})
  assert.equal((await call('operator')).isError,true)
  for (const patch of [{attemptId:randomUUID()},{reason:''},{supervisor:'forged'}])
    assert.equal((await call('supervisor',patch)).isError,true)
  assert.deepEqual(await read(),run)
  const result = await call('supervisor')
  assert.ok(!result.isError,JSON.stringify(result))
  assert.equal((await call('supervisor')).isError,true)
  const saved = await read()
  assert.equal(saved.status,'blocked')
  assert.deepEqual(saved.returns,run.returns)
  assert.equal(saved.retryAuthorization.reason,args.reason)
  assert.equal(saved.retryAuthorization.attemptId,run.jobId)
  assert.equal(saved.timeline.length,1)
  assert.equal(saved.timeline[0].event,'retry-authorized')
  assert.equal(saved.timeline[0].supervisor,ticket)
})

test('strict closure checks the merged head via a read-only simulated GitHub CLI',async t => {
  const {workspace,state,save,run,persist} = await fixture(t)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  await writeFile(join(workspace,'gh'),`#!/bin/sh
[ "$1" = api ] && [ "$2" = graphql ] || exit 1
case "$6" in query=query*) ;; *) exit 1 ;; esac
/bin/cat "$(dirname "$0")/.crew/remote.json"
`,{mode:0o700})
  process.env.PATH = workspace+':'+path
  await save('github-project.json',{owner:'sample',number:1,projectId:'PVT_fixture',completedStatus:'Merged',
    statuses:['Review','QA','Merged'],flowSync:{enabled:true,mapping:{review:'Review',qa:'QA'}}})
  const head = 'a'.repeat(40)
  const remote = (closed,headRefOid) => save('remote.json',{data:{node:{
    id:'PVTI_fixture',isArchived:false,project:{id:'PVT_fixture',number:1,closed:false,owner:{login:'sample'}},
    content:{__typename:'PullRequest',number:42,repository:{nameWithOwner:'sample/demo'},closed,merged:closed,
      headRefOid,mergeCommit:{oid:'c'.repeat(40)}},
    fieldValueByName:{name:'Review',field:{id:'field',options:[{name:'Review',id:'option'}]}}
  }}})
  await remote(false,head)
  run.board = await bindBoard(state,{type:'PullRequest',ref:'sample/demo#42',itemId:'PVTI_fixture'},steps)
  run.board.status = 'synced'
  Object.assign(run,{status:'completed',evidence:{head},timeline:[{event:'completed',step:2,jobId:run.jobId}],
    dagu:{...run.dagu,status:'succeeded',stepId:null}})
  await persist()
  const close = () => setTaskStatus(state,task,'done')
  await assert.rejects(close(),/GitHub/)
  await remote(true,'b'.repeat(40))
  await assert.rejects(close(),/GitHub/)
  assert.equal((await taskView(state,[task])).taskStatuses[task],'qa')
  await remote(true,head)
  await close()
  assert.equal((await taskView(state,[task])).taskStatuses[task],'done')
})
