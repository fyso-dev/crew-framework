import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {advanceFlows, flowViews, relaunchFlow, saveFlow, startFlow, stopFlow, templateVersion} from './flows.mjs'
import {writeLaunchRecord} from './operator.mjs'
import {runDue} from './scheduler.mjs'
import {taskView} from './task-status.mjs'

const task = 'sample-98'
const dev = {status:'dev', agent:'developer'}
const review = {status:'review', agent:'reviewer', onRejected:'dev', maxReturns:1, smallFixes:2}
const finding = {rule:'no-unused-vars', file:'src/app.js', fix:'Remove the unused import'}
const line = (findings = [finding]) => 'CREW_SMALL_FIX: ' + JSON.stringify(findings)
const rejected = (extra = line()) => 'One lint finding is left.\n' + extra + '\nCREW_RESULT: REJECTED\n'
const ok = 'Done.\nCREW_RESULT: OK\n'

async function project(t, steps = [dev,review], workflow) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-small-fix-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  await mockDagu(t,state)
  for (const role of ['developer','reviewer']) await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  if (workflow) await writeFile(join(state,'workflow.json'),JSON.stringify(workflow))
  const options = {workspace,state,flow:'delivery',task,prompt:'Fix the sample'}
  await saveFlow({...options,mode:'create',steps,after:[]})
  const dispatched = []
  const view = async () => (await flowViews(state))[0]
  const stored = async () => JSON.parse(await readFile(join(state,'flows',task + '.json'),'utf8'))
  const tick = async result => {
    await runDue({state,now:() => Date.now()+5000,identity:async () => ({started:'fixture'}),
      dispatch:async job => {
        dispatched.push(job)
        const {session,agent} = job.target
        const sessionId = job.nativeId, label = 'claude-' + sessionId.slice(0,8), pid = 20000 + dispatched.length
        await writeLaunchRecord(state,{sessionId,ticket:session,label,pid,agent,resume:false,flowJobId:job.id})
        const row = [new Date().toISOString(),session,'requested_by=' + agent,label].join('  ') + '  '
        const end = ' executor=process model=sonnet execution=' + randomUUID() + '\n'
        await appendFile(join(state,'live.log'),row + 'START' + end + row + 'END exit=0' + end)
        await writeFile(join(state,'operator-chat',session + '-' + sessionId + '.log'),result)
        return {session,sessionId,pid}
      }})
    await advanceFlows(state)
    return view()
  }
  // Developer and reviewer once, rejected, and the developer again: the only allowed return is used.
  const useReturn = async () => {
    await startFlow(options)
    await advanceFlows(state)
    await tick(ok)
    await tick(rejected(''))
    await tick(ok)
  }
  const status = async () => (await taskView(state,[task])).taskStatuses[task]
  return {state,options,view,stored,tick,useReturn,status,dispatched}
}

