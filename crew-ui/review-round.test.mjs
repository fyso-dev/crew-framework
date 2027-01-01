import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {verifyReservedJob} from './flow-policy.mjs'
import {advanceCiWaits, advanceFlows, flowViews, retryFlow, saveFlow, startFlow} from './flows.mjs'
import {cacheWarm, previousRound, roundPrompt} from './review-round.mjs'
import {createDispatcher, listJobs, runDue} from './scheduler.mjs'

const crewCli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const task = 'sample-91'
const minute = 60_000
const steps = [{status:'dev', agent:'developer', instruction:'Report the changed files.'},
  {status:'review', agent:'reviewer', onRejected:'dev', maxReturns:3, instruction:'Review the change.'}]
const json = async path => JSON.parse(await readFile(path,'utf8'))
const cacheRow = (age, kind = '1h') => JSON.stringify({type:'assistant',timestamp:new Date(Date.now()-age).toISOString(),
  message:{usage:{cache_creation:{['ephemeral_'+kind+'_input_tokens']:100}}}}) + '\n'

const ok = 'Changed one file.\nCREW_RESULT: OK\n'
const rejected = 'Finding: a case is missing.\nCREW_RESULT: REJECTED\n'
const waitRequest = {repo:'example/repo',pr:42,sha:'a'.repeat(40),check:'Tests',minutes:1}
const waitOutput = 'CI is running.\nCREW_WAIT_CI: '+JSON.stringify(waitRequest)+'\nCREW_RESULT: WAIT_CI\n'

