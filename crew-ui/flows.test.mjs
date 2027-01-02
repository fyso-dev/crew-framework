import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {randomUUID} from 'node:crypto'
import fs, {appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {setSwitch} from './autopilot.mjs'

import {acquireLock} from './task-locks.mjs'
import {linkTask} from '../tools/task-links.mjs'
import {advanceCiWaits, advanceFlows, checkStart, closeMergedFlow, discardFlow, flowAfter, flowTemplates, flowViews, retryFlow, retryWaits, saveFlow, startFlow, templateVersion} from './flows.mjs'
import {submitResult} from './stage-result.mjs'
import {createHandler} from './mcp-crew.mjs'
import {callerDirectory, readLaunchRecord, writeJson, writeLaunchRecord} from './operator.mjs'
import {processIdentity} from './processes.mjs'
import {rotateLogs} from './retention.mjs'
import {listJobs, maxPendingJobs, runDue, startScheduler} from './scheduler.mjs'
import {setTaskStatus, taskView} from './task-status.mjs'

const dev = {status:'dev', agent:'developer'}
const review = {status:'review', agent:'reviewer', instruction:'Inspect the original change'}
const task = 'sample-42'
const flow = 'delivery'

async function project(t, steps = [dev], after = [], native = false) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-flows-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  const state = join(workspace,'.crew')
  if (native) execFileSync(process.execPath,[crewCli,'init','--state-root',workspace],{cwd:workspace,stdio:'pipe'})
  await mkdir(join(state,'agents'),{recursive:true})
  const dagu = native ? undefined : await mockDagu(t,state)
  for (const role of ['developer','reviewer','mejora-continua','token-saver'])
    await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  const options = {workspace,state,flow,task,prompt:'Private task description'}
  await saveFlow({...options,mode:'create',steps,after})
  const dispatched = []
  const view = async () => (await flowViews(state))[0]
  const retry = attemptId => retryFlow({state,task,attemptId,source:'ui'})

  // Keep real claims, queue and evidence checks. Only the provider boundary is replaced.
  const tick = (result = 'OK', exit = 0, at, {events = true,output = true,processId} = {}) => runDue({
    state, now:() => at ?? Date.now()+1000, identity:async () => ({started:'fixture'}),
    dispatch:async job => {
      dispatched.push(job)
      const {session,agent} = job.target
      const sessionId = job.nativeId ?? randomUUID()
      // Receipt recovery checks the real process table when an exit is missing.
      const pid = processId ?? 2147483647 - dispatched.length
      if (job.flow) {
        const label = 'claude-' + sessionId.slice(0,8)
        const resume = job.target.kind === 'claude-session'
        const live = join(state,'live.log'), log = join(state,'operator-chat',session+'-'+sessionId+'.log')
        const offsets = resume ? {outputOffset:(await stat(log)).size,liveLogOffset:(await stat(live)).size} : {}
        await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume,flowJobId:job.id,...offsets})
        const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
        const suffix = ' executor=process model=' + job.target.model + ' execution=' + randomUUID() + '\n'
        if (events) await appendFile(live,row+'START'+suffix+row+(exit ? 'FAIL' : 'END')+' exit='+exit+suffix)
        if (output) await (resume ? appendFile : writeFile)(log,
          typeof result === 'function' ? result(job) : 'Handoff from '+agent+'\nCREW_RESULT: '+result+'\n')
      }
      return {session,sessionId,pid}
    },
  })
  return {state,options,view,retry,tick,dispatched,dagu}
}

const marked = async state => (await readdir(join(state,'flows','active')).catch(() => [])).sort()

test('the tick reads only open flows, however many have finished', async t => {
  const p = await project(t)
  const finished = Array.from({length:200},(_,index) => 'old-' + index)
  await mkdir(join(p.state,'flows'),{recursive:true})
  for (const name of finished) await writeFile(join(p.state,'flows',name + '.json'),
    JSON.stringify({task:name, status:'completed', steps:[], completionJobs:[]}))
  await startFlow(p.options)
  // A project from before the index has no marks: the first pass finds the open flow.
  await rm(join(p.state,'flows','active'),{recursive:true})
  await advanceFlows(p.state)
  await advanceCiWaits(p.state)
  assert.deepEqual(await marked(p.state),[task])
  // Any read of a finished flow would now fail the pass. Dispatch and stage transitions still resolve
  // ownership across every flow, so the files are restored before them.
  for (const name of finished) await writeFile(join(p.state,'flows',name + '.json'),'{')
  await advanceFlows(p.state)
  await advanceCiWaits(p.state)
  for (const name of finished) await rm(join(p.state,'flows',name + '.json'))
  await p.tick()
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'completed')
})

test('a flow stays indexed until its completion jobs settle, and again when it restarts', async t => {
  const p = await project(t,[dev],['token-saver'])
  await startFlow(p.options)
  await p.tick()
  assert.deepEqual(await marked(p.state),[task])
  await p.tick()
  await p.tick()
  assert.deepEqual((await p.view()).completionJobs.map(job => job.status),['dispatched'])
  await advanceFlows(p.state)
  assert.deepEqual(await marked(p.state),[])
  await setTaskStatus(p.state,task,'dev')
  // The task's finished run makes way for a new one.
  await rm(join(p.state,'flows',task + '.json'))
  await startFlow(p.options)
  assert.deepEqual(await marked(p.state),[task])
})

test('a mark is written in place, so no temporary file is ever taken for a task', async t => {
  const p = await project(t)
  await startFlow(p.options)
  const mark = join(p.state,'flows','active',task), before = await stat(mark)
  await p.tick()
  assert.equal((await stat(mark)).ino,before.ino)
  assert.deepEqual(await marked(p.state),[task])
})

async function beforeStart(t,offsets = {}) {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick('OK',0,undefined,{events:false,processId:process.pid})
  const {nativeId:id} = p.dispatched[0]
  const launch = await readLaunchRecord(p.state,task,id)
  await writeLaunchRecord(p.state,{...launch,started:'fixture',liveLogOffset:0,outputOffset:0,...offsets})
  const identity = {started:'fixture',command:'runner --session-id '+id}
  const scan = (found = identity) => runDue({state:p.state,flowIdentity:async pid => pid === launch.pid ? found : null})
  const live = join(p.state,'live.log')
  const row = [new Date().toISOString(),task,'requested_by=developer',launch.label].join('  ')+'  '
  const suffix = ' executor=process execution='+randomUUID()+'\n'
  return {...p,scan,identity,live,start:row+'START'+suffix,end:row+'END exit=0'+suffix}
}

test('a dispatch scan before the first START waits only for the exact live launch',async t => {
  const p = await beforeStart(t)
  await p.scan()
  assert.equal((await p.view()).status,'queued')
  assert.equal(p.dagu.attempts.length,0)
  await appendFile(p.live,p.start)
  await p.scan()
  assert.equal((await p.view()).status,'running')
  await appendFile(p.live,p.end)
  await p.scan()
  assert.equal((await p.view()).status,'completed')
  assert.equal(p.dispatched.length,1)
})

test('a fresh runner can finish between the first log read and the process lookup',async t => {
  const p = await beforeStart(t)
  await runDue({state:p.state,flowIdentity:async () => {
    await appendFile(p.live,p.start+p.end)
    return null
  }})
  assert.equal((await p.view()).status,'completed')
})

for (const reason of ['missing process','reused pid','wrong session','prior segment','lost START'])
  test('a missing live log still blocks a stage with '+reason,async t => {
    const p = await beforeStart(t,reason === 'prior segment' ? {liveLogFile:'1:2'} : {})
    if (reason === 'lost START') {
      await appendFile(p.live,p.start)
      await p.scan()
      await rm(p.live)
    }
    if (reason === 'reused pid') p.identity.started = 'different'
    if (reason === 'wrong session') p.identity.command = 'another runner'
    await p.scan(reason === 'missing process' ? null : p.identity)
    const run = await p.view()
    assert.deepEqual([run.status,run.reason],['blocked','Unconfirmed launch identity'])
  })

test('a stage is still accepted when the live log rotated after its launch', async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick()
  await rotateLogs(p.state,{logBytes:1})
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'completed')
})

async function raceRecovery(p) {
  await Promise.all([p.tick(),p.tick(),p.tick()])
  // Another pass can claim the new job before the publisher releases the
  // task lock. Only that specific refusal can defer dispatch until backoff.
  const pending = (await listJobs(p.state)).filter(job => job.status === 'pending')
  if (!pending.length) return
  assert.equal(pending.length,1)
  const [job] = pending
  assert.equal(job.error,'Task ownership busy')
  assert.ok(Number.isFinite(job.nextAttemptMs))
  await p.tick('OK',0,job.nextAttemptMs)
  assert.equal(p.dispatched.at(-1)?.id,job.id)
}

