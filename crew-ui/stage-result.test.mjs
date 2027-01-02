import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {advanceFlows, flowViews, retryFlow, saveFlow, startFlow} from './flows.mjs'
import {createHandler} from './mcp-crew.mjs'
import {writeJson, writeLaunchRecord} from './operator.mjs'
import {runDue} from './scheduler.mjs'
import {agentBlockCodes, blockCodeFor, blockCodes, checkEvidence, contradicts, submitResult} from './stage-result.mjs'

const dev = {status:'dev', agent:'developer'}
const task = 'sample-42'

async function project(t, {steps = [dev], strict = false, roles} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-result-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  await mockDagu(t,state)
  for (const role of ['developer','reviewer'])
    await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  if (strict || roles) await writeFile(join(state,'workflow.json'),
    JSON.stringify({...(strict ? {flowPolicy:{strict:true}} : {}), ...(roles ? {roles} : {})}))
  const options = {workspace,state,flow:'delivery',task,prompt:'Fixture task'}
  await saveFlow({...options,mode:'create',steps,after:[]})
  await startFlow(options)
  const view = async () => (await flowViews(state))[0]
  // The provider is the only fixture: claims, queue, receipts and checks are real.
  const tick = (output = 'Work done', {resume = false} = {}) => runDue({
    state, now:() => Date.now()+1000, identity:async () => ({started:'fixture'}),
    dispatch:async job => {
      const {session,agent} = job.target
      const sessionId = job.nativeId ?? randomUUID(), pid = 2147483000, label = 'claude-' + sessionId.slice(0,8)
      await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume,flowJobId:job.id})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
      const suffix = ' executor=process model=' + job.target.model + ' execution=' + randomUUID() + '\n'
      await appendFile(join(state,'live.log'),row+'START'+suffix+row+'END exit=0'+suffix)
      await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),output + '\n')
      return {session,sessionId,pid}
    },
  })
  const caller = async () => {
    const run = await view()
    return {kind:'claude-session',session:task,sessionId:run.sessionId,agent:run.steps[run.step-1].agent,adapter:'generic'}
  }
  const submit = (args, override) => submitResult({state,ticket:task,args,
    currentCaller:async () => ({...await caller(),...override})})
  const blocked = async () => {
    const run = await view()
    assert.equal(run.status,'blocked')
    return run.timeline.findLast(event => event.event === 'blocked')
  }
  const stored = async () => readFile(join(state,'operator-chat','stage-results',(await view()).attemptId + '.json'),'utf8')
    .then(JSON.parse,() => null)
  return {state,workspace,view,tick,submit,caller,blocked,stored}
}

test('every code has an owner and every unknown stop reason is a framework fault',() => {
  for (const code of Object.keys(blockCodes)) assert.ok(['owner','agent','ci','external','framework'].includes(blockCodes[code]))
  for (const reason of ['Missing or ambiguous result','CREW_RESULT: BLOCKED','CREW_RESULT: REJECTED',
    'Missing or invalid structured evidence','Fresh approval required','The approved plan changed','Return limit reached',
    'CI wait stopped because the pull request closed','Invalid human wait request','Pinned template changed'])
    assert.ok(Object.hasOwn(blockCodes,blockCodeFor(reason)),reason)
  assert.equal(blockCodeFor('CI wait limit reached'),'ci')
  for (const reason of ['Another CI wait needs a failed check','Another CI wait must be for the same pull request',
    'CI was already waited on for this commit']) assert.equal(blockCodeFor(reason),'invalid-result')
  assert.equal(blockCodeFor('Something new'),'framework')
  for (const code of ['no-result','invalid-result','unspecified']) assert.ok(!agentBlockCodes.includes(code))
})

test('the written evidence rules name the wrong field',() => {
  const run = {step:1,steps:[{status:'review'}],policy:{requiredEvidence:{review:['verdict','commit']}}}
  const good = {summary:'Checked',verdict:'approved',commit:'a'.repeat(40)}
  assert.deepEqual(checkEvidence(run,good,true),good)
  assert.throws(() => checkEvidence(run,{...good,verdict:undefined},true),/verdict/)
  assert.throws(() => checkEvidence(run,{...good,summary:'<summary>'},true),/summary/)
  assert.throws(() => checkEvidence(run,{...good,extra:'x'},true),/extra/)
  assert.throws(() => checkEvidence(run,{...good,commit:'abc'},true),/commit/)
})

