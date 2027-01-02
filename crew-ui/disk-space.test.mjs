import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {designMessage} from './design-messages.mjs'
import {advanceFlows, checkStart, flowViews, relaunchFlow, retryFlow, saveFlow, startFlow, stopFlow} from './flows.mjs'
import {writeLaunchRecord} from './operator.mjs'
import {runDue} from './scheduler.mjs'
import {workflow} from './task-status.mjs'

const task = 'sample-1'
const flow = 'delivery'
const steps = [{status:'dev', agent:'developer'}]
// No test depends on the real disk: this minimum is one no disk can meet.
const impossible = 1e9
const low = {code:'low_disk', message:/No hay espacio libre suficiente.*faltan/}

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-disk-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  await mockDagu(t,state)
  await writeFile(join(state,'agents','developer.md'),'# Fixture')
  const limit = minFreeGb => writeFile(join(state,'workflow.json'),JSON.stringify(minFreeGb ? {limits:{minFreeGb}} : {}))
  const options = {workspace,state,flow,task,prompt:'A task'}
  await saveFlow({...options,mode:'create',steps,after:[]})
  const view = async () => (await flowViews(state))[0]
  const record = () => readFile(join(state,'flows',task + '.json'),'utf8')
  // One dispatch of the stage, ending with this result line.
  const finish = async result => {
    await runDue({state, now:() => Date.now()+1000, identity:async () => ({started:'fixture'}),
      dispatch:async job => {
        const {session,agent} = job.target, sessionId = job.nativeId ?? randomUUID(), pid = 2147483646
        const label = 'claude-' + sessionId.slice(0,8)
        await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume:false,flowJobId:job.id})
        const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
        const suffix = ' executor=process model=' + job.target.model + ' execution=' + randomUUID() + '\n'
        await appendFile(join(state,'live.log'),row+'START'+suffix+row+'END exit=0'+suffix)
        await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),'Handoff\nCREW_RESULT: ' + result + '\n')
        return {session,sessionId,pid}
      }})
    await advanceFlows(state)
  }
  return {state,options,limit,view,record,finish}
}

test('limits.minFreeGb is a number above zero, decimals allowed', () => {
  assert.deepEqual(workflow({limits:{minFreeGb:2.5}}).taskLimits,{minFreeGb:2.5})
  for (const minFreeGb of [0,-1,'5',null]) assert.throws(() => workflow({limits:{minFreeGb}}),/Invalid workflow limits/)
})

test('with too little disk a flow does not start, and nothing is written', async t => {
  const p = await project(t)
  await p.limit(impossible)
  await assert.rejects(checkStart(p.options),low)
  await assert.rejects(startFlow(p.options),error => {
    assert.match(error.message,low.message)
    // The page shows the amounts and the command, not its general failure.
    assert.equal(designMessage(error.message),error.message)
    return true
  })
  await assert.rejects(p.record(),{code:'ENOENT'})
  await p.limit(0.000001)
  await startFlow(p.options)
  assert.equal((await p.view()).status,'queued')
})

test('with too little disk a blocked flow is not retried and stays as it was', async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.finish('BLOCKED')
  const {attemptId,status,canRetry} = await p.view()
  assert.equal(status,'blocked')
  assert.equal(canRetry,true)
  await p.limit(impossible)
  const before = await p.record()
  await assert.rejects(retryFlow({state:p.state,task,attemptId,source:'ui'}),low)
  assert.equal(await p.record(),before)
  await p.limit()
  assert.equal((await retryFlow({state:p.state,task,attemptId,source:'ui'})).status,'queued')
})

test('with too little disk a stopped flow is not relaunched and stays as it was', async t => {
  const p = await project(t)
  await startFlow(p.options)
  const {runId} = await p.view()
  await stopFlow({state:p.state,task,runId,source:'local-ui'})
  await p.limit(impossible)
  const before = await p.record()
  const relaunch = () => relaunchFlow({state:p.state,task,runId,instruction:'Again',source:'local-ui'})
  await assert.rejects(relaunch(),low)
  assert.equal(await p.record(),before)
  await p.limit()
  await relaunch()
  assert.equal((await p.view()).status,'queued')
})