test('one Crew session, fresh native IDs, frozen steps and exactly one pair of completion jobs', async t => {
  const roles = ['mejora-continua','token-saver']
  const stages = [{...dev, model:'haiku'},review]
  const p = await project(t,stages,roles)
  const starts = await Promise.allSettled([startFlow(p.options),startFlow(p.options)])
  assert.equal(starts.filter(s => s.status === 'fulfilled').length,1)
  assert.equal(p.dagu.starts.length,1)
  const [{name,dagRunId,spec}] = p.dagu.starts
  const {password} = JSON.parse(await readFile(join(p.state,'scheduler','dagu','connection.json'),'utf8'))
  const privateValues = [p.options.workspace,p.options.prompt,review.instruction,password,Buffer.from('crew:'+password).toString('base64')]
  for (const value of privateValues) assert.ok(!JSON.stringify(await p.view()).includes(value))
  for (const value of [task,name,dagRunId,...privateValues]) assert.ok(!spec.includes(value))
  assert.equal(p.dagu.mutations.length,0)
  await saveFlow({...p.options,mode:'update',steps:[dev],after:[]})
  assert.deepEqual((await flowAfter(p.state))[flow],[])
  await p.tick()
  await Promise.all([advanceFlows(p.state),advanceFlows(p.state)])
  assert.equal((await listJobs(p.state)).length,2)
  await p.tick()
  const [first,second] = p.dispatched
  assert.deepEqual(p.dispatched.map(job => job.target.session),[task,task])
  assert.deepEqual(p.dispatched.map(job => job.target.model),['haiku','sonnet'])
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
  assert.deepEqual(p.dagu.mutations,[{verb:'complete',nodeId:'stage_1',receipt:first.id,iteration:0}])
  assert.notEqual(first.nativeId,second.nativeId)
  assert.match(second.prompt,/Inspect the original change/)
  assert.match(second.prompt,/Handoff from developer/)
  await Promise.all([advanceFlows(p.state),advanceFlows(p.state)])
  await p.tick()
  await p.tick()
  const run = await p.view()
  assert.equal(run.status,'completed')
  assert.deepEqual(p.dagu.mutations.map(({verb,nodeId}) => [verb,nodeId]),[
    ['complete','stage_1'],['complete','stage_2'],
  ])
  assert.equal(run.version,templateVersion(stages,roles))
  assert.notEqual(run.version,templateVersion([dev,review],roles))
  assert.deepEqual(run.timeline.filter(e => e.event === 'succeeded').map(e => e.sessionId),[first.nativeId,second.nativeId])
  assert.doesNotMatch(JSON.stringify(run),/Private task description|Inspect the original change|Handoff from/)
  assert.deepEqual(run.completionJobs.map(e => e.status),['dispatched','dispatched'])
  assert.deepEqual(p.dispatched.slice(2).map(j => j.target.agent).sort(),roles)
  assert.ok(p.dispatched.slice(2).every(j => j.completion && !j.flow))
  assert.equal((await taskView(p.state,[task])).taskStatuses[task],'review')
})

test('a flow does not start while a session linked to its task is working', async t => {
  const p = await project(t)
  const options = {...p.options,task:'app-7'}
  linkTask(p.state,'coder',{task:'a/app#7',stage:'dev'})
  linkTask(p.state,'other',{task:'a/app#8'})
  const unrelated = [await acquireLock(p.state,'other',process.pid,'session-other'),
    await acquireLock(p.state,'loose',process.pid,'session-loose')]
  const linked = await acquireLock(p.state,'coder',process.pid,'session-coder')
  const busy = {code:'busy',message:'Task session busy: coder'}
  await assert.rejects(checkStart(options),busy)
  await assert.rejects(startFlow(options),busy)
  assert.deepEqual(await flowViews(p.state),[])
  assert.equal(p.dagu.starts.length,0)
  // The sessions of another task and the unlinked ones stay alive and do not block.
  await linked.release()
  await checkStart(options)
  assert.equal((await startFlow(options)).status,'queued')
  for (const lock of unrelated) await lock.release()
})

test('a flow does not reuse a session name that belongs to another task', async t => {
  const p = await project(t)
  const options = {...p.options,task:'app-7'}
  linkTask(p.state,'app-7',{task:'a/other#9'})
  const refused = /Session app-7 already belongs to task a\/other#9/
  await assert.rejects(checkStart(options),refused)
  await assert.rejects(startFlow(options),refused)
  assert.deepEqual(await flowViews(p.state),[])
  assert.equal(p.dagu.starts.length,0)
})

// Exercise the real CLI reservation and scheduler. Dagu and the provider are
// in-memory fixtures. Even a completed run with a verdict is not a product
// grade or an independent review of a commit without a PR head binding.
test('the CLI retains an ungraded flow through rejection, correction and completion',async t => {
  const p = await project(t,[dev,{...review,onRejected:'dev'}])
  const cwd = p.options.workspace
  const cli = (args,input) => execFileSync(process.execPath,[crewCli,...args],{cwd,input,encoding:'utf8'})
  cli(['init','Offline review handoff'])
  const git = (...args) => execFileSync('git',['-c','user.name=t','-c','user.email=t@invalid',...args],{cwd,encoding:'utf8'}).trim()
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({flowPolicy:{strict:true,allowStandalone:false,requiredEvidence:{review:['verdict']}}}))
  git('init','-q')
  git('add','.')
  git('commit','-qm','Offline pilot')
  const sha = git('rev-parse','HEAD')
  const observe = () => {
    const report = JSON.parse(cli(['audit','--json']))
    assert.deepEqual(report.snapshot,{sha,clean:true})
    assert.equal(report.rows.find(r => r.id === 'second-review').static,'pass')
    assert.ok(report.rows.every(r => r.runtime.state === 'unknown'))
    assert.deepEqual(report.batches,[])
  }
  observe()
  const input = JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'crew_start_flow',arguments:{flow,task,prompt:'Check the sample text'}}})+'\n'
  const reply = JSON.parse(cli(['mcp','--state-root',cwd],input))
  assert.equal(JSON.parse(reply.result.content[0].text).status,'starting')
  observe()
  await advanceFlows(p.state)
  for (const verdict of [null,'rejected',null,'approved']) {
    const evidence = {summary:'Check the sample text',...(verdict ? {verdict} : {})}
    await p.tick(() => 'CREW_EVIDENCE: '+JSON.stringify(evidence)+'\nCREW_RESULT: '+(verdict === 'rejected' ? 'REJECTED' : 'OK')+'\n')
    await advanceFlows(p.state)
  }
  const run = await p.view()
  assert.equal(run.status,'completed',run.reason)
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer','developer','reviewer'])
  assert.equal(new Set(p.dispatched.map(job => job.nativeId)).size,4)
  assert.deepEqual(p.dagu.mutations.map(m => m.verb),['complete','push-back','complete','complete'])
  assert.equal(git('status','--porcelain'),'')
  observe()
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
  const p = await project(t,[{...dev,model:'haiku'},{...review,model:'opus',onRejected:'dev',maxReturns:1}])
  await startFlow(p.options)
  for (const outcome of ['OK','REJECTED','OK','REJECTED']) {
    await p.tick(outcome)
    await advanceFlows(p.state)
  }
  const run = await p.view()
  assert.deepEqual(p.dispatched.map(j => j.target.agent),['developer','reviewer','developer','reviewer'])
  assert.deepEqual(p.dispatched.map(j => j.target.model),['haiku','opus','haiku','opus'])
  assert.match(p.dispatched[2].prompt,/Handoff from reviewer/)
  assert.equal(run.status,'blocked')
  assert.equal(run.canRetry,true)
  assert.equal(run.timeline.filter(e => e.event === 'returned').length,1)
  const transitions = () => p.dagu.mutations.map(({verb,nodeId}) => [verb,nodeId])
  assert.deepEqual(transitions(),[['complete','stage_1'],['push-back','stage_2'],['complete','stage_1']])
  const retries = await Promise.allSettled([p.retry(run.attemptId),p.retry(run.attemptId)])
  assert.equal(retries.filter(r => r.status === 'fulfilled').length,1)
  assert.equal(p.dagu.mutations.length,3,'manual retry leaves the Dagu checkpoint unchanged')
  await p.tick()
  await advanceFlows(p.state)
  assert.equal(p.dispatched.length,5)
  assert.deepEqual(transitions(),[['complete','stage_1'],['push-back','stage_2'],['complete','stage_1'],['complete','stage_2']])
  assert.equal(new Set(p.dispatched.map(j => j.nativeId)).size,5)
  assert.equal((await p.view()).status,'completed')
})

const routes = p => p.dispatched.map(job => [job.target.model,job.target.effort])

test('each stage runs with the model and effort of the project, pinned when the flow starts', async t => {
  const p = await project(t,[dev,review])
  const config = effort => writeFile(join(p.state,'workflow.json'),JSON.stringify({routing:{model:'opus',effort:'low'},
    roles:{dev:{agent:'developer',model:'haiku',effort},review:'reviewer'}}))
  await config('high')
  await startFlow(p.options)
  await config('medium')
  await p.tick('BLOCKED')
  await advanceFlows(p.state)
  const blocked = await p.view()
  await p.retry(blocked.attemptId)
  for (let stage = 0; stage < 2; stage++) {
    await p.tick()
    await advanceFlows(p.state)
  }
  assert.deepEqual(routes(p),[['haiku','high'],['haiku','high'],['opus','low']])
  assert.deepEqual((await p.view()).routes,
    [{provider:'claude',model:'haiku',effort:'high'},{provider:'claude',model:'opus',effort:'low'}])
})

test('each retry of an attempt the agent failed climbs one rung of the pinned ladder', async t => {
  const p = await project(t,[dev,review])
  const config = escalate => writeFile(join(p.state,'workflow.json'),JSON.stringify({
    roles:{dev:{agent:'developer',model:'haiku',effort:'low',escalate},review:'reviewer'}}))
  await config([{effort:'high'},{model:'opus'}])
  await startFlow(p.options)
  await config([{model:'fable'}])
  for (const result of ['BLOCKED','BLOCKED','BLOCKED']) {
    await p.tick(result)
    await advanceFlows(p.state)
    await p.retry((await p.view()).attemptId)
  }
  for (let stage = 0; stage < 2; stage++) {
    await p.tick()
    await advanceFlows(p.state)
  }
  assert.deepEqual(routes(p),[['haiku','low'],['haiku','high'],['opus','high'],['opus','high'],['sonnet',undefined]])
  const run = await p.view()
  assert.equal(run.status,'completed')
  assert.deepEqual(run.routes,[{provider:'claude',model:'opus',effort:'high'},{provider:'claude',model:'sonnet'}])
  assert.deepEqual(run.timeline.filter(event => event.event === 'escalated').map(event => [event.reason,event.source]),
    [['haiku · low → haiku · high','ui'],['haiku · high → opus · high','ui']])
})