test('a written verdict, a CI wait or a permission request can contradict a submission',() => {
  assert.equal(contradicts({result:'OK'},['Report','CREW_RESULT: OK','**CREW_RESULT: OK**','Done']),false)
  for (const line of ['CREW_RESULT: REJECTED.','**CREW_RESULT: BLOCKED**','CREW_RESULT: WAIT_CI','CREW_WAIT_CI: {}',
    'CREW_APPROVAL_REQUEST: {}','CREW_EVIDENCE: {"verdict":"rejected"}','CREW_EVIDENCE: {"tests":"failed"}'])
    assert.equal(contradicts({result:'OK'},[line]),true,line)
  assert.equal(contradicts({result:'BLOCKED'},['CREW_APPROVAL_REQUEST: {}']),false)
})

test('an invalid submission is refused with a reason and corrected in the same attempt',async t => {
  const p = await project(t,{strict:true})
  await p.tick()
  await assert.rejects(p.submit({result:'BLOCKED'}),/BLOCKED needs a blockCode/)
  await assert.rejects(p.submit({result:'BLOCKED',blockCode:'no-result'}),/BLOCKED needs a blockCode/)
  await assert.rejects(p.submit({result:'OK',blockCode:'ci'}),/only for BLOCKED/)
  await assert.rejects(p.submit({result:'DONE'}),/result must be one of/)
  await assert.rejects(p.submit({result:'OK',note:'x'}),/Unknown argument: note/)
  await assert.rejects(p.submit({result:'OK'}),/summary/)
  await assert.rejects(p.submit({result:'OK',evidence:{summary:' '}}),/summary/)
  assert.equal(await p.stored(),null)
  const {attemptId} = await p.view()
  await p.submit({result:'OK',evidence:{summary:'Verified'}})
  await assert.rejects(p.submit({result:'OK'}),/summary/)
  assert.equal((await p.stored()).evidence.summary,'Verified','an error leaves the earlier submission in place')
  assert.equal((await stat(join(p.state,'operator-chat','stage-results',attemptId + '.json'))).mode & 0o777,0o600)
  await advanceFlows(p.state)
  await advanceFlows(p.state)
  const run = await p.view()
  assert.equal(run.status,'completed')
  assert.equal(run.attemptId,attemptId)
  assert.ok(!run.timeline.some(event => event.event === 'retry' || event.event === 'blocked'))
})

test('only the session of the current attempt of a stage that takes results may submit',async t => {
  const p = await project(t)
  await assert.rejects(p.submit({result:'OK'}),/not recorded the dispatch/)
  await p.tick()
  await assert.rejects(p.submit({result:'OK'},{sessionId:randomUUID()}),/Only the session/)
  await assert.rejects(p.submit({result:'OK'},{session:'sample-43'}),/Only the session/)
  await assert.rejects(p.submit({result:'OK'},{agent:'reviewer'}),/Only the session/)
  const path = join(p.state,'flows',task + '.json')
  const run = JSON.parse(await readFile(path,'utf8'))
  await writeJson(path,{...run,steps:[{...run.steps[0],interactive:true}]})
  await assert.rejects(p.submit({result:'OK'}),/final line only/)
  await writeJson(path,{...run,status:'blocked'})
  await assert.rejects(p.submit({result:'OK'}),/no running stage attempt/)
})

test('a resumed launch of the attempt may submit',async t => {
  const p = await project(t)
  await p.tick('Work done',{resume:true})
  assert.equal((await p.submit({result:'OK'})).submitted,'OK')
})

test('a submission stands in for a missing or malformed final line',async t => {
  for (const output of ['The report has no result line','Report\n**CREW_RESULT: OK**']) {
    const p = await project(t)
    await p.tick(output)
    await p.submit({result:'OK'})
    await advanceFlows(p.state)
    await advanceFlows(p.state)
    assert.equal((await p.view()).status,'completed',output)
  }
})

test('a submitted BLOCKED records its code, a written one is unspecified and no result is no-result',async t => {
  const cases = [['Report',{result:'BLOCKED',blockCode:'external-access'},'CREW_RESULT: BLOCKED','external-access','external'],
    ['Report\nCREW_RESULT: BLOCKED',null,'CREW_RESULT: BLOCKED','unspecified','agent'],
    ['Report',null,'Missing or ambiguous result','no-result','agent']]
  for (const [output,submission,reason,code,on] of cases) {
    const p = await project(t)
    await p.tick(output)
    if (submission) await p.submit(submission)
    await advanceFlows(p.state)
    const event = await p.blocked()
    assert.deepEqual([event.reason,event.blockCode,event.blockedOn],[reason,code,on])
  }
})

