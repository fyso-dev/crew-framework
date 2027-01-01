import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {advanceFlows, authorizeFlowRetry, flowViews, retryFlow, saveFlow, startFlow} from './flows.mjs'
import {deliveryEvidence} from './delivery-evidence.mjs'
import {stageReceipts} from './audit-receipts.mjs'
import {writeLaunchRecord} from './operator.mjs'
import {listJobs, runDue} from './scheduler.mjs'
import {setTaskStatus, taskView} from './task-status.mjs'

const head = 'a'.repeat(40), changed = 'b'.repeat(40), merged = 'c'.repeat(40)
const task = 'sample-48'
const board = {ref:'example/repo#48',type:'PullRequest',itemId:'PVTI_sample'}
const ref = {repo:'example/repo',number:48,key:board.ref}
const otherRef = {repo:'example/repo',number:49,key:'example/repo#49'}
const mapping = {dev:'Dev',review:'Review',qa:'QA',docs:'Doc'}
const steps = [
  {status:'dev',agent:'developer'},
  {status:'review',agent:'reviewer',onRejected:'dev'},
  {status:'qa',agent:'qa'},
  {status:'docs',agent:'doc'},
]
const evidence = {
  dev:{commit:head,tests:'passed'}, review:{verdict:'approved'}, qa:{tests:'passed'}, docs:{documentation:'Updated guide'},
}

// gh is the only executable on the temporary PATH. It only edits a local
// fixture and refuses any operation outside this exact Projects item.
const fakeGh = `#!${process.execPath}
const fs = require('node:fs')
const file = __dirname + '/remote.json'
const data = JSON.parse(fs.readFileSync(file))
const args = process.argv.slice(2)
const option = name => args[args.indexOf(name)+1]
if (args[0] === 'api' && args[1] === 'graphql' && args.includes('item=PVTI_sample')) {
  if (!args.some(a => a.startsWith('query=query('))) process.exit(2)
  const {node} = data
  if (!args.includes('checks=true')) delete node.content.commits
  console.log(JSON.stringify({data:{node}}))
} else if (args[0] === 'project' && args[1] === 'item-edit' &&
    option('--project-id') === 'PVT_test' && option('--id') === 'PVTI_sample' && option('--field-id') === 'field') {
  const status = data.node.fieldValueByName
  const target = status.field.options.find(o => o.id === option('--single-select-option-id'))
  data.edits.push(target.name)
  if (!data.failEdit) status.name = target.name
  fs.writeFileSync(file,JSON.stringify(data))
  if (data.failEdit) process.exit(1)
} else process.exit(2)
`