test('a missing result climbs a rung too', async t => {
  const p = await project(t)
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({roles:{dev:{agent:'developer',escalate:[{model:'opus'}]}}}))
  await startFlow(p.options)
  await p.tick(() => 'No verdict\n')
  await advanceFlows(p.state)
  assert.equal((await p.view()).reason,'Missing or ambiguous result')
  await p.retry((await p.view()).attemptId)
  await p.tick()
  assert.deepEqual(routes(p),[['sonnet',undefined],['opus',undefined]])
})

test('a run saved before routes still advances with its step and launch models', async t => {
  const p = await project(t,[{...dev,model:'haiku'},review])
  await startFlow(p.options)
  const path = join(p.state,'flows',task + '.json')
  const {routes:pinned, ...old} = JSON.parse(await readFile(path,'utf8'))
  assert.equal(pinned.length,2)
  // The queued job of this run already carries the same model and no effort.
  await writeJson(path,old)
  await p.tick()
  await advanceFlows(p.state)
  await p.tick()
  assert.deepEqual(routes(p),[['haiku',undefined],['sonnet',undefined]])
})

test('a queued job whose effort differs from the reservation is refused', async t => {
  const p = await project(t,[{...dev,effort:'high'}])
  await startFlow(p.options)
  const [job] = await listJobs(p.state)
  assert.equal(job.target.effort,'high')
  const path = join(p.state,'scheduler','pending',job.id + '.json')
  const saved = JSON.parse(await readFile(path,'utf8'))
  await writeJson(path,{...saved,target:{...saved.target,effort:'low'}})
  await p.tick()
  assert.equal(p.dispatched.length,0)
})

test('an unsupported effort or provider stops a flow before anything is reserved', async t => {
  const p = await project(t)
  for (const [config,message] of [[{routing:{effort:'max'}},/routing\.effort/],
    [{roles:{dev:{agent:'developer',provider:'openai'}}},/roles\.dev\.provider/]]) {
    await writeFile(join(p.state,'workflow.json'),JSON.stringify(config))
    await assert.rejects(startFlow(p.options),message)
  }
  assert.deepEqual(await listJobs(p.state),[])
  assert.equal(p.dagu.starts.length,0)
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

for (const ended of [true,false]) {
  test('a process gone after the receipt read '+(ended ? 'with a successful exit advances' : 'without an exit blocks'),async t => {
    const p = await invocation(t)
    await writeFile(p.log,p.line('START'))
    // The stage ends, or dies, between the receipt read and the process check.
    await advanceFlows(p.state,undefined,{identity:async () => {
      if (ended) await appendFile(p.log,p.line('END exit=0'))
      return null
    }})
    const view = await p.view()
    assert.equal(view.step,ended ? 2 : 1)
    assert.equal(view.status,ended ? 'queued' : 'blocked')
  })
}

test('a person\'s retry that recovers a finished stage is not held in the line for the agent slot',async t => {
  const p = await invocation(t)
  const original = p.line('START')+p.line('END exit=0')
  await writeFile(p.log,'')
  await advanceFlows(p.state)
  await writeFile(p.log,original)
  await p.bind(p.id)
  await setSwitch(p.state,true,{user:'owner'})
  await writeFile(join(p.state,'flows','other.json'),JSON.stringify({task:'other',status:'running',steps:[],timeline:[]}))
  const run = await retryFlow({state:p.state,task,attemptId:p.attemptId,source:'ui'})
  assert.deepEqual([run.status,run.step],['queued',2])
})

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

// The stage logs its end and exits right after Crew reads a log that still shows it running.
for (const [end,status,step] of [['END exit=0','queued',2],['FAIL exit=1','blocked',1],[null,'blocked',1]]) {
  test('a process that ends after the log read, with '+(end ?? 'no exit'),async t => {
    const p = await invocation(t)
    await p.bind(p.id)
    await writeFile(p.log,p.line('START'))
    let ended = false
    await advanceFlows(p.state,undefined,{identity:async () => {
      ended = true
      if (end) await appendFile(p.log,p.line(end))
      return null
    }})
    assert.ok(ended)
    const run = await p.view()
    assert.deepEqual([run.status,run.step],[status,step])
    if (status === 'blocked') assert.equal(run.reason,'No verified successful stage exit')
  })
}

test('a pid that exists but cannot be identified is checked again, not blocked',async t => {
  const p = await invocation(t)
  await writeFile(p.log,p.line('START'))
  const kill = process.kill
  // The fixture pid has no process, so ps finds nothing; signal 0 says it exists, as when ps itself fails.
  const mock = t.mock.method(process,'kill',(pid,signal) => signal === 0 || kill(pid,signal))
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'running')
  mock.mock.restore()
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'blocked')
})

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

const waitRequest = {repo:'example/repo',pr:42,sha:'a'.repeat(40),check:'Tests',minutes:1}
const waitOutput = 'CI is running.\nCREW_WAIT_CI: '+JSON.stringify(waitRequest)+'\nCREW_RESULT: WAIT_CI\n'

async function waitingForCi(t,{strict = false,launchedFor,steps = [{...dev,model:'haiku'},review]} = {}) {
  const p = await project(t,steps)
  const workspace = p.options.workspace
  const path = process.env.PATH
  process.env.PATH = workspace + ':' + path
  t.after(() => { process.env.PATH = path })
  await writeFile(join(workspace,'gh'),`#!${process.execPath}
const {readFileSync} = require('node:fs')
if (process.argv[2] === 'api') { console.log('{"total_count":0,"check_runs":[]}'); process.exit(0) }
const args = process.argv.slice(2)
if (args.slice(0,5).join(' ') !== 'pr view 42 --repo example/repo') process.exit(2)
console.log(readFileSync(__dirname+'/pull.json','utf8'))
`,{mode:0o700})
  const remote = ({state = 'OPEN',headRefOid = waitRequest.sha,conclusion = 'SUCCESS',status = 'COMPLETED'} = {}) =>
    writeFile(join(workspace,'pull.json'),JSON.stringify({state,headRefOid,
      statusCheckRollup:[{name:waitRequest.check,status,conclusion}]}))
  if (strict) await writeFile(join(p.state,'workflow.json'),JSON.stringify({flowPolicy:{strict:true,
    requiredEvidence:{dev:['commit','tests']}}}))
  await startFlow(p.options)
  await p.tick(() => waitOutput)
  await advanceFlows(p.state)
  const initial = await p.view()
  assert.equal(initial.status,'waiting-ci')
  assert.equal(initial.canRetry,false)
  assert.equal(initial.ciWait.check,waitRequest.check)
  assert.equal(initial.dagu.stepId,'stage_1')
  assert.equal(p.dagu.mutations.length,0)
  assert.equal((await taskView(p.state,[task])).taskStatuses[task],dev.status)
  await assert.rejects(p.retry(initial.attemptId),/not blocked/)
  const poll = (now = Date.now) => advanceCiWaits(p.state,{now})
  if (launchedFor) {
    const path = join(p.state,'flows',task + '.json')
    await writeFile(path,JSON.stringify({...JSON.parse(await readFile(path,'utf8')),pullRequest:launchedFor,factoryRepository:'example/repo'}))
  }
  return {...p,initial,remote,poll}
}

test('a green named CI check resumes the same stage and native conversation only once',async t => {
  const p = await waitingForCi(t,{strict:true})
  await p.remote({status:'IN_PROGRESS'})
  await p.poll()
  const pending = await p.view()
  assert.equal(pending.status,'waiting-ci')
  assert.ok(pending.ciWait.nextCheckMs > p.initial.ciWait.nextCheckMs)
  // A tick while it waits reads no other flow: an unreadable finished one would be reported.
  const unrelated = join(p.state,'flows','finished-1.json')
  await writeFile(unrelated,'{')
  const errors = t.mock.method(console,'error',() => {})
  await p.poll()
  assert.equal(errors.mock.callCount(),0)
  errors.mock.restore()
  await rm(unrelated)
  await p.remote()
  await Promise.all(Array.from({length:3},() => p.poll(() => pending.ciWait.nextCheckMs)))
  const resume = await p.view()
  assert.equal(resume.status,'queued')
  assert.notEqual(resume.attemptId,p.initial.attemptId)
  assert.equal(resume.sessionId,p.initial.sessionId)
  assert.deepEqual(resume.dagu,p.initial.dagu)
  assert.equal(p.dagu.mutations.length,0)
  assert.equal((await taskView(p.state,[task])).taskStatuses[task],dev.status)
  await p.tick(() => devOK+'\n')
  assert.equal(p.dispatched[1].target.kind,'claude-session')
  assert.deepEqual(p.dispatched.slice(0,2).map(job => job.target.model),['haiku','haiku'])
  assert.match(p.dispatched[1].prompt,/"status":"passed"/)
  assert.deepEqual(p.dispatched[1].ciResume,{sessionId:resume.sessionId,previousJobId:p.initial.attemptId})
  await advanceFlows(p.state)
  assert.equal((await p.view()).step,2)
  assert.equal(p.dagu.mutations.length,1)
})

