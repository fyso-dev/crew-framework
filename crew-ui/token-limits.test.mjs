import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {step} from './autopilot.mjs'
import {advanceCiWaits, advanceFlows, discardFlow, flowViews, retryFlow, saveFlow, startFlow} from './flows.mjs'
import {listHumanActions} from './human-actions.mjs'
import {buildInsights, loadRules, readFlowInputs, renderMarkdown} from './insights.mjs'
import {writeLaunchRecord} from './operator.mjs'
import {refreshInWorker, runDue} from './scheduler.mjs'
import {workflow} from './task-status.mjs'
import {launchLimits, limitBreach, sessionCapReason,ticketBudget, ticketBudgetReason} from './token-limits.mjs'

const task = 'sample-42'
const flow = 'delivery'
const steps = [{status:'dev', agent:'developer'},{status:'review', agent:'reviewer'}]

// The provider boundary is replaced; each dispatch leaves a transcript with the given input tokens.
async function project(t, limits) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-limits-')))
  const home = join(workspace,'home'), previousHome = process.env.HOME
  process.env.HOME = home
  t.after(() => { process.env.HOME = previousHome; return rm(workspace,{recursive:true, force:true}) })
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(join(home,'.claude','projects','fixture'),{recursive:true})
  await mockDagu(t,state)
  for (const role of ['developer','reviewer']) await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  if (limits) await writeFile(join(state,'workflow.json'),JSON.stringify({limits}))
  const options = {workspace,state,flow,task,prompt:'Private task description'}
  await saveFlow({...options,mode:'create',steps,after:[]})
  const dispatched = []
  const view = async () => (await flowViews(state))[0]
  const retry = async (source = 'ui') => retryFlow({state,task,attemptId:(await view()).attemptId,source})
  const tick = (input = 1000, output = 'Handoff\nCREW_RESULT: OK\n') => runDue({
    state, now:() => Date.now()+1000, identity:async () => ({started:'fixture'}),
    dispatch:async job => {
      dispatched.push(job)
      const {session,agent} = job.target
      const sessionId = job.nativeId ?? randomUUID()
      const pid = 2147483647 - dispatched.length
      const label = 'claude-' + sessionId.slice(0,8)
      const resume = job.target.kind === 'claude-session'
      const live = join(state,'live.log'), log = join(state,'operator-chat',session+'-'+sessionId+'.log')
      const offsets = resume ? {outputOffset:(await stat(log)).size,liveLogOffset:(await stat(live)).size} : {}
      await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume,flowJobId:job.id,...offsets})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
      const suffix = ' executor=process model=' + job.target.model + ' execution=' + randomUUID() + '\n'
      await appendFile(live,row+'START'+suffix+row+'END exit=0'+suffix)
      await (resume ? appendFile : writeFile)(log,output)
      await appendFile(join(home,'.claude','projects','fixture',sessionId + '.jsonl'),JSON.stringify({type:'assistant',
        timestamp:new Date().toISOString(),message:{id:randomUUID(),model:'claude-sonnet',content:[],
          usage:{input_tokens:input,output_tokens:0}}}) + '\n')
      return {session,sessionId,pid}
    },
  })
  // One stage, then whatever follows it: a launch, or a refusal that the next pass turns into a pause.
  const stage = async input => { await tick(input); await advanceFlows(state); await tick(input); await advanceFlows(state) }
  return {state,options,view,retry,tick,stage,dispatched}
}

test('limits are validated like the rest of workflow.json', () => {
  assert.deepEqual(workflow({limits:{sessionInputTokens:400000,ticketMedianRatio:1.5}}).taskLimits,
    {sessionInputTokens:400000,ticketMedianRatio:1.5})
  assert.equal(workflow({}).taskLimits,undefined)
  for (const limits of [null,[],{toolOutputKiB:30},{ticketTokens:-1},{ticketTokens:0},{sessionInputTokens:1.5},{ticketMedianRatio:'2'}])
    assert.throws(() => workflow({limits}),/Invalid workflow limits/)
})

