import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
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

for (const [result,exit,allowed] of [['OK',1,false],['UNKNOWN',0,true],['BLOCKED\nCREW_RESULT: OK',0,true],['REJECTED\nCREW_RESULT: OK',0,false],['BLOCKED',0,true]]) {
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

async function invocation(t, result = 'OK') {
  const p = await project(t,[dev,review])
  const {attemptId} = await startFlow(p.options)
  await p.tick(result)
  const id = p.dispatched[0].nativeId
  const label = 'claude-' + id.slice(0,8)
  const token = randomUUID().replaceAll('-','')
  const full = label+'.run-'+token
  const execution = randomUUID()
  const log = join(p.state,'live.log')
  const line = (action,key=full,exec=execution) =>
    [new Date().toISOString(),task,'requested_by=developer',key,action+' executor=process execution='+exec].join('  ')+'\n'
  const bind = async conversationId => {
    const dir = join(p.state,'optimization','launches')
    await mkdir(dir,{recursive:true})
    await writeFile(join(dir,token+'.json'),JSON.stringify({session:task,action:label,provider:'claude',conversationId}))
  }
  return {...p,attemptId,id,label,full,log,line,bind}
}

test('latest complete invocation wins over an earlier failure and unrelated suffixes',async t => {
  const p = await invocation(t)
  const old = p.label+'.run-'+'0'.repeat(32)
  await appendFile(p.log,p.line('START',old)+p.line('FAIL exit=143',old)+
    p.line('START')+p.line('END exit=0')+p.line('START',p.full+'0'))
  await p.bind(p.id)
  await advanceFlows(p.state)
  assert.equal((await p.view()).step,2)
})

for (const mode of ['label','execution','binding','prefix','failed','duplicate']) {
  test('reject mismatched invocation: '+mode,async t => {
    const p = await invocation(t)
    if (mode === 'binding') await p.bind(randomUUID())
    const key = mode === 'prefix' ? p.full+'0' : p.full
    const end = p.line(mode === 'failed' ? 'END exit=2' : 'END exit=0',
      mode === 'label' ? p.label : key,mode === 'execution' ? randomUUID() : undefined)
    await writeFile(p.log,p.line('START',key)+end+(mode === 'duplicate' ? end : ''))
    await advanceFlows(p.state)
    assert.equal((await p.view()).status,'blocked')
    assert.equal((await p.view()).canRetry,false)
    await assert.rejects(p.retry(p.attemptId))
  })
}

for (const result of ['OK','UNKNOWN']) {
  test('historical exit recovery rechecks receipt and processes original '+result+' without redispatch',async t => {
    const p = await invocation(t,result)
    // Simulate the former exact-label reader seeing no invocation.
    const original = p.line('START')+p.line('END exit=0')
    await writeFile(p.log,'')
    await advanceFlows(p.state)
    assert.equal((await p.view()).canRetry,false)
    await writeFile(p.log,original)
    assert.equal((await p.view()).recoverExit,true)
    await p.bind(randomUUID())
    await assert.rejects(p.retry(p.attemptId))
    await p.bind(p.id)
    const run = await p.retry(p.attemptId)
    assert.equal(run.timeline.filter(e => e.event === 'exit-recovered').length,1)
    assert.equal(run.status,result === 'OK' ? 'queued' : 'blocked')
    assert.equal(run.step,result === 'OK' ? 2 : 1)
    assert.equal((await listJobs(p.state)).filter(j => j.target.agent === 'developer').length,1)
    if (result === 'UNKNOWN') {
      const next = await p.retry(p.attemptId)
      assert.equal(next.step,1)
      assert.equal(next.status,'queued')
      assert.notEqual(next.attemptId,p.attemptId)
      assert.equal((await listJobs(p.state)).filter(j => j.target.agent === 'developer').length,2)
    }
    await assert.rejects(p.retry(p.attemptId))
  })
}

test('an older exit cannot close the latest live invocation',async () => {
  const {latestRun} = await import('./run-label.mjs')
  const label = 'claude-12345678.run-'+'a'.repeat(32)
  const old = randomUUID(), current = randomUUID()
  const start = execution => ({label,message:'START execution='+execution})
  const end = execution => ({label,message:'END exit=0 execution='+execution})
  const events = [start(old),start(current),end(old)]
  assert.equal(latestRun(events).status,'running')
  assert.equal(latestRun([...events,end(current)]).status,'success')
})

async function strictOutput(t, steps = [dev,review]) {
  const p = await project(t,steps)
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({flowPolicy:{strict:true,
    requiredEvidence:{dev:['commit','tests'],review:['verdict','reviewNote']}}}))
  const {attemptId} = await startFlow(p.options)
  const submit = async (text,exit = 0) => {
    await p.tick('OK',exit)
    const job = p.dispatched.at(-1)
    const log = join(p.state,'operator-chat',task+'-'+job.nativeId+'.log')
    if (text === null) await rm(log)
    else await writeFile(log,typeof text === 'function' ? text(job.prompt) : text)
    await advanceFlows(p.state)
    return p.view()
  }
  return {...p,attemptId,submit}
}