test('a saved CI result survives Dagu downtime and queue contention',async t => {
  const p = await waitingForCi(t)
  await p.remote()
  p.dagu.offline = true
  await p.poll()
  const recorded = await p.view()
  assert.equal(recorded.status,'waiting-ci')
  assert.equal(recorded.timeline.at(-1).reason,'passed')
  assert.equal(recorded.attemptId,p.initial.attemptId)
  p.dagu.offline = false
  const fillers = Array.from({length:maxPendingJobs},(_,i) => join(p.state,'scheduler','pending','padding-'+i+'.json'))
  await Promise.all(fillers.map(path => writeFile(path,'{}')))
  await p.poll()
  assert.equal((await p.view()).attemptId,p.initial.attemptId)
  assert.equal(p.dagu.mutations.length,0)
  await Promise.all(fillers.map(path => rm(path)))
  await Promise.all([p.poll(),p.poll()])
  const resumed = await p.view()
  assert.equal(resumed.status,'queued')
  assert.equal(resumed.sessionId,p.initial.sessionId)
  assert.notEqual(resumed.attemptId,p.initial.attemptId)
  assert.deepEqual(resumed.dagu,p.initial.dagu)
  assert.equal(resumed.timeline.filter(event => event.event === 'ci-result').length,1)
})

// The stage that waited for CI ran again and returned OK. Crew has not told Dagu yet.
async function passedCi(t,options) {
  const p = await waitingForCi(t,options)
  await p.remote()
  await p.poll()
  assert.equal((await p.view()).status,'queued')
  const [{dagRunId:first}] = p.dagu.starts
  return {...p,first}
}
const reconciled = run => run.timeline.filter(event => event.event === 'dagu-reconciled')
const lose = p => { p.dagu.hidden = id => id === p.first }
// Dagu starts to disagree while the resumed stage works, after Crew checked the checkpoint to launch it.
const finishDev = (p,fault) => p.tick(() => { fault(p); return 'Done\nCREW_RESULT: OK\n' })

const disagreements = {
  'the run is gone':['Dagu no longer has the run',lose],
  'Dagu is at another checkpoint':['Dagu advanced outside the pending workflow intent',p => {
    p.dagu.inspect = details => details.dagRunId !== p.first ? details : {...details,statusLabel:'succeeded',
      nodes:details.nodes.map(node => ({...node,statusLabel:'succeeded'}))}
  }],
  'Dagu refuses the completion':['Dagu refused the workflow request',p => { p.dagu.refusals = 1 }],
}
for (const [fault,[cause,disagree]] of Object.entries(disagreements)) {
  test('a flow with a passed CI wait goes on when '+fault,async t => {
    const p = await passedCi(t)
    await finishDev(p,disagree)
    await advanceFlows(p.state)
    await p.tick()
    await advanceFlows(p.state)
    const run = await p.view()
    assert.equal(run.status,'completed')
    assert.deepEqual(p.dispatched.filter(job => job.flow).map(job => job.target.agent),['developer','developer','reviewer'])
    assert.equal(p.dagu.starts.length,2)
    assert.notEqual(run.dagu.runId,p.first)
    const [event,...others] = reconciled(run)
    assert.deepEqual([event.reason,event.replaced.runId,others.length],[cause,p.first,0])
  })
}

test('a lost run at the last stage is replaced and ends before Crew reports the flow completed',async t => {
  const p = await passedCi(t,{steps:[dev]})
  await finishDev(p,lose)
  await advanceFlows(p.state)
  const run = await p.view()
  assert.deepEqual([run.status,run.dagu.status],['completed','succeeded'])
  assert.equal(reconciled(run).length,1)
  assert.deepEqual(p.dagu.mutations.map(({verb,nodeId}) => [verb,nodeId]),[['complete','stage_1']])
})

// Real Dagu can keep the replacement queued past one pass and open its next checkpoint in the middle of a later one.
for (const [stage,options,expected] of [['a middle stage',undefined,['queued',2,1]],
  ['the last stage',{steps:[dev]},['completed',1,0]]]) {
  for (const [late,lostResponse] of [[1,false],[2,false],[3,false],[2,true]]) {
    const after = (lostResponse ? 'a lost response and ' : '')+late+' reads'
    test('a replacement that moves on after '+after+' at '+stage+' is not opened again',async t => {
      const p = await passedCi(t,options)
      await finishDev(p,() => { lose(p); p.dagu.queueCompletions = true; p.dagu.loseMutationResponse = lostResponse })
      await advanceFlows(p.state)
      assert.equal((await p.view()).status,'advancing')
      let reads = 0
      p.dagu.inspect = details => {
        if (++reads <= late) return details
        const open = details.nodes.findIndex(node => node.statusLabel !== 'succeeded')
        return {...details,statusLabel:open < 0 ? 'succeeded' : 'waiting',
          nodes:details.nodes.map((node,index) => index === open ? {...node,statusLabel:'waiting'} : node)}
      }
      await advanceFlows(p.state)
      await advanceFlows(p.state)
      const run = await p.view()
      const pending = (await listJobs(p.state)).filter(job => job.status === 'pending')
      assert.deepEqual([run.status,run.step,pending.length],expected,run.reason)
      assert.equal(p.dagu.starts.length,2)
      assert.equal(reconciled(run).length,1)
      assert.deepEqual(p.dagu.mutations.map(({verb,nodeId}) => [verb,nodeId]),[['complete','stage_1']])
    })
  }
}

for (const lost of ['loseStartResponse','loseMutationResponse']) {
  test('a replacement survives'+lost+' with one new run and one next job',async t => {
    const p = await passedCi(t)
    await finishDev(p,() => { lose(p); p.dagu[lost] = true })
    await advanceFlows(p.state)
    await advanceFlows(p.state)
    const run = await p.view()
    assert.deepEqual([run.status,run.step],['queued',2])
    assert.equal(p.dagu.starts.length,2)
    assert.equal(reconciled(run).length,1)
    assert.equal((await listJobs(p.state)).filter(job => job.status === 'pending').length,1)
  })
}

test('a run lost while the passed CI result waits is replaced and the stage resumes once',async t => {
  const p = await waitingForCi(t)
  p.first = p.dagu.starts[0].dagRunId
  lose(p)
  await p.remote()
  await p.poll()
  assert.equal((await p.view()).status,'waiting-ci')
  await p.poll()
  const run = await p.view()
  assert.equal(run.status,'queued')
  assert.equal(run.sessionId,p.initial.sessionId)
  assert.notEqual(run.dagu.runId,p.first)
  assert.equal(reconciled(run).length,1)
  assert.equal(p.dagu.starts.length,2)
  // Confirmed, so losing the new run is not hidden.
  p.dagu.hidden = () => true
  await p.tick()
  assert.equal(p.dispatched.length,1)
  await advanceFlows(p.state)
  await blockedByDagu(p,'Dagu no longer has the run')
})

for (const [fault,pull] of [['changed head',{headRefOid:'b'.repeat(40)}],['red CI',{conclusion:'FAILURE'}],
  ['closed pull request',{state:'CLOSED'}]]) {
  test('a lost run stays blocked with a '+fault,async t => {
    const p = await passedCi(t)
    await finishDev(p,lose)
    await p.remote(pull)
    await advanceFlows(p.state)
    await blockedByDagu(p,'Dagu no longer has the run')
    assert.equal(p.dagu.starts.length,1)
  })
}

test('a second conflict in the same attempt blocks',async t => {
  const p = await passedCi(t)
  // The old run and then its replacement are in a state Crew cannot act on.
  await finishDev(p,() => { p.dagu.inspect = details => ({...details,statusLabel:'failed'}) })
  await advanceFlows(p.state)
  await blockedByDagu(p,'Dagu run is no longer actionable')
  assert.equal(p.dagu.starts.length,2)
  assert.equal(reconciled(await p.view()).length,1)
})

test('a lost run waits while GitHub cannot be read, and a push-back is never reconciled',async t => {
  const p = await passedCi(t)
  await finishDev(p,lose)
  await rm(join(p.options.workspace,'pull.json'))
  await advanceFlows(p.state)
  const waiting = await p.view()
  assert.deepEqual([waiting.status,waiting.reason],['advancing','GitHub could not be read. Workflow reconciliation will retry.'])
  await p.remote()
  await advanceFlows(p.state)
  assert.equal((await p.view()).step,2)
  p.dagu.hidden = () => true
  await p.tick('REJECTED')
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'blocked')
  assert.equal(reconciled(await p.view()).length,1)
})

for (const outcome of ['failed','timeout']) test('CI '+outcome+' resumes without mutating the waiting checkpoint',async t => {
  const p = await waitingForCi(t)
  if (outcome === 'failed') await p.remote({conclusion:'FAILURE'})
  await p.poll(outcome === 'timeout' ? () => p.initial.ciWait.deadlineMs : undefined)
  assert.equal((await p.view()).timeline.at(-2).reason,outcome)
  await p.tick('BLOCKED')
  assert.match(p.dispatched[1].prompt,new RegExp('"status":"'+outcome+'"'))
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'blocked')
  assert.equal((await p.view()).reason,'CREW_RESULT: BLOCKED')
  assert.equal(p.dagu.mutations.length,0)
})

for (const fault of ['stale head','closed pull request','head changed after queue']) test('CI resume refuses '+fault,async t => {
  const p = await waitingForCi(t)
  if (fault === 'head changed after queue') {
    await p.remote()
    await p.poll()
    assert.equal((await p.view()).status,'queued')
  }
  if (fault === 'closed pull request') await p.remote({state:'CLOSED'})
  else await p.remote({headRefOid:'b'.repeat(40)})
  await p.poll()
  await p.tick()
  await advanceFlows(p.state)
  const blocked = await p.view()
  assert.equal(blocked.status,'blocked')
  assert.match(blocked.reason,/head changed|pull request closed/)
  assert.equal(blocked.canRetry,false)
  assert.equal(p.dispatched.length,1)
  assert.equal(p.dagu.mutations.length,0)
})