// The whole launch path with a fake `claude`: it records its arguments, keeps a native transcript and prints the
// answer the test chose.
async function project(t, {board = false} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-round-')))
  t.after(() => rm(workspace,{recursive:true, force:true, maxRetries:5}))
  const state = join(workspace,'.crew'), config = join(workspace,'claude-config')
  execFileSync(process.execPath,[crewCli,'init','--state-root',workspace],{cwd:workspace,stdio:'pipe'})
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer']) await writeFile(join(state,'agents',role+'.md'),'# Fixture')
  await mkdir(join(config,'projects','fixture'),{recursive:true})
  const dagu = await mockDagu(t,state)
  const calls = join(workspace,'claude-calls'), answer = join(workspace,'answer.json')
  const claude = join(workspace,'fake-claude')
  await writeFile(claude,`#!${process.execPath}
const fs = require('fs')
let input = ''
process.stdin.on('data',chunk => input += chunk).on('end',() => {
  const args = process.argv.slice(2), resume = args.includes('--resume')
  const id = args[args.indexOf(resume ? '--resume' : '--session-id')+1]
  fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({args,input,resume,id,agent:process.env.CREW_AGENT})+'\\n')
  fs.appendFileSync(${JSON.stringify(join(config,'projects','fixture'))}+'/'+id+'.jsonl',JSON.stringify({type:'assistant',
    timestamp:new Date().toISOString(),message:{usage:{cache_creation:{ephemeral_1h_input_tokens:100}}}})+'\\n')
  const {text,code} = JSON.parse(fs.readFileSync(${JSON.stringify(answer)},'utf8'))
  process.stdout.write(text)
  process.exitCode = code
})
`,{mode:0o700})
  const before = {CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR, PATH:process.env.PATH}
  process.env.CLAUDE_CONFIG_DIR = config
  process.env.PATH = workspace+':'+process.env.PATH
  t.after(() => {
    process.env.PATH = before.PATH
    if (before.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = before.CLAUDE_CONFIG_DIR
  })
  const remote = join(workspace,'remote.json')
  const card = {ref:'example/repo#91', type:'Issue', itemId:'PVTI_sample'}
  const columns = {dev:'In progress', review:'Review'}
  const move = column => writeFile(remote,JSON.stringify({data:{node:{
    id:card.itemId, isArchived:false, project:{id:'PVT_test',number:2,closed:false,owner:{login:'example'}},
    content:{__typename:card.type,number:91,repository:{nameWithOwner:'example/repo'},closed:false},
    fieldValueByName:{name:column,field:{id:'field',
      options:[...Object.values(columns),'Merged'].map(name => ({id:'id-'+name,name}))}},
  }}}))
  if (board) {
    await move(columns.dev)
    await writeFile(join(workspace,'gh'),`#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), path = ${JSON.stringify(remote)}
if (args.includes('item-edit')) {
  const data = JSON.parse(fs.readFileSync(path,'utf8'))
  data.data.node.fieldValueByName.name = args[args.indexOf('--single-select-option-id')+1].slice(3)
  fs.writeFileSync(path,JSON.stringify(data))
} else process.stdout.write(fs.readFileSync(path,'utf8'))
`,{mode:0o700})
    await writeFile(join(state,'github-project.json'),JSON.stringify({owner:'example',number:2,projectId:'PVT_test',
      completedStatus:'Merged',statuses:[...Object.values(columns),'Merged'],flowSync:{enabled:true,mapping:columns}}))
  }
  await saveFlow({workspace,state,flow:'reviewed',steps,mode:'create',after:[]})
  const start = (key = task) => startFlow({workspace,state,flow:'reviewed',task:key,prompt:'Private requirement',
    ...(board ? {board:card} : {})})
  const run = (key = task) => json(join(state,'flows',key+'.json'))
  const view = async (key = task) => (await flowViews(state)).find(item => item.task === key)
  const launched = async () => (await readFile(calls,'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse)
  const dispatch = createDispatcher({workspace,state,env:{...process.env,CREW_CLAUDE_BIN:claude}})
  // Runs the queued stage to the end of its process, without judging its answer yet.
  const work = async (text, code = 0) => {
    await writeFile(answer,JSON.stringify({text,code}))
    await runDue({workspace,state,dispatch,now:() => Date.now()+5000})
    for (let i = 0; i < 400; i++) {
      const locks = (await run()).session
      if (!existsSync(join(state,'operator-chat','session-'+locks+'.lock'))) return
      await delay(25)
    }
    throw Error('The fake agent did not end')
  }
  const tick = async (text, code) => { await work(text,code); await advanceFlows(state) }
  const transcript = sessionId => join(config,'projects','fixture',sessionId+'.jsonl')
  const pending = async () => (await listJobs(state)).find(job => job.status === 'pending' && job.origin.session === task)
  return {workspace,state,config,dagu,start,run,view,launched,work,tick,transcript,pending,remote}
}

/** Review rejected once and dev is done: the next tick's advance queued the second review. */
async function secondRound(t, options, beforeQueue) {
  const p = await project(t,options)
  await p.start()
  await p.tick(ok)
  await p.tick(rejected)
  await p.work(ok)
  await beforeQueue?.(p,(await p.run()).timeline.find(event => event.event === 'rejected').sessionId)
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'queued')
  return p
}

test('a returned review goes on in its conversation and is asked only for what changed', async t => {
  const p = await secondRound(t,{board:true})
  const first = (await p.launched())[1]
  await p.tick('Finding: still missing.\nCREW_RESULT: REJECTED\n')
  // The dev stage left the item in progress: the resumed review moved it.
  assert.equal(JSON.parse(await readFile(p.remote,'utf8')).data.node.fieldValueByName.name,'Review')
  await p.tick('Fixed.\nCREW_RESULT: OK\n')
  await p.tick('Approved.\nCREW_RESULT: OK\n')
  assert.equal((await p.view()).status,'completed')

  const calls = await p.launched()
  assert.deepEqual(calls.map(call => [call.agent,call.resume]),
    [['developer',false],['reviewer',false],['developer',false],['reviewer',true],['developer',false],['reviewer',true]])
  for (const round of [calls[3],calls[5]]) {
    assert.equal(round.id,first.id)
    assert.doesNotMatch(round.input,/Private requirement/)
    assert.ok(round.input.includes(roundPrompt))
    assert.ok(round.input.includes('Review the change.'))
  }
  assert.match(calls[3].input,/Changed one file\./)
  assert.match(calls[1].input,/Private requirement/)
  const jobs = (await listJobs(p.state)).filter(job => job.roundResume)
  assert.equal(jobs.length,2)
  assert.equal(jobs[1].roundResume.previousJobId,jobs[0].id)
  assert.equal((await p.run()).board.current,'Review')
})

test('a review whose retry climbed its ladder is continued on the stronger route', async t => {
  const p = await project(t)
  const path = join(p.state,'workflow.json')
  await writeFile(path,JSON.stringify({...await json(path).catch(() => ({})),
    roles:{dev:'developer', review:{agent:'reviewer', escalate:[{model:'opus',effort:'high'}]}}}))
  await p.start()
  await p.tick(ok)
  await p.tick('Cannot tell.\nCREW_RESULT: BLOCKED\n')
  await retryFlow({state:p.state,task,attemptId:(await p.view()).attemptId,source:'ui'})
  for (const text of [rejected,ok,'Approved.\nCREW_RESULT: OK\n']) await p.tick(text)
  assert.equal((await p.view()).status,'completed')
  const last = (await p.launched()).at(-1)
  assert.equal(last.resume,true)
  assert.equal(last.args[last.args.indexOf('--model')+1],'opus')
  assert.equal(last.args[last.args.indexOf('--effort')+1],'high')
})

test('a review starts a new session when the cache of the earlier one expired', async t => {
  const p = await secondRound(t,{},async (p,sessionId) => writeFile(p.transcript(sessionId),cacheRow(56*minute)))
  const run = await p.run()
  assert.equal(run.roundResume,undefined)
  await p.tick('Approved.\nCREW_RESULT: OK\n')
  const last = (await p.launched()).at(-1)
  assert.equal(last.resume,false)
  assert.match(last.input,/Private requirement/)
})

test('the cache lifetime follows the last write of the main conversation', async t => {
  const root = await mkdtemp(join(tmpdir(),'crew-cache-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  await mkdir(join(root,'project'))
  const sessionId = randomUUID(), path = join(root,'project',sessionId+'.jsonl')
  const warm = async text => { await writeFile(path,text); return cacheWarm(root,sessionId) }
  assert.equal(await cacheWarm(root,sessionId),false,'no transcript')
  assert.equal(await warm(cacheRow(54*minute)),true)
  assert.equal(await warm(cacheRow(56*minute)),false)
  assert.equal(await warm(cacheRow(3*minute,'5m')),true)
  assert.equal(await warm(cacheRow(5*minute,'5m')),false)
  assert.equal(await warm('{}\nnot json\n'),false)
  // A side conversation's write says nothing about this one.
  const side = JSON.stringify({...JSON.parse(cacheRow(0)),isSidechain:true})
  assert.equal(await warm(cacheRow(56*minute)+side+'\n'),false)
  // A later request that only read the cache counts as activity.
  const read = JSON.stringify({type:'assistant',timestamp:new Date().toISOString(),message:{usage:{}}})
  assert.equal(await warm(cacheRow(90*minute)+read+'\n'),true)
})

test('only the agent\'s own rejection, since any relaunch, is continued', () => {
  const ids = {jobId:randomUUID(),sessionId:randomUUID()}
  const event = (name,extra = {}) => ({event:name,step:2,status:'review',agent:'reviewer',session:task,...ids,...extra})
  const run = timeline => ({task,session:task,step:2,steps,timeline})
  assert.deepEqual(previousRound(run([event('queued'),event('rejected')])),
    {sessionId:ids.sessionId,previousJobId:ids.jobId})
  for (const timeline of [
    [],
    [event('queued'),event('succeeded')],
    [event('queued'),event('approval-rejected'),event('rejected')],
    [event('queued'),event('rejected'),event('relaunched')],
    [event('queued'),event('rejected'),event('queued',{jobId:randomUUID()}),event('blocked')],
    [event('queued'),event('rejected',{agent:'qa'})],
  ]) assert.equal(previousRound(run(timeline)),null,JSON.stringify(timeline.map(item => item.event)))
})

test('a changed continuation is refused before launch', async t => {
  const p = await secondRound(t)
  const job = await p.pending()
  assert.ok(job.roundResume)
  await verifyReservedJob(p.state,job)
  const other = randomUUID()
  for (const changed of [
    {...job,prompt:job.prompt+' Also push.'},
    {...job,target:{...job.target,sessionId:other}},
    {...job,roundResume:{...job.roundResume,previousJobId:other}},
    {...job,roundResume:{...job.roundResume,sessionId:other}},
    {...job,ciResume:job.roundResume},
  ]) await assert.rejects(verifyReservedJob(p.state,changed))
  assert.equal((await p.launched()).length,3)
})

test('an earlier round\'s result is never read as the new one, and a failed resume retries in a new session', async t => {
  const p = await secondRound(t)
  await p.tick('No verdict here.\n')
  assert.equal((await p.view()).reason,'Missing or ambiguous result')

  const failed = await secondRound(t)
  await failed.tick('Could not load the conversation.\n',1)
  const blocked = await failed.view()
  assert.deepEqual([blocked.status,blocked.canRetry],['blocked',true])
  await retryFlow({state:failed.state,task,attemptId:blocked.attemptId,source:'ui'})
  await failed.tick('Approved.\nCREW_RESULT: OK\n')
  const last = (await failed.launched()).at(-1)
  assert.equal(last.resume,false)
  assert.equal((await failed.run()).roundResume,undefined)
  assert.equal((await failed.view()).status,'completed')
})

test('a resumed review can wait for CI and continue', async t => {
  const p = await secondRound(t)
  await writeFile(join(p.workspace,'gh'),`#!${process.execPath}
if (process.argv[2] === 'api') { console.log('{"total_count":0,"check_runs":[]}'); process.exit(0) }
console.log(JSON.stringify({state:'OPEN',headRefOid:'${waitRequest.sha}',
  statusCheckRollup:[{name:'Tests',status:'COMPLETED',conclusion:'SUCCESS'}]}))
`,{mode:0o700})
  await p.tick(waitOutput)
  const waiting = await p.run()
  assert.equal(waiting.status,'waiting-ci')
  await advanceCiWaits(p.state,{now:() => waiting.ciWait.nextCheckMs})
  assert.equal((await p.view()).status,'queued')
  await p.tick('Approved.\nCREW_RESULT: OK\n')
  assert.equal((await p.view()).status,'completed')
  const last = (await p.launched()).at(-1)
  assert.equal(last.resume,true)
  assert.match(last.input,/"status":"passed"/)
})

test('two tasks in the same stage start their prompts with the same fixed text', async t => {
  const p = await project(t)
  await p.start()
  await p.start('sample-92')
  const [a,b] = (await listJobs(p.state)).filter(job => job.flow).map(job => job.prompt)
  let shared = 0
  while (shared < a.length && a[shared] === b[shared]) shared++
  const prefix = a.slice(0,shared)
  assert.ok(prefix.includes('CREW_RESULT: REJECTED.'))
  assert.ok(prefix.includes('Report the changed files.'))
  assert.notEqual(a,b)
})
