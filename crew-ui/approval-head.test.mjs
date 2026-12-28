import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtemp,mkdir,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {verifyApprovalHead} from './approval-head.mjs'
import {approvalPrompt, auditDecision} from './approvals.mjs'
import {newDaguRun, syncDagu} from './dagu.mjs'
import {assertStandalone, parseFlowPolicy, verifyReservedJob} from './flow-policy.mjs'
import {createHandler} from './mcp-crew.mjs'
import {writeLaunchRecord} from './operator.mjs'
import {processIdentity} from './processes.mjs'
import {scheduleNew} from './scheduler.mjs'
import {setTaskStatus} from './task-status.mjs'

const task = 'sample-17'
const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',
  env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim()
function commitAt(dir) {
  git(dir,'-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','fixture')
  return git(dir,'rev-parse','HEAD')
}
async function repo(dir) {
  await mkdir(dir,{recursive:true})
  git(dir,'init','-q','-b','feature/test')
  git(dir,'remote','add','origin','git@github.com:team/tool.git')
  return commitAt(dir)
}
async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'approval-head-')))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  for (const path of ['agents','scheduler/done','flows']) await mkdir(join(state,path),{recursive:true})
  const save = (path,value) => writeFile(join(state,path),JSON.stringify(value))
  return {workspace,state,save}
}

test('approval actions require unique explicit action ids and work without strict mode',()=>{
  assert.deepEqual(parseFlowPolicy({},[]).approvalActions,[])
  assert.equal(parseFlowPolicy({approvalActions:['jira-transition','force-push']},[]).strict,false)
  for (const approvalActions of ['publish',['publish','publish'],['*'],[null],['merge '],['']])
    assert.throws(()=>parseFlowPolicy({approvalActions},[]))
})

test('HEAD must match a unique repository and branch in the adapter root',async t=>{
  const {workspace} = await fixture(t)
  const dir = join(workspace,'packages','checkout')
  const commit = await repo(dir)
  const check = (target,patch={}) => verifyApprovalHead({workspace,task,target,commit,...patch})
  const scoped = 'team/tool:feature/test'
  for (const target of [scoped,task+'@'+scoped,'tool/feature/test',task])
    assert.equal(await check(target,{commit:commit.toUpperCase()}),commit)
  for (const target of ['other/tool:feature/test','tool/main','other@'+scoped,'../tool/feature/test','sample-18'])
    await assert.rejects(check(target),{code:'approval_head'})
  await assert.rejects(check(task,{adapter:'not-installed'}),{code:'approval_head'})
  await repo(join(workspace,'second'))
  await assert.rejects(check(scoped),{code:'approval_head'})
  await assert.rejects(check(task),{code:'approval_head'})
  git(dir,'switch','-q','-c','next')
  assert.equal(await check('tool/next'),commit)
  commitAt(dir)
  await assert.rejects(check('tool/next'),{code:'approval_head'})
})

test('MCP lists the request but only the authenticated dispatch sees the current grant, never a stale HEAD', async t=>{
  const {workspace,state,save} = await fixture(t)
  const commit = await repo(workspace)
  const agent = 'worker', policy = {approvalActions:['publish']}
  const approval = {action:'publish',target:task,commit,summary:'Publish',risk:'External',
    attemptId:randomUUID(),requestId:randomUUID(),at:new Date().toISOString()}
  const run = {task,approval,policy,steps:[{status:'dev',agent}],step:1,session:task,model:'sonnet',
    flow:'example',status:'approval',jobId:approval.attemptId,timeline:[],createdAt:approval.at}
  await mockDagu(t,state)
  const dagu = newDaguRun()
  const {status,stepId,iteration} = await syncDagu(state,{...run,dagu:{...dagu,pending:{kind:'start'}}})
  Object.assign(run,{engine:'dagu',dagu:{...dagu,status,stepId,iteration}})
  const persist = () => save('flows/'+task+'.json',run)
  await save('workflow.json',{flowPolicy:policy})
  await save('agents/worker.md','worker')
  await persist()
  const call = async (mode,name='crew_status')=>{
    const handle = createHandler({workspace,state,ticket:task,mode})
    const {result} = await handle({method:'tools/call',id:1,params:{name,arguments:{}}})
    return result.isError ? result : JSON.parse(result.content[0].text)
  }
  const snapshot = await call('operator','ui_snapshot')
  assert.equal(snapshot.pendingApprovals.length,1)
  assert.equal(snapshot.pendingApprovals[0].requestId,approval.requestId)
  for (const mode of ['operator','flow','supervisor','readonly','steward'])
    assert.equal((await call(mode,'crew_authorize_approval')).isError,true)
  await assert.rejects(assertStandalone(state,task+'-dev',agent))
  await assert.rejects(setTaskStatus(state,task,'review'))
  await assert.rejects(scheduleNew({workspace,state,session:task,agent,prompt:'test',model:'sonnet',
    at:new Date(Date.now()+60000).toISOString()}),/flujo/)
  await auditDecision(state,run,'authorize','fixture')
  delete run.approval
  const sessionId = randomUUID(), jobId = randomUUID()
  const grant = {...approval,task,jobId,sessionId,step:1}
  Object.assign(run,{status:'queued',jobId,sessionId,grant})
  await persist()
  const job = {id:jobId,nativeId:sessionId,flow:true,origin:{session:task},prompt:approvalPrompt(grant)+'\nfixture',
    target:{kind:'new-session',session:task,agent,model:'sonnet'}}
  await verifyReservedJob(state,job)
  await assert.rejects(verifyReservedJob(state,{...job,prompt:'different prompt'}))
  const pid = process.pid
  await save('scheduler/done/'+jobId+'.json',{...job,status:'dispatched',result:{session:task,sessionId,pid}})
  assert.equal((await call('flow')).grant,null)
  const {started} = await processIdentity(pid)
  await writeLaunchRecord(state,{sessionId,ticket:task,agent,adapter:'generic',pid,started,resume:false})
  assert.equal((await call('flow')).grant.jobId,jobId)
  assert.equal((await call('readonly')).grant,undefined)
  run.status = 'completed'
  await persist()
  assert.equal((await call('flow')).grant,null)
  run.status = 'running'
  await persist()
  assert.equal((await call('flow')).grant.commit,commit)
  commitAt(workspace)
  assert.equal((await call('flow')).grant,null)
  run.status = 'queued'
  await persist()
  await assert.rejects(verifyReservedJob(state,job),{code:'approval_head'})
  await save('workflow.json',{})
  await assert.rejects(assertStandalone(state,task,agent))
})
