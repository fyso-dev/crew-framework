import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {advanceFlows, flowAfter, flowTemplates, flowViews, retryFlow, saveFlow, startFlow, templateVersion} from './flows.mjs'
import {createHandler} from './mcp-crew.mjs'
import {writeLaunchRecord} from './operator.mjs'
import {listJobs, runDue} from './scheduler.mjs'
import {setTaskStatus, taskView} from './task-status.mjs'

const dev = {status:'dev', agent:'developer'}
const review = {status:'review', agent:'reviewer', instruction:'Inspect the original change'}
const task = 'sample-42'
const flow = 'delivery'

async function project(t, steps = [dev], after = []) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-flows-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer','mejora-continua','token-saver'])
    await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  const options = {workspace,state,flow,task,prompt:'Private task description'}
  await saveFlow({...options,mode:'create',steps,after})
  const dispatched = []
  const view = async () => (await flowViews(state))[0]
  const retry = attemptId => retryFlow({state,task,attemptId,source:'ui'})

  // Keep real claims, queue and evidence checks. Only the provider boundary is replaced.
  const tick = (result = 'OK', exit = 0) => runDue({
    state, now:() => Date.now()+1000, identity:async () => ({started:'fixture'}),
    dispatch:async job => {
      dispatched.push(job)
      const {session,agent} = job.target
      const sessionId = job.nativeId ?? randomUUID()
      const pid = 10000 + dispatched.length
      if (job.flow) {
        const label = 'claude-' + sessionId.slice(0,8)
        await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume:false})
        const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
        const suffix = ' executor=process model=sonnet execution=' + randomUUID() + '\n'
        await appendFile(join(state,'live.log'),row+'START'+suffix+row+(exit ? 'FAIL' : 'END')+' exit='+exit+suffix)
        await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),
          'Handoff from '+agent+'\nCREW_RESULT: '+result+'\n')
      }
      return {session,sessionId,pid}
    },
  })
  return {state,options,view,retry,tick,dispatched}
}

test('one Crew session, fresh native IDs, frozen steps and exactly one pair of completion jobs', async t => {
  const roles = ['mejora-continua','token-saver']
  const p = await project(t,[dev,review],roles)
  const starts = await Promise.allSettled([startFlow(p.options),startFlow(p.options)])
  assert.equal(starts.filter(s => s.status === 'fulfilled').length,1)
  await saveFlow({...p.options,mode:'update',steps:[dev],after:[]})
  assert.deepEqual((await flowAfter(p.state))[flow],[])
  await p.tick()
  await Promise.all([advanceFlows(p.state),advanceFlows(p.state)])
  assert.equal((await listJobs(p.state)).length,2)
  await p.tick()
  const [first,second] = p.dispatched
  assert.deepEqual(p.dispatched.map(job => job.target.session),[task,task])
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
  assert.notEqual(first.nativeId,second.nativeId)
  assert.match(second.prompt,/Inspect the original change/)
  assert.match(second.prompt,/Handoff from developer/)
  await Promise.all([advanceFlows(p.state),advanceFlows(p.state)])
  await p.tick()
  await p.tick()
  const run = await p.view()
  assert.equal(run.status,'completed')
  assert.equal(run.version,templateVersion([dev,review],roles))
  assert.deepEqual(run.timeline.filter(e => e.event === 'succeeded').map(e => e.sessionId),[first.nativeId,second.nativeId])
  assert.doesNotMatch(JSON.stringify(run),/Private task description|Inspect the original change|Handoff from/)
  assert.deepEqual(run.completionJobs.map(e => e.status),['dispatched','dispatched'])
  assert.deepEqual(p.dispatched.slice(2).map(j => j.target.agent).sort(),roles)
  assert.ok(p.dispatched.slice(2).every(j => j.completion && !j.flow))
  assert.equal((await taskView(p.state,[task])).taskStatuses[task],'review')
})

test('only the supervisor can select completion roles through the dedicated tool', async t => {
  const {options,state} = await project(t)
  const call = (mode,extra={}) => createHandler({...options,mode,ticket:task})({
    id:1, method:'tools/call', params:{name:'crew_set_flow_after',arguments:{flow,after:['token-saver'],...extra}},
  })
  for (const mode of ['operator','readonly','flow','steward'])
    assert.equal((await call(mode)).result.isError,true)
  for (const invalid of [{steps:[review]},{after:['developer']},{flow:'absent'}])
    assert.equal((await call('supervisor',invalid)).result.isError,true)
  assert.deepEqual((await flowAfter(state))[flow],[])
  assert.ok(!(await call('supervisor')).result.isError)
  assert.deepEqual((await flowAfter(state))[flow],['token-saver'])
  assert.deepEqual((await flowTemplates(state))[flow],[dev])
  assert.deepEqual(await listJobs(state),[])
})

test('rejection follows the configured return once, then stops until explicit retry', async t => {
  const p = await project(t,[dev,{...review,onRejected:'dev',maxReturns:1}])
  await startFlow(p.options)
  for (const outcome of ['OK','REJECTED','OK','REJECTED']) {
    await p.tick(outcome)
    await advanceFlows(p.state)
  }
  const run = await p.view()
  assert.deepEqual(p.dispatched.map(j => j.target.agent),['developer','reviewer','developer','reviewer'])
  assert.match(p.dispatched[2].prompt,/Handoff from reviewer/)
  assert.equal(run.status,'blocked')
  assert.equal(run.canRetry,true)
  assert.equal(run.timeline.filter(e => e.event === 'returned').length,1)
  const retries = await Promise.allSettled([p.retry(run.attemptId),p.retry(run.attemptId)])
  assert.equal(retries.filter(r => r.status === 'fulfilled').length,1)
  await p.tick()
  await advanceFlows(p.state)
  assert.equal(p.dispatched.length,5)
  assert.equal(new Set(p.dispatched.map(j => j.nativeId)).size,5)
  assert.equal((await p.view()).status,'completed')
})

test('only the verified pre-launch status refusal is recoverable after restoration', async t => {
  const p = await project(t)
  const first = await startFlow(p.options)
  await setTaskStatus(p.state,task,'blocked')
  await p.tick()
  await advanceFlows(p.state)
  assert.equal(p.dispatched.length,0)
  assert.equal((await p.view()).canRetry,false)
  await assert.rejects(p.retry(first.attemptId))
  await setTaskStatus(p.state,task,'dev')
  assert.equal((await p.view()).canRetry,true)
  const next = await p.retry(first.attemptId)
  assert.notEqual(next.attemptId,first.attemptId)
  await assert.rejects(p.retry(first.attemptId))
  await p.tick()
  assert.equal(p.dispatched.length,1)
})

for (const [result,exit,allowed] of [['OK',1,false],['UNKNOWN',0,false],['BLOCKED\nCREW_RESULT: OK',0,false],['BLOCKED',0,true]]) {
  test('completion gate for '+JSON.stringify(result)+' with exit '+exit, async t => {
    const p = await project(t,[dev,review])
    await startFlow(p.options)
    await p.tick(result,exit)
    await advanceFlows(p.state)
    const run = await p.view()
    assert.equal(run.status,'blocked')
    assert.equal(run.canRetry,allowed)
    assert.equal((await listJobs(p.state)).length,1)
    if (allowed) assert.equal((await p.retry(run.attemptId)).step,1)
    else await assert.rejects(p.retry(run.attemptId))
  })
}