const devRecord = 'CREW_EVIDENCE: '+JSON.stringify({summary:'Checked locally',commit:'a'.repeat(40),tests:'passed'})
const devOK = devRecord+'\nCREW_RESULT: OK'

test('blank lines between standalone records are harmless and the prompt shows the exact stage fields',async t => {
  const p = await strictOutput(t)
  const next = await p.submit('Progress\r\n'+devRecord+'\r\n \t\r\n\r\nCREW_RESULT: OK\r\n')
  assert.equal(next.step,2)
  const complete = await p.submit('CREW_EVIDENCE: {"summary":"Reviewed","verdict":"approved","reviewNote":"Checked diff"}\nCREW_RESULT: OK')
  assert.equal(complete.status,'completed')
  for (const [i,fields] of [['summary','commit','tests'],['summary','verdict','reviewNote']].entries()) {
    const prompt = p.dispatched[i].prompt
    const example = /^CREW_EVIDENCE: (\{.*\})\nCREW_RESULT: OK$/m.exec(prompt)
    assert.ok(example,'missing two-line example for '+p.dispatched[i].target.agent)
    assert.deepEqual(Object.keys(JSON.parse(example[1])).sort(),fields.sort())
    assert.ok(Buffer.byteLength(prompt)<=4000)
  }
})

for (const [kind,text] of [
  ['missing result',devRecord],
  ['stray OK',devRecord+'\nOK\n\nCREW_RESULT: OK'],
  ['duplicate result',devOK+'\nCREW_RESULT: OK'],
  ['missing evidence','CREW_RESULT: OK'],
  ['invalid JSON','CREW_EVIDENCE: {\nCREW_RESULT: OK'],
  ['duplicate evidence',devRecord+'\n'+devOK],
]) test('strict format failure requeues the same stage once with a fresh attempt: '+kind,async t => {
  const p = await strictOutput(t)
  const blocked = await p.submit(text)
  assert.equal(blocked.status,'blocked')
  assert.equal(blocked.canRetry,true)
  await advanceFlows(p.state)
  assert.equal((await listJobs(p.state)).length,1)
  const next = await p.retry(blocked.attemptId)
  assert.equal(next.status,'queued')
  assert.equal(next.step,1)
  assert.notEqual(next.attemptId,blocked.attemptId)
  assert.notEqual(next.sessionId,blocked.sessionId)
  assert.equal(next.timeline.some(e => e.event==='succeeded'),false)
  await assert.rejects(p.retry(blocked.attemptId))
  await advanceFlows(p.state)
  assert.equal((await p.view()).step,1)
  assert.equal((await p.submit(devOK)).step,2)
  assert.deepEqual(p.dispatched.map(job=>job.target.agent),['developer','developer'])
})