async function fixture(t, stages = steps, after = []) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'strict-flows-')))
  const state = join(workspace,'.crew')
  const path = process.env.PATH
  t.after(async () => {
    process.env.PATH = path
    await rm(workspace,{recursive:true,force:true})
  })
  const save = (file,value) => writeFile(join(workspace,file),JSON.stringify(value))
  await writeFile(join(workspace,'gh'),fakeGh,{mode:0o700})
  process.env.PATH = workspace
  const remote = async () => JSON.parse(await readFile(join(workspace,'remote.json'),'utf8'))
  const update = async fn => {
    const value = await remote()
    fn(value)
    await save('remote.json',value)
  }
  const statuses = [...Object.values(mapping),'Merged']
  await save('remote.json',{edits:[],node:{
    id:board.itemId,isArchived:false,project:{id:'PVT_test',number:2,closed:false,owner:{login:'example'}},
    content:{__typename:board.type,number:48,repository:{nameWithOwner:'example/repo'},closed:false,merged:false,
      headRefOid:head,isDraft:false,commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:'SUCCESS'}}}]}},
    fieldValueByName:{name:mapping[stages[0].status],field:{id:'field',options:statuses.map(name => ({id:'id-'+name,name}))}},
  }})
  await mkdir(join(state,'agents'),{recursive:true})
  const dagu = await mockDagu(t,state)
  for (const agent of [...steps.map(step => step.agent),...after])
    await writeFile(join(state,'agents',agent+'.md'),'# Fixture')
  await save('.crew/github-project.json',{owner:'example',number:2,projectId:'PVT_test',completedStatus:'Merged',statuses,
    flowSync:{enabled:true,requireGreenReview:true,mapping}})
  await save('.crew/workflow.json',{roles:Object.fromEntries(steps.map(s => [s.status,s.agent])),
    flowPolicy:{strict:true,requireBoard:true,allowStandalone:false,
      allowedPaths:[['dev','review','qa','docs'],['review','qa','docs']],
      requiredEvidence:Object.fromEntries(Object.entries(evidence).map(([key,value]) => [key,Object.keys(value)]))}})
  const options = {workspace,state,flow:'delivery',task,prompt:'Inspect fixture',board}
  await saveFlow({...options,steps:stages,mode:'create',after})
  const calls = []
  const view = async () => (await flowViews(state))[0]
  const status = async () => (await taskView(state,[task])).taskStatuses[task]
  const tick = async (modify = () => {}, result = 'OK', declared = '') => {
    await runDue({state,now:() => Date.now()+5000,identity:async () => ({started:'fixture'}),
      dispatch:async job => {
        const {agent,session} = job.target
        const stage = steps.find(s => s.agent === agent).status
        calls.push(stage)
        const sessionId = job.nativeId, label = 'claude-'+sessionId.slice(0,8), pid = 10000+calls.length
        await writeLaunchRecord(state,{sessionId,ticket:session,label,pid,agent,resume:false})
        const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ')+'  '
        const end = ' executor=process model=sonnet execution='+randomUUID()+'\n'
        await appendFile(join(state,'live.log'),row+'START'+end+row+'END exit=0'+end)
        const data = {head,summary:'Verified '+stage,...evidence[stage]}
        modify(data)
        await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),
          declared+'CREW_EVIDENCE: '+JSON.stringify(data)+'\nCREW_RESULT: '+result+'\n')
        return {session,sessionId,pid}
      }})
    await advanceFlows(state)
    return view()
  }
  const delivery = async (reference = ref) => (await deliveryEvidence({workspace,state,task,
    references:[ref,otherRef],repos:new Map()}))(reference)
  const manual = async () => {
    await mkdir(join(state,'delivery'),{recursive:true})
    await save(`.crew/delivery/${task}.json`,{version:1,task,
      pulls:[ref,otherRef].map(({repo,number}) => ({repo,number,
        review:{verdict:'approved',sha:head}, qa:{verdict:'passed',sha:head}}))})
  }
  return {workspace,state,options,view,status,tick,calls,remote,update,save,dagu,delivery,manual}
}

test('strict launch requires an allowed full path and exact linked GitHub Projects identity', async t => {
  const p = await fixture(t)
  await assert.rejects(startFlow({...p.options,board:undefined}),/requires a verified board/)
  await assert.rejects(startFlow({...p.options,board:{...board,ref:'example/repo#49'}}))
  await saveFlow({...p.options,mode:'update',steps:[steps[3]]})
  await assert.rejects(startFlow(p.options),/sequence/)
  assert.deepEqual(await listJobs(p.state),[])
  assert.equal(await p.status(),'unset')
  assert.deepEqual((await p.remote()).edits,[])
})

test('native delivery evidence stays bound to the verified stages and PR when the flow advances',async t => {
  const p = await fixture(t)
  await startFlow(p.options)
  const review = {verdict:'approved',sha:head}, qa = {verdict:'passed',sha:head}
  assert.deepEqual(await p.delivery(),{review:null,qa:null})
  await p.tick()
  await p.tick()
  assert.deepEqual(await p.delivery(),{review,qa:null})
  assert.deepEqual(await p.delivery(otherRef),{})
  await p.tick()
  const view = await p.tick()
  assert.equal(view.status,'completed')
  assert.deepEqual(await p.delivery(),{review,qa})
  assert.equal(Object.hasOwn(view,'deliveryProofs'),false)

  const file = `.crew/flows/${task}.json`
  const legacy = JSON.parse(await readFile(join(p.workspace,file),'utf8'))
  delete legacy.deliveryProofs
  await p.save(file,legacy)
  assert.deepEqual(await p.delivery(),{})
  await p.manual()
  assert.deepEqual(await p.delivery(),{review,qa})
})

for (const proof of ['a green verified head','a changed head']) {
  test('a strict pull request flow whose Dagu run is lost, with '+proof,async t => {
    const p = await fixture(t)
    await startFlow(p.options)
    const [{dagRunId:first}] = p.dagu.starts
    // Crew accepts the stage while Dagu is away, then finds the run gone.
    await p.tick(() => { p.dagu.offline = true })
    if (proof === 'a changed head') await p.update(data => {
      data.node.content.headRefOid = changed
      data.node.content.commits.nodes[0].commit.oid = changed
    })
    p.dagu.offline = false
    p.dagu.hidden = id => id === first
    await advanceFlows(p.state)
    const run = await p.view()
    const green = proof === 'a green verified head'
    assert.deepEqual([run.status,run.step],green ? ['queued',2] : ['blocked',1])
    assert.equal(run.timeline.filter(event => event.event === 'dagu-reconciled').length,green ? 1 : 0)
    assert.equal(p.dagu.starts.length,green ? 2 : 1)
  })
}