test('an exhausted return limit sends declared small findings back once, then completes',async t => {
  const p = await project(t)
  await p.useReturn()
  assert.match(p.dispatched[1].prompt,/CREW_SMALL_FIX: \[/)
  const returned = await p.tick(rejected())
  assert.equal(returned.step,1)
  assert.equal(returned.status,'queued')
  assert.equal(returned.timeline.filter(e => e.smallFix === 1).length,1)
  await p.tick(ok)
  const fix = p.dispatched.at(-1)
  assert.match(fix.prompt,/fix only these findings, change nothing else/)
  assert.match(fix.prompt,/Remove the unused import/)
  assert.doesNotMatch(fix.prompt,/CREW_SMALL_FIX:/,'the declaration is not part of the handoff')
  const completed = await p.tick(ok)
  assert.match(p.dispatched.at(-1).prompt,/Reject if the change goes beyond them/)
  assert.doesNotMatch(p.dispatched.at(-1).prompt,/CREW_SMALL_FIX:/)
  assert.equal(completed.status,'completed',completed.reason)
  assert.equal((await p.stored()).smallFix,undefined)
})

const strictFree = limit => ({transitions:{unset:['dev'],dev:['review','blocked'],review:['dev','blocked'],blocked:['dev']},
  retry:{from:['review'],to:'dev',escalate:'blocked',...limit}})

for (const [name,limit] of [
  ['both the flow and the project limit',{limit:2,globalFlowLimit:true}],
  ['a project limit the flow does not count',{limit:2}],
]) test('the round passes ' + name,async t => {
  const p = await project(t,[dev,{...review,maxReturns:name.startsWith('both') ? 1 : 3}],strictFree(limit))
  await p.useReturn()
  const returned = await p.tick(rejected())
  assert.equal(returned.status,'queued',returned.reason)
  assert.equal(returned.step,1)
  assert.equal(await p.status(),'dev')
  await p.tick(ok)
  assert.equal((await p.tick(ok)).status,'completed')
})

test('a second rejection after the round stops at the return limit',async t => {
  const p = await project(t)
  await p.useReturn()
  await p.tick(rejected())
  await p.tick(ok)
  const stopped = await p.tick(rejected())
  assert.equal(stopped.status,'blocked')
  assert.equal(stopped.reason,'Return limit reached')
  assert.equal(stopped.timeline.filter(e => e.smallFix).length,1)
})

for (const [name,output,step = review] of [
  ['a stage without smallFixes',rejected(),{status:'review',agent:'reviewer',onRejected:'dev'}],
  ['no line',rejected('')],
  ['too many findings',rejected(line([finding,finding,finding]))],
  ['bad JSON',rejected('CREW_SMALL_FIX: [{')],
  ['an extra field',rejected(line([{...finding,severity:'low'}]))],
  ['a repeated line',rejected(line() + '\n' + line())],
  ['a line away from the result',rejected(line() + '\nAlso a failing test.')],
]) test('no extra round for ' + name,async t => {
  const p = await project(t,[dev,step])
  await p.useReturn()
  const stopped = await p.tick(output)
  assert.equal(stopped.status,'blocked')
  assert.equal(stopped.reason,'Return limit reached')
  assert.equal((await p.stored()).smallFix,undefined)
})

test('below the limit the line is a normal return and keeps the round',async t => {
  const p = await project(t,[dev,{...review,maxReturns:2}])
  await p.useReturn()
  // useReturn took the first return without a line. This second one is still within the limit.
  const second = await p.tick(rejected())
  assert.equal(second.step,1)
  assert.equal(second.timeline.filter(e => e.smallFix).length,0)
  await p.tick(ok)
  const last = await p.tick(rejected())
  assert.equal(last.step,1)
  assert.equal(last.timeline.filter(e => e.smallFix).length,1)
})

test('a relaunch clears the findings and allows one new round',async t => {
  const p = await project(t)
  await p.useReturn()
  await p.tick(rejected())
  const {runId} = await p.view()
  await stopFlow({state:p.state,task,runId,source:'ui'})
  await relaunchFlow({state:p.state,task,runId,instruction:'Start again',source:'ui'})
  assert.equal((await p.stored()).smallFix,undefined)
  await advanceFlows(p.state)
  await p.tick(ok)
  await p.tick(rejected(''))
  await p.tick(ok)
  const again = await p.tick(rejected())
  assert.equal(again.step,1,again.reason)
  assert.equal((await p.stored()).smallFix.findings.length,1)
})

test('smallFixes is validated and a template without it keeps its digest',async t => {
  const p = await project(t)
  for (const steps of [[dev,{...review,smallFixes:0}],[dev,{...review,smallFixes:6}],[{...dev,smallFixes:1},review]])
    await assert.rejects(saveFlow({...p.options,mode:'update',steps}),/Invalid flow definition/)
  const {smallFixes,...plain} = review
  assert.notEqual(templateVersion([dev,review]),templateVersion([dev,plain]))
  assert.equal(templateVersion([dev,plain]),templateVersion([dev,{...plain,smallFixes:undefined}]))
})