test('command output size has the range Claude Code accepts, and the cap sets the compaction window', () => {
  for (const commandOutputChars of [4000,128000])
    assert.deepEqual(workflow({limits:{commandOutputChars}}).taskLimits,{commandOutputChars})
  for (const commandOutputChars of [3999,128001,4000.5,'30000'])
    assert.throws(() => workflow({limits:{commandOutputChars}}),/Invalid workflow limits/)
  assert.deepEqual([400000,800000,50000,undefined].map(sessionInputTokens => launchLimits({sessionInputTokens}).compactWindow),
    [360000,400000,100000,null])
  assert.deepEqual(launchLimits({commandOutputChars:8000}),{compactWindow:null,settings:{bashOutputMaxChars:8000}})
  assert.deepEqual(launchLimits(),{compactWindow:null,settings:null})
})

test('the lower budget applies, and the median needs five delivered tickets', async t => {
  const state = await mkdtemp(join(tmpdir(),'crew-median-'))
  t.after(() => rm(state,{recursive:true, force:true}))
  // One round is `[name, tokens, delivered]`, as the report lists it.
  const stored = rounds => writeFile(join(state,'optimization','insights.json'), JSON.stringify({tickets:Object.fromEntries(
    rounds.map(([name,total,delivered]) => [name,{delivered,tokens:{total,attempts:1}}]))}))
  await mkdir(join(state,'optimization'))
  assert.equal(ticketBudget(state,{ticketMedianRatio:2}),null)
  const four = [['a-1',50,true],['a-2',60,true],['a-3',40,false],['a-3-r2',60,true],['a-4',200,true],['open',900,false]]
  await stored(four)
  assert.equal(ticketBudget(state,{ticketMedianRatio:2}),null)
  // With five tickets the median of the whole totals (50, 60, 100, 200, 300) is 100; by rounds it would be 60.
  await stored([...four,['a-5',300,true]])
  assert.equal(ticketBudget(state,{ticketMedianRatio:2}),200)
  assert.equal(ticketBudget(state,{ticketMedianRatio:2,ticketTokens:150}),150)
})

test('a project that never ran the report gets its median from the worker, and the ticket over it pauses', async t => {
  const p = await project(t)
  await startFlow(p.options)
  for (const name of [1,2,3,4,5].map(number => 'done-' + number)) {
    await startFlow({...p.options,task:name})
  }
  for (let pass = 0; pass < 6; pass++) await p.stage(1000)
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({limits:{ticketMedianRatio:0.5}}))
  assert.equal(ticketBudget(p.state,{ticketMedianRatio:0.5}),null)
  await refreshInWorker(p.state,{home:process.env.HOME})
  assert.equal(ticketBudget(p.state,{ticketMedianRatio:0.5}),1000)
  assert.equal(limitBreach(p.state,{task,steps,step:2},{ticketMedianRatio:0.5}).kind,'ticket')
})

test('a session over the cap pauses the next stage, and only a person continues it', async t => {
  const p = await project(t,{sessionInputTokens:5000})
  await startFlow(p.options)
  await p.stage(6000)
  let run = await p.view()
  assert.deepEqual([run.status,run.reason,run.step],['blocked',sessionCapReason,2])
  assert.deepEqual(run.limit,{kind:'session',used:6000,cap:5000})
  assert.equal(p.dispatched.length,1)
  await assert.rejects(p.retry('autopilot'),/Session input cap exceeded/)
  await p.retry()
  await p.tick(100)
  await advanceFlows(p.state)
  run = await p.view()
  assert.equal(run.status,'completed')
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer'])
  assert.deepEqual(await listHumanActions({workspace:p.options.workspace,state:p.state}),[])
})

test('a ticket over budget pauses again after one more budget, with one split proposal', async t => {
  const p = await project(t,{ticketTokens:5000})
  await startFlow(p.options)
  await p.stage(6000)
  const run = await p.view()
  assert.deepEqual([run.status,run.reason,run.limit.used],['blocked',ticketBudgetReason,6000])
  await advanceFlows(p.state)
  const proposals = await listHumanActions({workspace:p.options.workspace,state:p.state})
  assert.deepEqual(proposals.map(item => [item.kind,item.task,item.status]),[['manual',task,'proposed']])
  await p.retry()
  await p.tick(6000)
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'completed')
  const stored = {task,steps,step:2,limitAccepted:{ticket:11000}}
  assert.equal(limitBreach(p.state,stored,{ticketTokens:5000}).used,12000)
})