for (const [fault,options] of [['old output',{output:false}],['old events',{events:false}],['second wait',{}]]) {
  test('CI continuation cannot be completed using '+fault,async t => {
    const p = await waitingForCi(t)
    await p.remote()
    await p.poll()
    await p.tick(() => waitOutput,0,undefined,options)
    assert.equal(p.dispatched.length,2)
    await advanceFlows(p.state)
    const blocked = await p.view()
    assert.equal(blocked.status,'blocked')
    assert.equal(blocked.canRetry,fault !== 'old events')
    assert.equal(p.dagu.mutations.length,0)
  })
}

const waitAt = (head,change = {}) => 'CI is running.\nCREW_WAIT_CI: '+
  JSON.stringify({...waitRequest,sha:head.repeat(40),...change})+'\nCREW_RESULT: WAIT_CI\n'
// Ends the current wait with a check result, then lets the resumed attempt answer.
async function resumedCi(p,head,answer,conclusion = 'FAILURE') {
  await p.remote({headRefOid:head.repeat(40),conclusion})
  await p.poll()
  assert.equal((await p.view()).status,'queued')
  await p.tick(() => answer)
  await advanceFlows(p.state)
  return p.view()
}

test('a failed check allows a wait on the new head in the same conversation',async t => {
  const p = await waitingForCi(t)
  const again = await resumedCi(p,'a',waitAt('b'))
  assert.equal(again.status,'waiting-ci')
  assert.equal(again.ciWait.sha,'b'.repeat(40))
  assert.match(p.dispatched[1].prompt,/2 more CI waits/)
  const done = await resumedCi(p,'b','Done\nCREW_RESULT: OK\n','SUCCESS')
  assert.equal(done.step,2)
  assert.equal(done.timeline.filter(event => event.event === 'ci-result').length,2)
  assert.match(p.dispatched[2].prompt,/No further CI wait is available/)
  assert.equal(p.dispatched[2].nativeId,p.initial.sessionId)
  assert.deepEqual(p.dispatched[2].ciResume,{sessionId:p.initial.sessionId,previousJobId:again.timeline
    .findLast(event => event.event === 'waiting-ci').jobId})
  assert.equal(p.dagu.mutations.length,1)
})

for (const [name,heads] of [['the same head',['a']],['an earlier head',['b','a']]])
  test('CI is not waited on again for '+name,async t => {
    const p = await waitingForCi(t)
    let waited = 'a', run
    for (const head of heads) {
      run = await resumedCi(p,waited,waitAt(head))
      waited = head
    }
    assert.equal(run.status,'blocked')
    assert.equal(run.reason,'CI was already waited on for this commit')
    assert.equal(run.canRetry,true)
    assert.equal(p.dagu.mutations.length,0)
  })

test('a conversation waits on CI three times at most',async t => {
  const p = await waitingForCi(t)
  await resumedCi(p,'a',waitAt('b'))
  assert.equal((await resumedCi(p,'b',waitAt('c'))).status,'waiting-ci')
  const blocked = await resumedCi(p,'c',waitAt('d'))
  assert.match(p.dispatched[3].prompt,/No further CI wait is available/)
  assert.equal(blocked.status,'blocked')
  assert.equal(blocked.reason,'CI wait limit reached')
  assert.equal(blocked.canRetry,true)
})

test('a retry after a refused wait continues on the pull request and can wait again',async t => {
  const p = await waitingForCi(t)
  const blocked = await resumedCi(p,'a',waitAt('a'))
  await p.retry(blocked.attemptId)
  await p.tick(() => waitAt('c'))
  await advanceFlows(p.state)
  const {target,prompt} = p.dispatched.at(-1)
  assert.equal(target.kind,'new-session')
  assert.ok(prompt.includes('example/repo#42'))
  assert.ok(prompt.includes('a'.repeat(40)))
  const waiting = await p.view()
  assert.equal(waiting.status,'waiting-ci')
  assert.equal(waiting.step,1)
  assert.notEqual(waiting.sessionId,p.initial.sessionId)
})

test('another wait needs a failed check and the same pull request',async t => {
  for (const [conclusion,change,reason] of [
    ['SUCCESS',{},'Another CI wait needs a failed check'],
    ['FAILURE',{pr:43},'Another CI wait must be for the same pull request'],
    ['FAILURE',{repo:'example/other'},'Another CI wait must be for the same pull request'],
  ]) {
    const p = await waitingForCi(t)
    const blocked = await resumedCi(p,'a',waitAt('b',change),conclusion)
    assert.equal(blocked.reason,reason)
    assert.equal(blocked.canRetry,true)
    // The retry is sent to the pull request that holds the work, not to the refused one.
    await p.retry(blocked.attemptId)
    await p.tick()
    assert.ok(p.dispatched.at(-1).prompt.includes('Continue on the existing pull request example/repo#42.'))
  }
  const p = await waitingForCi(t)
  await p.remote({status:'IN_PROGRESS'})
  await p.poll(() => p.initial.ciWait.deadlineMs + 1)
  await p.tick(() => waitAt('b'))
  await advanceFlows(p.state)
  assert.equal((await p.view()).reason,'Another CI wait needs a failed check')
})

for (const [fault,text,exit] of [
  ['mixed approval','CREW_APPROVAL_REQUEST: {}\n'+waitOutput,0],
  ['mixed evidence',devRecord+'\n'+waitOutput,0],
  ['missing successful exit',waitOutput,1],
]) test('a CI wait refuses '+fault,async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick(() => text,exit)
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'blocked')
  assert.equal((await p.view()).canRetry,false)
  assert.equal(p.dagu.mutations.length,0)
})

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

test('an unavailable engine cannot create a first Crew job', async t => {
  const p = await project(t,[dev,review])
  p.dagu.offline = true
  await startFlow(p.options)
  await p.tick()
  assert.deepEqual(await listJobs(p.state),[])
  assert.deepEqual(p.dispatched,[])
  const file = join(p.state,'flows',task+'.json')
  const {dagu:{runId}} = JSON.parse(await readFile(file,'utf8'))
  p.dagu.offline = false
  await p.tick()
  assert.deepEqual(p.dagu.starts.map(item => item.dagRunId),[runId])
  assert.equal(p.dispatched.length,1)
})

test('an enabled scheduler starts Dagu on demand and drains its own service', async t => {
  const p = await project(t)
  const events = []
  const start = () => startScheduler({
    state:p.state, now:() => 0, dispatch:assert.fail,
    dagu:{ensure:() => { events.push('ensure'); p.dagu.offline = false },stop:() => events.push('stop')},
  })
  await start().stop()
  assert.deepEqual(events,['stop'],'a saved template does not need a server')
  p.dagu.offline = true
  const reserved = await startFlow(p.options)
  assert.equal(reserved.status,'starting')
  await start().stop()
  assert.deepEqual(events,['stop','ensure','stop'])
  const queued = await p.view()
  assert.equal(queued.status,'queued')
  assert.equal(queued.dagu.runId,reserved.dagu.runId)
  await p.tick()
  await p.tick()
  assert.equal((await p.view()).status,'completed')
  await start().stop()
  assert.deepEqual(events,['stop','ensure','stop','stop'])
})

test('a slow scan never has a second one beside it', async t => {
  const p = await project(t)
  p.dagu.offline = true
  await startFlow(p.options)
  let calls = 0, active = 0, most = 0, release
  const held = new Promise(done => { release = done })
  const scheduler = startScheduler({
    state:p.state, intervalMs:10, now:() => 0, dispatch:assert.fail,
    dagu:{ensure:async () => {
      calls++
      most = Math.max(most,++active)
      await held
      p.dagu.offline = false
      active--
    },stop:() => {}},
  })
  // Stop before any cleanup hook: hooks run in order, so the workspace removal
  // would race a scan, and its failure would skip the hooks that restore mocks.
  try {
    for (let waited = 0; !calls && waited < 15000; waited += 10) await delay(10)
    await delay(100)
    assert.equal(scheduler.tick(),scheduler.tick(),'a tick during a scan returns the pass in flight')
    assert.deepEqual([calls,most],[1,1])
    release()
    for (let waited = 0; calls < 2 && waited < 15000; waited += 10) await delay(10)
    assert.ok(calls >= 2,'a later tick scans again')
    assert.equal(most,1)
  } finally {
    release()
    await scheduler.stop()
  }
})

test('a Dagu outage longer than the capacity deadline preserves the queued attempt', async t => {
  const p = await project(t)
  const queued = await startFlow(p.options)
  const launched = []
  const pass = time => runDue({state:p.state,now:() => time,identity:async () => ({started:'fixture'}),
    dispatch:async job => { launched.push(job.id); return {session:task,sessionId:job.nativeId,pid:50000} }})
  const start = Date.now()+1000
  const afterWeekend = start+72*3600000
  p.dagu.offline = true
  await pass(start)
  await pass(afterWeekend)
  assert.deepEqual(launched,[])
  assert.equal((await listJobs(p.state))[0].status,'pending')
  assert.match((await p.view()).reason,/Dagu is unavailable/)
  p.dagu.offline = false
  await pass(afterWeekend+60000)
  assert.deepEqual(launched,[queued.attemptId])
  assert.equal((await p.view()).reason,'')
  assert.equal(p.dagu.starts.length,1)
})

test('a start committed by Dagu before a lost response resumes the same run exactly once', async t => {
  const p = await project(t)
  p.dagu.loseStartResponse = true
  const reserved = await startFlow(p.options)
  assert.equal(reserved.status,'starting')
  assert.equal(reserved.dagu.pending,'start')
  assert.deepEqual(await listJobs(p.state),[])
  await raceRecovery(p)
  assert.deepEqual(p.dagu.starts.map(item => item.dagRunId),[reserved.dagu.runId])
  assert.equal(p.dispatched.length,1)
})