test('the audit can recognize an actual strict scheduler receipt only on its final PR head',async t => {
  const stages = steps.slice(0,3)
  const p = await fixture(t,stages)
  const path = '.crew/workflow.json'
  const config = JSON.parse(await readFile(join(p.workspace,path),'utf8'))
  config.flowPolicy.allowedPaths = [stages.map(s => s.status)]
  await p.save(path,config)
  const receipt = async sha => stageReceipts(await readFile(join(p.state,'flows',task+'.json'),'utf8'),task,sha)
  await startFlow(p.options)
  await p.tick()
  await p.tick()
  assert.equal((await receipt(head))[0].outcome,'unverified')
  assert.equal((await p.tick()).status,'completed')
  assert.deepEqual((await receipt(head)).map(r => r.outcome),['approved','passed'])
  assert.deepEqual((await receipt(changed)).map(r => r.outcome),['different-head','different-head'])
})

test('a native QA rejection and a return to Dev supersede saved positives',async t => {
  const stages = steps.map(step => step.status === 'qa' ? {...step,onRejected:'dev'} : step)
  const p = await fixture(t,stages)
  await p.manual()
  const review = {verdict:'approved',sha:head}, qa = {verdict:'passed',sha:head}
  await startFlow(p.options)
  await p.tick()
  await p.tick()
  assert.deepEqual(await p.delivery(),{review,qa:null})
  const returned = await p.tick(data => { data.tests = 'failed' },'REJECTED')
  assert.equal(returned.step,1)
  assert.deepEqual(await p.delivery(),{review:null,qa:null})
  assert.deepEqual(await p.delivery(otherRef),{review,qa})
  await p.tick()
  assert.deepEqual(await p.delivery(),{review:null,qa:null})
})

test('only verified stages advance; closing requires the exact merged head and never edits the board', async t => {
  const p = await fixture(t)
  await startFlow(p.options)
  for (let i=0;i<steps.length;i++) await p.tick()
  assert.deepEqual(p.calls,['dev','review','qa','docs'])
  assert.equal((await p.view()).status,'completed')
  assert.equal(await p.status(),'docs')
  const close = () => setTaskStatus(p.state,task,'done')
  await assert.rejects(close())
  await p.update(({node}) => Object.assign(node.content,{closed:true,merged:true,headRefOid:changed,mergeCommit:{oid:merged}}))
  await assert.rejects(close())
  await p.update(({node}) => { node.content.headRefOid = head })
  await close()
  const history = (await taskView(p.state,[task])).taskHistory[task]
  assert.equal(history.at(-1).merge.mergeCommit,merged)
  assert.equal(await p.status(),'done')
  assert.deepEqual((await p.remote()).edits,['Review','QA','Doc'])
})

for (const [condition, change] of [
  ['changed HEAD',content => { content.headRefOid = content.commits.nodes[0].commit.oid = changed }],
  ['failed CI',content => { content.commits.nodes[0].commit.statusCheckRollup.state = 'FAILURE' }],
  ['current evidence',null],
]) test('terminal Dagu response recovery with '+condition,async t => {
  const p = await fixture(t,steps,['token-saver'])
  await startFlow(p.options)
  for (const _ of steps.slice(1)) await p.tick()
  p.dagu.loseMutationResponse = true
  const pending = await p.tick()
  assert.equal(pending.status,'advancing')
  assert.equal(pending.dagu.pending,'complete')
  assert.deepEqual(pending.completionJobs,[])
  if (change) await p.update(({node}) => change(node.content))
  await advanceFlows(p.state)
  const result = await p.view()
  const jobs = await listJobs(p.state)
  assert.deepEqual(p.calls,steps.map(step => step.status))
  assert.deepEqual(p.dagu.mutations.filter(item => item.nodeId === 'stage_4'),[
    {verb:'complete',nodeId:'stage_4',receipt:pending.attemptId,iteration:0},
  ])
  assert.equal(result.dagu.status,'succeeded')
  assert.equal(result.dagu.pending,undefined)
  assert.equal(result.attemptId,pending.attemptId)
  if (change) {
    assert.equal(result.status,'blocked')
    assert.equal(result.reason,'Could not verify remote stage evidence')
    assert.equal(result.board.status,'blocked')
    assert.equal(result.canRetry,false)
    await assert.rejects(retryFlow({state:p.state,task,attemptId:result.attemptId}))
    assert.deepEqual(result.completionJobs,[])
    assert.equal(jobs.length,steps.length)
  } else {
    assert.equal(result.status,'completed')
    assert.deepEqual(result.completionJobs.map(item => item.agent),['token-saver'])
    assert.equal(jobs.filter(job => job.completion).length,1)
  }
})