test('an answer that contradicts the submission blocks, and only without a rejection can it be retried',async t => {
  for (const [written,submitted,canRetry] of [['BLOCKED','OK',true],['REJECTED','OK',false],['OK','REJECTED',false]]) {
    const p = await project(t)
    await p.tick('Report\nCREW_RESULT: ' + written)
    await p.submit({result:submitted})
    await advanceFlows(p.state)
    const event = await p.blocked()
    assert.equal(event.reason,'The final answer contradicts the submitted result')
    assert.equal(event.blockCode,'invalid-result')
    assert.equal((await p.view()).canRetry,canRetry,written + ' ' + submitted)
  }
})

test('the submission of a previous attempt and a damaged one are ignored',async t => {
  const p = await project(t)
  await p.tick('Report')
  await p.submit({result:'BLOCKED',blockCode:'ci'})
  await advanceFlows(p.state)
  await retryFlow({state:p.state,task,attemptId:(await p.view()).attemptId,source:'ui'})
  await p.tick('Report')
  await advanceFlows(p.state)
  assert.equal((await p.blocked()).blockCode,'no-result')
  await retryFlow({state:p.state,task,attemptId:(await p.view()).attemptId,source:'ui'})
  await p.tick('Report')
  await writeJson(join(p.state,'operator-chat','stage-results',(await p.view()).attemptId + '.json'),{result:'OK'})
  await advanceFlows(p.state)
  assert.equal((await p.blocked()).blockCode,'no-result')
})

test('a submitted OK does not pass a required approval',async t => {
  const p = await project(t)
  await p.tick('Report')
  await p.submit({result:'OK'})
  const path = join(p.state,'flows',task + '.json')
  await writeJson(path,{...JSON.parse(await readFile(path,'utf8')),needsApproval:true})
  await advanceFlows(p.state)
  const event = await p.blocked()
  assert.deepEqual([event.reason,event.blockCode],['Fresh approval required','owner-authorization'])
})

const ladder = {dev:{agent:'developer',escalate:[{model:'opus'}]}}

test('only a block the agent could have avoided climbs the ladder on retry',async t => {
  for (const blockCode of agentBlockCodes) {
    const p = await project(t,{roles:ladder})
    await p.tick('Report')
    await p.submit({result:'BLOCKED',blockCode})
    await advanceFlows(p.state)
    await retryFlow({state:p.state,task,attemptId:(await p.view()).attemptId,source:'ui'})
    assert.equal((await p.view()).routes[0].model,blockCode === 'quality-gate' ? 'opus' : 'sonnet',blockCode)
  }
})

test('a retry of a stage that an approval stopped keeps its route',async t => {
  const p = await project(t,{roles:ladder})
  await p.tick('Report')
  await p.submit({result:'OK'})
  const path = join(p.state,'flows',task + '.json')
  await writeJson(path,{...JSON.parse(await readFile(path,'utf8')),needsApproval:true})
  await advanceFlows(p.state)
  await retryFlow({state:p.state,task,attemptId:(await p.view()).attemptId,source:'ui'})
  assert.equal((await p.view()).routes[0].model,'sonnet')
})

test('a flow stage is offered the tool only when its stage takes results, and only its session may call it',async t => {
  const p = await project(t)
  const handle = createHandler({workspace:p.workspace,state:p.state,ticket:task,mode:'flow'})
  const names = async () => (await handle({id:1,method:'tools/list'})).result.tools.map(tool => tool.name)
  assert.deepEqual(await names(),['crew_status','human_action_propose','crew_submit_result'])
  const refused = (await handle({id:2,method:'tools/call',params:{name:'crew_submit_result',arguments:{result:'OK'}}})).result
  assert.equal(refused.isError,true)
  const path = join(p.state,'flows',task + '.json')
  const run = JSON.parse(await readFile(path,'utf8'))
  await writeJson(path,{...run,steps:[{...run.steps[0],engine:'factory'}]})
  assert.deepEqual(await names(),['crew_status','human_action_propose'])
})