test('queue pressure after a verified receipt cannot rerun the preceding stage', async t => {
  const p = await project(t,[dev,review])
  await startFlow(p.options)
  await p.tick()
  const pending = join(p.state,'scheduler','pending')
  const fillers = Array.from({length:maxPendingJobs},(_,i) => join(pending,'padding-'+i+'.json'))
  await Promise.all(fillers.map(path => writeFile(path,'{}')))
  await advanceFlows(p.state)
  const waiting = await p.view()
  assert.equal(waiting.status,'advancing')
  assert.equal(waiting.dagu.pending,'complete')
  assert.match(waiting.reason,/queue is full/)
  await Promise.all(fillers.map(path => rm(path)))
  await p.tick()
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
  assert.equal(p.dagu.mutations.length,1)
  assert.equal((await p.view()).dagu.runId,waiting.dagu.runId)
})

for (const fault of ['offline','wrong run','wrong graph','wrong checkpoint']) test('a queued flow fails closed with '+fault, async t => {
  const p = await project(t,[dev,review])
  await startFlow(p.options)
  if (fault === 'offline') p.dagu.offline = true
  if (fault === 'wrong run') p.dagu.inspect = run => ({...run,dagRunId:'unrelated-run'})
  if (fault === 'wrong graph') p.dagu.inspect = run => {
    run.nodes[1].step.depends = []
    return run
  }
  if (fault === 'wrong checkpoint') p.dagu.inspect = run => {
    run.nodes[0].statusLabel = 'succeeded'
    run.nodes[1].statusLabel = 'waiting'
    return run
  }
  await p.tick()
  assert.deepEqual(p.dispatched,[])
  assert.deepEqual(p.dagu.mutations,[])
  const jobs = await listJobs(p.state)
  assert.ok(jobs.every(job => job.target.agent === 'developer'))
  assert.notEqual((await p.view()).status,'completed')
})

function completionResponse(interrupted) {
  const prefix = '{"dagName":'
  const headers = {'Content-Type':'application/json'}
  if (!interrupted) return new Response(prefix,{headers})
  let sentPrefix = false
  return new Response(new ReadableStream({
    pull(controller) {
      if (sentPrefix) {
        const cause = Object.assign(Error('socket closed'),{code:'UND_ERR_SOCKET'})
        controller.error(new TypeError('terminated',{cause}))
      } else {
        controller.enqueue(new TextEncoder().encode(prefix))
        sentPrefix = true
      }
    },
  }),{headers})
}

for (const interrupted of [true,false]) {
  test(interrupted ? 'a cut Dagu completion response recovers and launches one successor' :
    'fully received invalid Dagu JSON blocks without launching a successor', async t => {
    const p = await project(t,[dev,review])
    const {state,dispatched,dagu:engine,tick} = p
    const fixtureFetch = globalThis.fetch
    let altered = false
    globalThis.fetch = async (input,init) => {
      const response = await fixtureFetch(input,init)
      if (altered || !new URL(input).pathname.endsWith('/complete')) return response
      assert.equal(response.status,200)
      altered = true
      await response.body.cancel()
      return completionResponse(interrupted)
    }
    await startFlow(p.options)
    await tick()
    await advanceFlows(state)
    assert.equal(altered,true)
    assert.equal(dispatched.length,1)
    const original = {verb:'complete',nodeId:'stage_1',receipt:dispatched[0].id,iteration:0}
    assert.deepEqual(engine.mutations,[original])
    assert.equal((await p.view()).status,interrupted ? 'advancing' : 'blocked')

    await raceRecovery(p)
    assert.deepEqual(dispatched.map(job => job.target.agent),interrupted ? ['developer','reviewer'] : ['developer'])
    assert.equal((await listJobs(state)).filter(job => job.target.agent === 'reviewer').length,Number(interrupted))
    assert.deepEqual(engine.mutations.filter(mutation => mutation.nodeId === original.nodeId),[original])
  })
}

test('a lost completion response recovers the same transition and publishes one next job', async t => {
  const p = await project(t,[dev,review])
  await startFlow(p.options)
  await p.tick()
  assert.equal(p.dispatched.length,1)
  assert.deepEqual(p.dagu.mutations,[],'a provider exit cannot complete its Dagu checkpoint')
  p.dagu.loseMutationResponse = true
  await advanceFlows(p.state)
  assert.deepEqual(p.dagu.mutations,[{
    verb:'complete',nodeId:'stage_1',receipt:p.dispatched[0].id,iteration:0,
  }])
  await raceRecovery(p)
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
  assert.equal((await listJobs(p.state)).filter(job => job.target.agent === 'reviewer').length,1)
  await p.tick()
  assert.equal((await p.view()).status,'completed')
  assert.deepEqual(p.dagu.mutations.map(item => item.nodeId),['stage_1','stage_2'])
  assert.equal(p.dagu.starts.length,1)
})

test('Crew cannot publish success while the engine has not verified DAG completion', async t => {
  const p = await project(t,[dev],['token-saver'])
  await startFlow(p.options)
  await p.tick()
  p.dagu.inspect = run => run.statusLabel === 'succeeded' ? {...run,statusLabel:'running'} : run
  await advanceFlows(p.state)
  assert.notEqual((await p.view()).status,'completed')
  assert.equal((await listJobs(p.state)).length,1)
  assert.equal(p.dagu.mutations.length,1)
  p.dagu.inspect = run => run
  await p.tick()
  assert.equal((await p.view()).status,'completed')
  assert.equal(p.dagu.mutations.length,1)
})

test('pre-Dagu records keep their existing queue and do not require an engine', async t => {
  const p = await project(t,[dev,review])
  await startFlow(p.options)
  const file = join(p.state,'flows',task+'.json')
  const {engine,dagu,...legacy} = JSON.parse(await readFile(file,'utf8'))
  assert.equal(engine,'dagu')
  assert.ok(dagu.runId)
  await writeFile(file,JSON.stringify(legacy))
  p.dagu.offline = true
  await p.tick()
  await p.tick()
  await p.tick()
  const done = await p.view()
  assert.equal(done.status,'completed')
  assert.equal(done.dagu,undefined)
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
  assert.deepEqual(p.dagu.mutations,[])
})

test('a lost native push-back response cannot release the same return twice', async t => {
  const p = await project(t,[dev,{...review,onRejected:'dev'}])
  await startFlow(p.options)
  await p.tick()
  await p.tick('REJECTED')
  p.dagu.loseMutationResponse = true
  await advanceFlows(p.state)
  const pushes = () => p.dagu.mutations.filter(({verb}) => verb === 'push-back')
  assert.deepEqual(pushes(),[{verb:'push-back',nodeId:'stage_2',receipt:p.dispatched[1].id,iteration:0}])
  await raceRecovery(p)
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer','developer'])
  assert.equal(pushes().length,1)
  assert.equal((await p.view()).timeline.filter(event => event.event === 'returned').length,1)
  await p.tick()
  await p.tick()
  assert.equal((await p.view()).status,'completed')
  assert.equal(pushes().length,1)
})

const blockedByDagu = async (p,cause) => {
  const run = await p.view()
  assert.deepEqual([run.status,run.reason],['blocked','Dagu workflow state conflicts with Crew.'])
  assert.deepEqual([run.timeline.at(-1).event,run.timeline.at(-1).cause],['blocked',cause])
}

// Reads Dagu hides the run for: one, or every re-read but the last.
for (const reads of [1,4]) {
  test('a run hidden for '+reads+' reads after a completion reaches the next step with one mutation',async t => {
    const p = await project(t,[dev,review])
    await startFlow(p.options)
    await p.tick()
    p.dagu.missingReadsAfterMutation = reads
    await advanceFlows(p.state)
    assert.equal(p.dagu.missingReads,0)
    assert.equal((await p.view()).status,'queued')
    assert.equal((await p.view()).step,2)
    await p.tick()
    assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
    assert.deepEqual(p.dagu.mutations,[{verb:'complete',nodeId:'stage_1',receipt:p.dispatched[0].id,iteration:0}])
  })
}

test('a run hidden for one read after a push-back returns to the earlier step with one mutation',async t => {
  const p = await project(t,[dev,{...review,onRejected:'dev'}])
  await startFlow(p.options)
  await p.tick()
  await p.tick('REJECTED')
  p.dagu.missingReadsAfterMutation = 1
  await advanceFlows(p.state)
  assert.equal(p.dagu.missingReads,0)
  assert.equal((await p.view()).status,'queued')
  assert.equal((await p.view()).step,1)
  await p.tick()
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer','developer'])
  assert.deepEqual(p.dagu.mutations.filter(({verb}) => verb === 'push-back'),
    [{verb:'push-back',nodeId:'stage_2',receipt:p.dispatched[1].id,iteration:0}])
})

test('a run hidden for one read while the checkpoint is verified is still launched',async t => {
  const p = await project(t)
  await startFlow(p.options)
  p.dagu.missingReads = 1
  await p.tick()
  assert.equal(p.dagu.missingReads,0)
  assert.equal(p.dispatched.length,1)
  assert.equal((await p.view()).status,'queued')
})

test('a run Dagu keeps missing before a launch blocks the flow and launches nothing',async t => {
  const p = await project(t)
  await startFlow(p.options)
  p.dagu.missingReads = Infinity
  await p.tick()
  await advanceFlows(p.state)
  assert.deepEqual(p.dispatched,[])
  assert.deepEqual(p.dagu.mutations,[])
  await blockedByDagu(p,'Dagu no longer has the run')
})