for (const [name,text,exit] of [
  ['explicit rejection','CREW_EVIDENCE: {\nCREW_RESULT: REJECTED',0],
  ['ambiguous rejection',devOK+'\nCREW_RESULT: REJECTED',0],
  ['failed process','CREW_RESULT: OK',1],
  ['missing output file',null,0],
]) test('format recovery cannot bypass '+name,async t => {
  const p = await strictOutput(t)
  const blocked = await p.submit(text,exit)
  assert.equal(blocked.status,'blocked')
  assert.equal(blocked.canRetry,false)
  await assert.rejects(p.retry(blocked.attemptId))
  assert.equal((await listJobs(p.state)).length,1)
})

test('historical formatting block requires its own successful receipt and retries review, never an old OK',async t => {
  const p = await strictOutput(t)
  assert.equal((await p.submit(devOK)).step,2)
  const blocked = await p.submit('CREW_EVIDENCE: {"summary":"Reviewed","verdict":"approved"}\nCREW_RESULT: OK')
  assert.equal(blocked.status,'blocked')
  const file = join(p.state,'flows',task+'.json')
  const old = JSON.parse(await readFile(file,'utf8'))
  old.retryAllowed = false
  old.handoff = 'Stale unverified summary from an old parser'
  await writeFile(file,JSON.stringify(old))
  const log = join(p.state,'live.log')
  const saved = await readFile(log,'utf8')
  await writeFile(log,saved.split('\n').slice(0,2).join('\n')+'\n')
  assert.equal((await p.view()).canRetry,false)
  await assert.rejects(p.retry(old.jobId))
  await writeFile(log,saved)
  assert.equal((await p.view()).canRetry,true)
  const next = await p.retry(old.jobId)
  assert.equal(next.step,2)
  assert.equal(next.status,'queued')
  assert.notEqual(next.attemptId,old.jobId)
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'queued')
  assert.equal(next.timeline.filter(e=>e.event==='succeeded').length,1)
  assert.equal((await listJobs(p.state)).filter(job=>job.target.agent==='reviewer').length,2)
  await p.tick('BLOCKED')
  const retry = p.dispatched.at(-1)
  assert.equal(retry.target.agent,'reviewer')
  assert.match(retry.prompt,/Checked locally/)
  assert.doesNotMatch(retry.prompt,/Stale unverified summary/)
})

for (const [name,output] of [
  ['verbatim prompt example',prompt => {
    const example = /^CREW_EVIDENCE: \{.*\}\nCREW_RESULT: OK$/m.exec(prompt)
    assert.ok(example)
    return example[0]
  }],
  ['literal summary placeholder','CREW_EVIDENCE: {"summary":"<summary>","reviewNote":"Read diff","verdict":"approved"}\nCREW_RESULT: OK'],
  ['empty verdict','CREW_EVIDENCE: {"summary":"Read","reviewNote":"Read diff","verdict":""}\nCREW_RESULT: OK'],
  ['non-string verdict','CREW_EVIDENCE: {"summary":"Read","reviewNote":"Read diff","verdict":true}\nCREW_RESULT: OK'],
]) test('a review cannot complete from '+name,async t => {
  const p = await strictOutput(t,[review])
  const stopped = await p.submit(output)
  assert.equal(stopped.status,'blocked')
  assert.equal(stopped.canRetry,true)
  assert.equal(stopped.timeline.some(e=>e.event==='succeeded'),false)
  assert.equal((await p.retry(stopped.attemptId)).step,1)
})

for (const tests of [' ',false]) test('malformed tests field permits retry only: '+JSON.stringify(tests),async t => {
  const p = await strictOutput(t)
  const stopped = await p.submit(devOK.replace('"passed"',JSON.stringify(tests)))
  assert.equal(stopped.status,'blocked')
  assert.equal(stopped.canRetry,true)
  assert.equal((await p.retry(stopped.attemptId)).step,1)
})