test('a later round of a ticket shares its budget, what was accepted and the split proposal', async t => {
  const p = await project(t,{ticketTokens:5000})
  await startFlow(p.options)
  await p.stage(6000)
  const actions = () => listHumanActions({workspace:p.options.workspace,state:p.state})
  assert.equal((await actions()).length,1)
  const next = {task:task + '-r2',steps,step:1}
  assert.equal(limitBreach(p.state,next,{ticketTokens:5000}).used,6000)
  await startFlow({...p.options,task:next.task})
  await p.stage(100)
  const second = (await flowViews(p.state)).find(run => run.task === next.task)
  assert.deepEqual([second.status,second.reason,second.limit.used],['blocked',ticketBudgetReason,6000])
  assert.equal(p.dispatched.length,1)
  assert.equal((await actions()).length,1)
  // The person continues the first round: the next one gets the same allowance.
  const first = (await flowViews(p.state)).find(run => run.task === task)
  await retryFlow({state:p.state,task,attemptId:first.attemptId,source:'ui'})
  assert.equal(limitBreach(p.state,next,{ticketTokens:5000}),null)
})

test('discarding a run and starting it again does not reset the budget', async t => {
  const p = await project(t,{ticketTokens:5000})
  await startFlow(p.options)
  await p.stage(6000)
  const actions = () => listHumanActions({workspace:p.options.workspace,state:p.state})
  await discardFlow({state:p.state,task,attemptId:(await p.view()).attemptId})
  await startFlow(p.options)
  await p.stage(100)
  const run = await p.view()
  assert.deepEqual([run.status,run.reason,run.limit.used],['blocked',ticketBudgetReason,6000])
  assert.equal(p.dispatched.length,1)
  assert.equal((await actions()).length,1)
  // The report keeps leaving discarded runs out.
  assert.equal(readFlowInputs(p.state).some(file => file.path.startsWith('flows/discarded/')),false)
})

test('a CI continuation over the cap pauses, and the retry opens a new conversation', async t => {
  const p = await project(t,{sessionInputTokens:5000})
  await startFlow(p.options)
  const request = {repo:'owner/repo',pr:42,sha:'a'.repeat(40),check:'Tests',minutes:1}
  await p.tick(6000,'CI is running.\nCREW_WAIT_CI: ' + JSON.stringify(request) + '\nCREW_RESULT: WAIT_CI\n')
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'waiting-ci')
  // Past the deadline the wait resumes with a timeout, without reading GitHub.
  await advanceCiWaits(p.state,{now:() => Date.now() + 3_600_000})
  await p.tick()
  await advanceFlows(p.state)
  assert.deepEqual([(await p.view()).status,(await p.view()).reason],['blocked',sessionCapReason])
  assert.equal(p.dispatched.length,1)
  await p.retry()
  await p.tick(100)
  assert.equal(p.dispatched.at(-1).target.kind,'new-session')
  assert.notEqual(p.dispatched.at(-1).nativeId,p.dispatched[0].nativeId)
})

test('without limits the flow runs as before', async t => {
  const p = await project(t)
  await startFlow(p.options)
  await p.stage(900000)
  assert.equal((await p.view()).status,'completed')
})

test('the autopilot asks the owner and neither retries, restarts nor unblocks', () => {
  const run = {task,status:'blocked',reason:ticketBudgetReason,step:1,steps,limit:{used:12,cap:10},timeline:[]}
  const unit = {key:task,repo:'repo',issues:[],cards:[{type:'issue',repo:'repo',number:1,title:'Fixture'}],prs:[],targets:[],open:[]}
  for (const blocks of [{},{[task]:{[ticketBudgetReason + '|1|']:1}}]) {
    const action = step({config:{maxAttempts:3,board:{owner:'owner'}},unit,flows:[run],pulls:new Map(),
      memory:{attempts:{},totals:{},blocks,waiting:{}}})
    assert.equal(action.type,'needs')
    assert.match(action.reason,/Tokens usados: 12\. Permitidos: 10\./)
  }
})

test('the report prints the peak input distribution', () => {
  const report = renderMarkdown(buildInsights({files:[],rules:loadRules()}))
  assert.match(report,/Peak p50 \| Peak p90 \| Peak max \| Over cap/)
})