test('a run Dagu keeps missing after a stage blocks the flow and completes nothing',async t => {
  const p = await project(t,[dev,review])
  await startFlow(p.options)
  await p.tick()
  p.dagu.missingReads = Infinity
  await advanceFlows(p.state)
  await p.tick()
  assert.equal(p.dispatched.length,1)
  assert.deepEqual(p.dagu.mutations,[])
  assert.equal(p.dagu.starts.length,1)
  assert.deepEqual((await listJobs(p.state)).filter(job => job.status === 'pending'),[])
  await blockedByDagu(p,'Dagu no longer has the run')
})

test('a conflict keeps its cause and nothing Dagu answered',async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick()
  // The fixture's own hook restores the real fetch: another one here would put the simulator back after it.
  const simulated = globalThis.fetch
  globalThis.fetch = async () => Response.json({message:'private response body'},{status:403})
  await advanceFlows(p.state)
  globalThis.fetch = simulated
  await blockedByDagu(p,'Dagu refused the workflow request')
  assert.doesNotMatch(await readFile(join(p.state,'flows',task+'.json'),'utf8'),/private response body|127\.0\.0\.1|Basic /)
})

const crewCli = fileURLToPath(new URL('../crew.mjs',import.meta.url))

async function isolatedNativeDagu(cleanup, workspace) {
  const socket = createServer()
  socket.listen(0,'127.0.0.1')
  await once(socket,'listening')
  const {port} = socket.address()
  await new Promise((resolve,reject) => socket.close(error => error ? reject(error) : resolve()))

  const child = spawn(process.execPath,[crewCli,'dagu','--state-root',workspace,'--port',String(port)],
    {cwd:workspace,stdio:['ignore','pipe','pipe']})
  const closed = once(child,'close')
  let output = ''
  child.stderr.setEncoding('utf8').on('data',chunk => { output += chunk })
  child.stdout.setEncoding('utf8').on('data',chunk => { output += chunk })
  cleanup.push(async () => {
    child.kill('SIGTERM')
    await closed
  })
  for (let attempt = 0; attempt < 200; attempt++) {
    if (output.includes('Dagu ready')) return
    if (child.exitCode !== null) break
    await delay(100)
  }
  assert.fail('Disposable Dagu failed to start: ' + output)
}

test('native Dagu executes one processless gate at a time, including a rewind', {
  skip:process.env.CREW_TEST_DAGU !== '1' && 'Set CREW_TEST_DAGU=1 to start an isolated local Dagu',
  timeout:60000,
}, async t => {
  const cleanup = []
  t.after(async () => { for (const stop of cleanup) await stop() })
  const p = await project(t,[dev,{...review,onRejected:'dev'}],['token-saver'],true)
  await isolatedNativeDagu(cleanup,p.options.workspace)
  await startFlow(p.options)
  for (const [result,agent] of [['OK','developer'],['REJECTED','reviewer'],['OK','developer'],['OK','reviewer']]) {
    const consumed = p.dispatched.length
    for (let wait = 0; wait < 100 && p.dispatched.length === consumed; wait++) {
      await p.tick(result)
      if (p.dispatched.length === consumed) await delay(50)
    }
    assert.equal(p.dispatched.length,consumed+1)
    assert.equal(p.dispatched.at(-1).target.agent,agent)
  }
  for (let wait = 0; wait < 100 && p.dispatched.length < 5; wait++) {
    await p.tick()
    if (p.dispatched.length < 5) await delay(50)
  }
  assert.equal((await p.view()).status,'completed')
  assert.equal((await p.view()).timeline.filter(event => event.event === 'returned').length,1)
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer','developer','reviewer','token-saver'])
  assert.equal(new Set(p.dispatched.map(job => job.nativeId)).size,5)
})

test('native Dagu: a stage with a result schema advances only with valid data', {
  skip:process.env.CREW_TEST_DAGU !== '1' && 'Set CREW_TEST_DAGU=1 to start an isolated local Dagu',
  timeout:60000,
}, async t => {
  const cleanup = []
  t.after(async () => { for (const stop of cleanup) await stop() })
  const resultSchema = {type:'object', required:['commit'], properties:{commit:{type:'string', format:'commit'}}}
  const p = await project(t,[{...dev,resultSchema},review],[],true)
  await isolatedNativeDagu(cleanup,p.options.workspace)
  await startFlow(p.options)
  const submit = async data => {
    const run = await p.view()
    return submitResult({state:p.state,ticket:task,args:{result:'OK',data},currentCaller:async () => ({kind:'claude-session',
      session:task,sessionId:run.sessionId,agent:'developer',adapter:'generic'})})
  }
  const dispatch = async () => {
    const consumed = p.dispatched.length
    for (let wait = 0; wait < 100 && p.dispatched.length === consumed; wait++) {
      await p.tick('OK')
      if (p.dispatched.length === consumed) await delay(50)
    }
    assert.equal(p.dispatched.length,consumed+1)
  }
  const blocked = async () => {
    for (let wait = 0; wait < 100 && (await p.view()).status !== 'blocked'; wait++) {
      await advanceFlows(p.state)
      await delay(50)
    }
    const run = await p.view()
    assert.equal(run.status,'blocked')
    return run
  }
  const retry = async () => retryFlow({state:p.state,task,attemptId:(await p.view()).attemptId,source:'ui'})

  await dispatch()
  assert.match((await blocked()).reason,/^Missing structured result/)
  await retry()
  await dispatch()
  await assert.rejects(submit({commit:'abc'}),/commit must be a commit/)
  assert.match((await blocked()).reason,/^Invalid structured result: commit/)
  await retry()
  await dispatch()
  await submit({commit:'a'.repeat(40)})
  await dispatch()
  assert.equal(p.dispatched.at(-1).target.agent,'reviewer')
  assert.ok(p.dispatched.at(-1).prompt.includes('a'.repeat(40)))
})

test('native Dagu: discarding a blocked flow ends its waiting run and frees the task key', {
  skip:process.env.CREW_TEST_DAGU !== '1' && 'Set CREW_TEST_DAGU=1 to start an isolated local Dagu',
  timeout:60000,
}, async t => {
  const cleanup = []
  t.after(async () => { for (const stop of cleanup) await stop() })
  const p = await project(t,[dev,review],[],true)
  await isolatedNativeDagu(cleanup,p.options.workspace)
  await startFlow(p.options)
  for (let wait = 0; wait < 100 && (await p.view()).status !== 'blocked'; wait++) {
    await p.tick('BLOCKED')
    await advanceFlows(p.state)
    await delay(50)
  }
  const blocked = await p.view()
  assert.equal(blocked.status,'blocked')
  const {dagu} = JSON.parse(await readFile(join(p.state,'flows',task+'.json'),'utf8'))
  const status = async () => {
    const {port,password} = JSON.parse(await readFile(join(p.state,'scheduler','dagu','connection.json'),'utf8'))
    const response = await fetch('http://127.0.0.1:'+port+'/api/v1/dag-runs/'+dagu.name+'/'+dagu.runId,
      {headers:{authorization:'Basic '+Buffer.from('crew:'+password).toString('base64')}})
    return response.status === 404 ? 'removed' : (await response.json()).dagRunDetails.statusLabel
  }
  assert.equal(await status(),'waiting')
  assert.equal((await discardFlow({state:p.state,task,attemptId:blocked.attemptId})).status,'discarded')
  const ended = await status()
  assert.ok(!['waiting','queued','running','not_started'].includes(ended),ended)
  assert.equal((await startFlow(p.options)).status,'queued')
})

test('a retry from an operator turn records whether a person was in it',async t => {
  const p = await project(t)
  await startFlow(p.options)
  const read = async () => JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
  for (const [extra,attended] of [[{scheduled:true},undefined],[{},true]]) {
    await p.tick('BLOCKED')
    await advanceFlows(p.state)
    const chatSession = randomUUID()
    await writeJson(join(callerDirectory(p.state),process.pid + '.json'),{kind:'operator',pid:process.pid,
      started:(await processIdentity(process.pid)).started,sessionId:chatSession,ticket:'',...extra})
    const reply = await createHandler({workspace:p.options.workspace,state:p.state,chatSession})({id:1,method:'tools/call',
      params:{name:'crew_retry_flow',arguments:{task,attemptId:(await read()).jobId,confirmed:true}}})
    assert.ok(!reply.result.isError,reply.result.content[0].text)
    const event = (await read()).timeline.findLast(event => event.event === 'retry')
    assert.deepEqual([event.source,event.attended],['operator',attended])
  }
})

const answered = (...reports) => reports.join('\n') + '\n'

test('the same verdict twice, the last one closing the output, is that verdict with the last report',async t => {
  for (const [name,output] of [
    ['two reports',answered('First report','CREW_RESULT: REJECTED','','Second report','CREW_RESULT: REJECTED')],
    ['nothing said the second time',answered('Second report','CREW_RESULT: REJECTED','','CREW_RESULT: REJECTED')],
  ]) {
    const p = await project(t,[dev,{...review,onRejected:'dev',maxReturns:1}])
    await startFlow(p.options)
    await p.tick(); await advanceFlows(p.state)
    await p.tick(() => output); await advanceFlows(p.state)
    const run = await p.view()
    assert.deepEqual([run.status === 'blocked',run.step],[false,1],name)
    await p.tick()
    assert.match(p.dispatched.at(-1).prompt,/Second report/,name)
    assert.doesNotMatch(p.dispatched.at(-1).prompt,/First report/,name)
  }
})