for (const [stage,mutate,formatError = false] of [
  ['dev',d => { d.commit = changed }],
  ['review',d => { d.verdict = 'rejected' }],
  ['qa',d => { d.tests = 'failed' }],
  ['docs',d => { delete d.documentation },true],
]) test('OK cannot bypass structured evidence at '+stage, async t => {
  const p = await fixture(t)
  await startFlow(p.options)
  for (const step of steps) {
    if (step.status === stage) break
    await p.tick()
  }
  const run = await p.tick(mutate)
  assert.equal(run.status,'blocked')
  assert.match(run.reason,/evidence/)
  assert.equal(run.canRetry,formatError)
  if (!formatError) await assert.rejects(retryFlow({state:p.state,task,attemptId:run.attemptId,source:'ui'}))
  assert.equal((await listJobs(p.state)).filter(j => j.status === 'pending').length,0)
})

for (const [condition,mutate] of [
  ['failed CI',c => { c.commits.nodes[0].commit.statusCheckRollup.state = 'FAILURE' }],
  ['draft',c => { c.isDraft = true }],
  ['a different green head',c => { c.headRefOid = c.commits.nodes[0].commit.oid = changed }],
]) test('Review refuses '+condition+' after successful Dev evidence', async t => {
  const p = await fixture(t)
  await startFlow(p.options)
  await p.tick()
  await p.update(({node}) => mutate(node.content))
  const run = await p.tick()
  assert.equal(run.status,'blocked')
  assert.deepEqual(p.calls,['dev'])
  assert.deepEqual((await p.remote()).edits,[])
})

test('uncertain board edits are verified without writing or dispatching twice', async t => {
  const p = await fixture(t)
  await startFlow(p.options)
  await p.tick()
  await p.update(data => { data.failEdit = true })
  const run = await p.tick()
  assert.equal(run.board.status,'unknown')
  assert.equal(run.canRetry,true)
  await retryFlow({state:p.state,task,attemptId:run.attemptId,source:'ui'})
  await p.tick()
  assert.deepEqual(p.calls,['dev'])
  assert.deepEqual((await p.remote()).edits,['Review'])
})

test('a strict flow reads a small-fix line before the evidence and needs no authorization', async t => {
  const p = await fixture(t,steps.map(step => step.status === 'review' ? {...step,smallFixes:1} : step))
  await startFlow(p.options)
  const rejected = data => { data.verdict = 'rejected'; data.summary = 'One lint finding' }
  const line = 'CREW_SMALL_FIX: [{"rule":"no-unused-vars","file":"a.js","fix":"Remove it"}]\n'
  await p.tick()
  await p.tick(rejected,'REJECTED')
  await p.tick()
  const returned = await p.tick(rejected,'REJECTED',line)
  assert.equal(returned.status,'queued',returned.reason)
  assert.equal(returned.step,1)
  assert.equal(returned.returnLimitReached,false)
  assert.equal(await p.status(),'dev')
  await p.tick()
  assert.equal((await p.tick()).step,3)
})

test('return limit requires a scoped, single-use supervisor authorization', async t => {
  const p = await fixture(t)
  await startFlow(p.options)
  const reject = () => p.tick(data => { data.verdict = 'rejected' },'REJECTED')
  await p.tick()
  await reject()
  await p.tick()
  const stopped = await reject()
  assert.equal(stopped.canAuthorizeRetry,true)
  assert.equal(stopped.canRetry,false)
  const args = {state:p.state,task,attemptId:stopped.attemptId}
  await assert.rejects(retryFlow(args))
  const grant = {...args,source:'supervisor',supervisor:'lead',reason:'Owner approved one repeat'}
  await authorizeFlowRetry(grant)
  await assert.rejects(authorizeFlowRetry(grant))
  const resumed = await retryFlow({...args,source:'ui'})
  assert.equal(resumed.step,2)
  await assert.rejects(retryFlow(args))
  const again = await reject()
  assert.equal(again.canRetry,false)
  assert.equal(again.timeline.filter(e => e.event === 'returned').length,1)
})