test('different verdicts, one that does not close the output, or none stay blocked',async t => {
  for (const [name,output] of [
    ['different',answered('Report','CREW_RESULT: OK','Again','CREW_RESULT: REJECTED')],
    ['not at the end',answered('Report','CREW_RESULT: REJECTED','Again','CREW_RESULT: REJECTED','One more thing')],
    ['an indented quote',answered('Report','  CREW_RESULT: REJECTED','CREW_RESULT: REJECTED')],
    ['none',answered('Report')],
  ]) {
    const p = await project(t,[dev,{...review,onRejected:'dev',maxReturns:1}])
    await startFlow(p.options)
    await p.tick(); await advanceFlows(p.state)
    await p.tick(() => output); await advanceFlows(p.state)
    const run = await p.view()
    assert.deepEqual([run.status,run.reason,run.step],['blocked','Missing or ambiguous result',2],name)
  }
})

const outside = 'El PR se mergeó fuera del flujo'
const noneLaunched = async (p,jobs = 1) => {
  await advanceFlows(p.state)
  assert.equal((await listJobs(p.state)).length,jobs)
}
const passedSteps = run => run.timeline.filter(e => ['succeeded','approval-authorized'].includes(e.event)).length

test('the CI wait of the pull request the flow was launched for ends the flow once it is merged',async t => {
  const p = await waitingForCi(t,{launchedFor:42})
  await p.remote({state:'MERGED'})
  // As the real Dagu does, a completed checkpoint only queues the run: it has to be taken off the queue too.
  p.dagu.queueCompletions = true
  await p.poll()
  const run = await p.view()
  assert.deepEqual([run.status,run.reason,run.mergedOutside,run.completionJobs,passedSteps(run)],['completed',outside,true,[],0])
  await noneLaunched(p)
  assert.equal(p.dagu.removed.length,1,'the Dagu run is ended, not left waiting')
})

for (const [name,options,state] of [['closed without merging',{launchedFor:42},'CLOSED'],['another pull request',{},'MERGED']])
  test('a CI wait still stops as before when the pull request is ' + name,async t => {
    const p = await waitingForCi(t,options)
    await p.remote({state})
    await p.poll()
    const run = await p.view()
    assert.deepEqual([run.status,run.reason],['blocked','CI wait stopped because the pull request closed'])
  })

test('merged while a saved CI result waits for its turn: nothing is launched',async t => {
  const p = await waitingForCi(t,{launchedFor:42})
  await p.remote()
  await advanceCiWaits(p.state,{ensureDagu:async () => { throw Error('unavailable') }})
  assert.equal((await p.view()).status,'waiting-ci')
  await p.remote({state:'MERGED'})
  await p.poll()
  const run = await p.view()
  assert.deepEqual([run.status,run.reason],['completed',outside])
  await noneLaunched(p)
})

test('a strict flow is not completed by a merge: the evidence is not made up, and nothing is launched',async t => {
  const p = await waitingForCi(t,{launchedFor:42,strict:true})
  await p.remote({state:'MERGED'})
  await p.poll()
  const run = await p.view()
  assert.equal(run.status,'blocked')
  assert.match(run.reason,/^El PR se mergeó fuera del flujo\. El proyecto pide pruebas de la etapa dev/)
  assert.equal(run.canRetry,false)
  await noneLaunched(p)
  assert.equal(await closeMergedFlow({state:p.state,task,attemptId:run.attemptId}),false)
})

test('a flow that waits for its turn is closed on request, one that waits for a person is not',async t => {
  const p = await waitingForCi(t)
  const {attemptId} = await p.view()
  const path = join(p.state,'flows',task + '.json')
  const saved = JSON.parse(await readFile(path,'utf8'))
  for (const status of ['approval','waiting-human','stopped','completed']) {
    await writeFile(path,JSON.stringify({...saved,status}))
    assert.equal(await closeMergedFlow({state:p.state,task,attemptId}),false,status)
  }
  await writeFile(path,JSON.stringify(saved))
  assert.equal(await closeMergedFlow({state:p.state,task,attemptId}),'closed')
  assert.deepEqual([(await p.view()).status,(await p.view()).reason],['completed',outside])
  await noneLaunched(p)
})

for (const verdict of ['OK','REJECTED']) test('with an agent working, the flow ends when its stage does: ' + verdict,async t => {
  const p = await project(t,[dev,{...review,onRejected:'dev'},{...dev}].slice(0,2))
  await startFlow(p.options)
  await p.tick(); await advanceFlows(p.state)
  const {attemptId} = await p.view()
  const lock = await acquireLock(p.state,task,process.pid,'session-' + task)
  assert.equal(await closeMergedFlow({state:p.state,task,attemptId}),'marked')
  assert.equal(await closeMergedFlow({state:p.state,task,attemptId}),false)
  assert.notEqual((await p.view()).status,'completed')
  await lock.release()
  await p.tick(verdict); await advanceFlows(p.state)
  const run = await p.view()
  assert.deepEqual([run.status,run.reason,run.step],['completed',outside,2])
  assert.equal(run.timeline.some(e => e.event === 'returned'),false)
  await noneLaunched(p,2)
})

test('merged after the resume job was queued: the flow ends instead of stopping',async t => {
  const p = await waitingForCi(t,{launchedFor:42})
  await p.remote()
  await p.poll()
  assert.equal((await p.view()).status,'queued')
  await p.remote({state:'MERGED'})
  await p.tick(); await advanceFlows(p.state)
  assert.deepEqual([(await p.view()).status,(await p.view()).reason],['completed',outside])
})

test('queued before launch: the job is cancelled and never runs',async t => {
  const p = await project(t)
  await startFlow(p.options)
  const {attemptId,status} = await p.view()
  assert.equal(status,'queued')
  assert.equal(await closeMergedFlow({state:p.state,task,attemptId}),'closed')
  await p.tick(); await advanceFlows(p.state)
  assert.deepEqual([(await p.view()).status,p.dispatched.length],['completed',0])
  assert.deepEqual((await listJobs(p.state)).map(job => job.status),['cancelled'])
})

// Fails `method` of fs for the paths that match, at most `limit` times.
function failingFs(t,method,matches,limit = Infinity) {
  const real = fs[method], failures = []
  t.mock.method(fs,method,async (path,...rest) => {
    if (failures.length < limit && matches(String(path))) {
      failures.push(path)
      throw Object.assign(Error('EMFILE: too many open files, ' + method + " '" + path + "'"),{code:'EMFILE'})
    }
    return real(path,...rest)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  return failures
}

function shortWaits(t,values) {
  const real = retryWaits.splice(0,Infinity,...values)
  t.after(() => retryWaits.splice(0,Infinity,...real))
}

const stored = async p => JSON.parse(await readFile(join(p.state,'flows',task+'.json'),'utf8'))
const doneJob = path => path.includes('/scheduler/done/')
const notVerified = 'Could not verify stage or transition'

for (const [method,what,matches] of [['readFile','job receipt',doneJob],
  ['open','launch record',path => path.includes('launches/')]]) {
  test('a transient error reading the '+what+' is retried and the stage advances once',async t => {
    const p = await project(t,[dev,review])
    await startFlow(p.options)
    await p.tick()
    shortWaits(t,[0])
    t.mock.method(console,'error',() => {})
    const before = await stored(p)
    const failures = failingFs(t,method,matches,1)
    await advanceFlows(p.state)
    assert.equal(failures.length,1)
    const after = await stored(p)
    assert.notEqual(after.status,'blocked')
    assert.deepEqual(after.timeline.filter(event => event.event !== 'running'),before.timeline)
    await advanceFlows(p.state)
    assert.equal((await p.view()).step,2)
    await p.tick()
    assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
    assert.equal(p.dagu.mutations.length,1)
  })
}

test('a transient error is not tried again before its wait is over',async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick()
  shortWaits(t,[60000])
  t.mock.method(console,'error',() => {})
  const failures = failingFs(t,'readFile',doneJob)
  await advanceFlows(p.state)
  await advanceFlows(p.state)
  assert.equal(failures.length,1)
  assert.notEqual((await p.view()).status,'blocked')
})

test('a transient error that stays blocks after the retries, with its cause',async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick()
  shortWaits(t,[0,0,0])
  const logged = t.mock.method(console,'error',() => {})
  const failures = failingFs(t,'readFile',doneJob)
  for (let pass = 0; pass < 3; pass++) await advanceFlows(p.state)
  assert.notEqual((await p.view()).status,'blocked')
  await advanceFlows(p.state)
  const run = await p.view()
  assert.deepEqual([run.status,run.reason],['blocked',notVerified])
  assert.match(run.timeline.at(-1).cause,/^EMFILE: too many open files/)
  assert.equal(failures.length,4)
  assert.equal(logged.mock.callCount(),4)
})

test('a permanent error blocks at once with its real cause, without local paths',async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick()
  const logged = t.mock.method(console,'error',() => {})
  const id = p.dispatched[0].id
  await writeFile(join(p.state,'scheduler','done',id+'.json'),'not json')
  await advanceFlows(p.state)
  const run = await p.view()
  assert.deepEqual([run.status,run.reason],['blocked',notVerified])
  assert.equal(run.timeline.at(-1).cause,'Invalid flow file: ./.crew/scheduler/done/'+id+'.json is not valid JSON')
  assert.match(logged.mock.calls[0].arguments[0],/is not valid JSON\n\s+at /)
})

test('a stage process that cannot be inspected is not taken for one that ended',async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.tick('OK',0,undefined,{events:false,processId:process.pid})
  // The stage has not written its exit yet.
  await appendFile(join(p.state,'live.log'),'')
  const logged = t.mock.method(console,'error',() => {})
  await advanceFlows(p.state,undefined,{identity:async () => null})
  assert.equal((await p.view()).status,'running')
  assert.match(logged.mock.calls[0].arguments[0],/Could not read the stage process/)
})
