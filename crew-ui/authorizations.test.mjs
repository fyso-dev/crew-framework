import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {coverage} from './authorizations.mjs'
import {advanceFlows, flowViews, retryFlow, saveFlow, startFlow, stopFlow} from './flows.mjs'
import {readEntry} from './human-action-store.mjs'
import {listHumanActions, proposeHumanAction} from './human-actions.mjs'
import {protectedRules} from './launch.mjs'
import {writeLaunchRecord} from './operator.mjs'
import {runDue} from './scheduler.mjs'
import {readWorkflow} from './task-status.mjs'

const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const columns = '| # | Item | Category | Approved action | Evidence | Owner | State |'
const manual = ['# Board state', '', 'Hand-written notes.  ', '', columns, '|---|---|---|---|---|---|---|',
  '| 4 | ABC-12 · acme/app | PIPELINE | push | seen | owner | approved |', '',
  '<!-- crew-board-decision abc -->', ''].join('\n')

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-authorizations-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  execFileSync(process.execPath,[cli,'init','--state-root',root],{cwd:root,stdio:'pipe'})
  return {root,state:join(root,'.crew'),ledger:join(root,'.crew','board-state.md'),archive:join(root,'.crew','board-state-archive.md')}
}

const crew = (root,args) => spawnSync(process.execPath,[cli,'authorizations','--state-root',root,...args],{cwd:root,encoding:'utf8'})

const argvFor = (root,list) => [process.execPath,cli,'authorizations','--state-root',root,...list]

const propose = ({root,state},list) => proposeHumanAction({workspace:root,state,createdBy:{session:'sample-1',role:'crew'},
  args:{task:'sample-1',title:'Change a row',why:'Needed by this test.',kind:'command',payload:{argv:argvFor(root,list),cwd:'.'},
    expectedProof:'the row',expiresAt:new Date(Date.now()+60000).toISOString()}})

// The store's own steps need the owner's terminal, so the two files they write are written here, naming this process as
// the one that runs the action. The command then runs as a real child of it.
async function approve({root,state},id) {
  const {digest} = readEntry({workspace:root,state,id})
  const common = {version:1,pid:process.pid,actor:{user:'owner',uid:process.getuid()},at:new Date().toISOString(),digest}
  for (const [file,value] of [['decision.json',{...common,decision:'approved'}],['running.json',common]])
    await writeFile(join(state,'human-actions',id,file),JSON.stringify(value),{mode:0o600,flag:'wx'})
  return async () => {
    const record = readEntry({workspace:root,state,id}).record
    const [program,...args] = record.payload.argv
    const result = spawnSync(program,args,{cwd:root,encoding:'utf8'})
    // Done, so it authorizes no second run.
    await writeFile(join(state,'human-actions',id,'final.json'),JSON.stringify({version:1,status:'done',actor:common.actor,
      at:new Date().toISOString(),digest,result:{exitCode:0,stdoutTail:'',at:new Date().toISOString(),actor:common.actor}}),{mode:0o600})
    return result
  }
}

const asOwner = async (p,list) => (await approve(p,(await propose(p,list)).id))()

test('the command refuses an agent, a missing terminal and an unapproved action, and changes nothing',async t => {
  const p = await workspace(t)
  await writeFile(p.ledger,manual)
  const add = ['add','--task','ABC-1','--action','push']
  for (const env of [{...process.env,CLAUDECODE:'1'},{PATH:process.env.PATH,HOME:process.env.HOME}]) {
    const result = spawnSync(process.execPath,[cli,'authorizations','--state-root',p.root,...add],{cwd:p.root,encoding:'utf8',env,input:'add ABC-1\n'})
    assert.equal(result.status,2)
    assert.match(result.stderr,/Refused/)
  }
  await propose(p,add)
  assert.equal(crew(p.root,add).status,2,'a proposal the owner has not decided authorizes nothing')
  await approve(p,(await propose(p,['add','--task','XY-9','--action','push'])).id)
  assert.equal(crew(p.root,add).status,2,'an approved action authorizes only its own arguments')
  assert.equal(await readFile(p.ledger,'utf8'),manual)
})

test('rows are added and closed by command, archived once, and everything else is kept byte for byte',async t => {
  const p = await workspace(t)
  await writeFile(p.ledger,manual)
  const add = await asOwner(p,['add','--task','ABC-1','--repo','acme/app','--action','push','--note','a | b <!-- c'])
  assert.equal(add.status,0,add.stderr)
  assert.match(add.stdout,/Added row 5/)
  const added = await readFile(p.ledger,'utf8')
  assert.ok(added.startsWith(manual))
  assert.match(added,/## Authorizations\n\n.*\n.*\n\| 5 \| ABC-1 · acme\/app \| authorization \| push · a \\\| b &lt;!-- c \|/)
  assert.equal(crew(p.root,['check','--task','ABC-1','--repo','acme/app','--action','push']).status,0)
  assert.equal(crew(p.root,['check','--task','ABC-1','--repo','acme/other','--action','push']).status,3)
  assert.equal(crew(p.root,['check','--task','ABC-1']).status,2)
  const closed = await asOwner(p,['close','4','5','--reason','shipped'])
  assert.equal(closed.status,0,closed.stderr)
  assert.equal(await readFile(p.ledger,'utf8'),added.split('\n').filter(value => !/^\| [45] \|/.test(value)).join('\n'))
  const archive = await readFile(p.archive,'utf8')
  assert.match(archive,/\| 4 \| ABC-12 .*\| approved \| \d{4}-.*\| owner \| shipped \|/)
  // As after a crash between the two writes: the row is in both files, and is not archived twice.
  await writeFile(p.ledger,added)
  assert.equal((await asOwner(p,['close','4','5','--reason','again'])).status,0)
  assert.equal(await readFile(p.archive,'utf8'),archive)
  assert.match((await asOwner(p,['add','--task','ABC-2','--action','push'])).stdout,/Added row 6/)
  assert.equal(JSON.parse(crew(p.root,['list','--all','--json']).stdout).length,3)
})

test('a board monitor batch numbering its own rows neither invalidates an authorization nor is touched by close',async t => {
  const p = await workspace(t)
  const add = await asOwner(p,['add','--task','ABC-1','--action','push'])
  assert.equal(add.status,0,add.stderr)
  const batch = ['','## Board monitor approval batch · 2026-01-01T00:00:00.000Z','',
    '- Confirmation · Operator UI · 2026-01-01T00:00:00.000Z','- Evidence revision · abc','',columns,'|---|---|---|---|---|---|---|',
    '| 1 | ZZ-9 · Board item 7 | PIPELINE | push | seen | owner | approved |','','<!-- crew-board-decision abc -->',''].join('\n')
  const after = [columns,'|---|---|---|---|---|---|---|','| 8 | DEF-2 | PIPELINE | push | seen | owner | approved |',''].join('\n')
  await writeFile(p.ledger,await readFile(p.ledger,'utf8') + batch + after)
  const check = task => crew(p.root,['check','--task',task,'--action','push']).status
  assert.equal(check('ABC-1'),0)
  assert.equal(check('ZZ-9'),3,'a batch row is not an authorization')
  assert.equal(check('DEF-2'),0,'a table written after the batch is still read')
  const closed = await asOwner(p,['close','1','--reason','shipped'])
  assert.equal(closed.status,0,closed.stderr)
  assert.ok((await readFile(p.ledger,'utf8')).endsWith(batch + after))
  assert.doesNotMatch(await readFile(p.archive,'utf8'),/ZZ-9/)
  // A number used twice outside a batch still authorizes nothing.
  await writeFile(p.ledger,await readFile(p.ledger,'utf8') + after)
  assert.equal(check('DEF-2'),3)
})

test('the policy setting is strict, the ledger is protected only with it, and old policies are unchanged',async t => {
  const p = await workspace(t)
  const policy = async value => {
    await writeFile(join(p.state,'workflow.json'),JSON.stringify({flowPolicy:value}))
    return readWorkflow(p.state)
  }
  const authorization = {before:'dev',actions:['push']}
  for (const invalid of [{...authorization,before:'nope'},{...authorization,actions:[]},{...authorization,other:1},
    {...authorization,repositoriesFrom:'repos'}])
    assert.ok((await policy({authorization:invalid})).taskWorkflowError,JSON.stringify(invalid))
  assert.equal(Object.hasOwn((await policy({})).flowPolicy,'authorization'),false)
  assert.ok(!(await protectedRules(p.state)).some(rule => rule.includes('board-state')))
  assert.deepEqual((await policy({authorization})).flowPolicy.authorization,authorization)
  const rules = await protectedRules(p.state)
  assert.ok(rules.some(rule => rule.endsWith('/board-state.md)')))
  assert.ok(rules.some(rule => rule.endsWith('/board-state-archive.md)')))
})

/** A two stage flow whose second stage needs a row. `tick` runs the scheduler once and returns the task's flow. */
async function gated(t,{review = {},prompt = 'Change the sample'} = {}) {
  const p = await workspace(t)
  const task = 'sample-42'
  await mkdir(join(p.state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer']) await writeFile(join(p.state,'agents',role + '.md'),'# Fixture')
  await mockDagu(t,p.state)
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({flowPolicy:{strict:true,requiredEvidence:{dev:['repos']},
    authorization:{before:'review',actions:['push'],repositoriesFrom:'repos'}}}))
  const options = {workspace:p.root,state:p.state,flow:'delivery',task,prompt}
  await saveFlow({...options,mode:'create',steps:[{status:'dev',agent:'developer'},{status:'review',agent:'reviewer',...review}],after:[]})
  const dispatched = []
  const reply = {text:'CREW_EVIDENCE: {"summary":"Read","repos":"acme/app, acme/api"}\nCREW_RESULT: OK\n'}
  const flowOf = async (name = task) => (await flowViews(p.state)).find(run => run.task === name)
  const tick = async () => {
    await runDue({state:p.state,now:() => Date.now()+1000,identity:async () => ({started:'fixture'}),dispatch:async job => {
      dispatched.push(job)
      const {session,agent} = job.target, sessionId = job.nativeId, pid = 2147483647 - dispatched.length
      const label = 'claude-' + sessionId.slice(0,8)
      await writeLaunchRecord(p.state,{ticket:session,agent,sessionId,pid,label,resume:false,flowJobId:job.id})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
      const suffix = ' executor=process model=' + job.target.model + ' execution=' + randomUUID() + '\n'
      await writeFile(join(p.state,'live.log'),row+'START'+suffix+row+'END exit=0'+suffix,{flag:'a'})
      await writeFile(join(p.state,'operator-chat',session+'-'+sessionId+'.log'),reply.text)
      return {session,sessionId,pid}
    }})
    await advanceFlows(p.state)
    return flowOf()
  }
  const retry = attemptId => retryFlow({state:p.state,task,attemptId,source:'ui'})
  const filed = () => listHumanActions({workspace:p.root,state:p.state,task})
  /** Runs the first stage and stops at the gate. */
  const block = async () => {
    await startFlow(options)
    await tick()
    return tick()
  }
  return {p,task,options,dispatched,reply,tick,flowOf,retry,filed,block}
}

for (const retryable of [true,false])
  test('accepting the filed action is all it takes for the gated stage to run once, retryable: ' + retryable,async t => {
    const {p,dispatched,reply,tick,filed,block} = await gated(t,{review:{retryable}})
    let run = await block()
    for (let pass = 0; pass < 3; pass++) run = await tick()
    assert.equal(run.status,'blocked')
    assert.equal(run.canRetry,true)
    assert.equal(run.timeline.findLast(event => event.event === 'blocked').blockCode,'owner-authorization')
    assert.equal(dispatched.length,1)
    const actions = await filed()
    assert.equal(actions.length,1)

    assert.equal((await (await approve(p,actions[0].id))()).status,0)
    // The agent's own block is not resumed again by the row.
    reply.text = 'Waiting for a push decision.\nCREW_RESULT: BLOCKED\n'
    for (let pass = 0; pass < 4; pass++) run = await tick()
    assert.equal(run.reason,'CREW_RESULT: BLOCKED')
    assert.deepEqual(dispatched.map(job => job.target.agent),['developer','reviewer'])
    assert.equal(run.timeline.filter(event => event.event === 'retry' && event.source === 'authorization').length,1)
  })

test('an authorized stage of an autopilot flow waits until no other flow is at work',async t => {
  const {p,options,dispatched,tick,flowOf,filed,block} = await gated(t,{prompt:'Autopilot task sample-42'})
  await block()
  await saveFlow({...options,flow:'solo',mode:'create',steps:[{status:'dev',agent:'developer'}],after:[]})
  await startFlow({...options,flow:'solo',task:'sample-43'})
  assert.equal((await (await approve(p,(await filed())[0].id))()).status,0)
  await advanceFlows(p.state)
  assert.equal((await flowOf('sample-43')).status,'queued')
  assert.equal((await flowOf()).status,'blocked')
  for (let pass = 0; pass < 4; pass++) await tick()
  assert.equal((await flowOf('sample-43')).status,'completed')
  assert.deepEqual(dispatched.map(job => job.target.agent),['developer','developer','reviewer'])
})

test('a stopped flow is not resumed when a row appears',async t => {
  const {p,task,dispatched,tick,filed,block} = await gated(t)
  const blocked = await block()
  await stopFlow({state:p.state,task,runId:blocked.runId,source:'local-ui'})
  assert.equal((await (await approve(p,(await filed())[0].id))()).status,0)
  for (let pass = 0; pass < 3; pass++) await tick()
  assert.equal((await tick()).status,'stopped')
  assert.equal(dispatched.length,1)
})

test('a stage without a covering row stops before any agent, files one action, and runs once the owner accepts it',async t => {
  const {p,task,options,dispatched,reply,tick,retry,filed} = await gated(t)
  await startFlow(options)
  await tick()
  reply.text = 'Waiting for a push decision.\nCREW_RESULT: BLOCKED\n'
  let run = await tick()
  assert.equal(run.status,'blocked')
  assert.match(run.reason,/^Owner authorization missing: .*sample-42 in acme\/app, acme\/api to push/)
  assert.equal(run.canRetry,true)
  await retry(run.attemptId)
  run = await tick()
  assert.equal(run.status,'blocked')
  assert.equal(dispatched.length,1,'no agent was launched for the gated stage')
  const actions = await filed()
  assert.equal(actions.length,1)
  assert.deepEqual(actions[0].payload.argv.slice(5),
    ['add','--task',task,'--repo','acme/app','--repo','acme/api','--action','push'])

  const added = await (await approve(p,actions[0].id))()
  assert.equal(added.status,0,added.stderr)
  await retry(run.attemptId)
  run = await tick()
  assert.equal(dispatched.length,2,run.reason)
  assert.equal(dispatched[1].target.agent,'reviewer')
  assert.doesNotMatch(dispatched[1].prompt,/base-refresh/)

  // Closing the row revokes it before the next launch.
  assert.equal((await asOwner(p,['close','1','--reason','revoked'])).status,0)
  await retry(run.attemptId)
  run = await tick()
  assert.match(run.reason,/^Owner authorization missing/)
  assert.equal(dispatched.length,2)

  assert.equal((await asOwner(p,['add','--task',task,'--repo','acme/app','--repo','acme/api','--action','push',
    '--action','base-refresh'])).status,0)
  await retry(run.attemptId)
  await tick()
  assert.equal(dispatched.length,3)
  assert.match(dispatched[2].prompt,/Board-state row 2 covers base-refresh/)

  // Narrowing the row while the stage is queued stops the prompt that still claims base-refresh.
  run = (await flowViews(p.state))[0]
  await retry(run.attemptId)
  assert.equal((await asOwner(p,['close','2','--reason','narrowed'])).status,0)
  assert.equal((await asOwner(p,['add','--task',task,'--repo','acme/app','--repo','acme/api','--action','push'])).status,0)
  run = await tick()
  assert.equal(run.status,'blocked')
  assert.match(run.reason,/^Owner authorization missing: base-refresh on board-state row 2 changed/)
  assert.equal(dispatched.length,3)
  // The new row still covers the stage, so it is queued again with nobody pressing retry.
  await tick()
  await tick()
  assert.equal(dispatched.length,4)
  assert.doesNotMatch(dispatched[3].prompt,/base-refresh/)
})

test('coverage needs one approved row with the whole task, every repository and every action',() => {
  const ask = (changes = {},text = manual) => coverage(text,{task:'ABC-12',repositories:['acme/app'],actions:['push'],...changes})
  assert.deepEqual(ask(),{covered:true,row:4,actions:['push']})
  assert.equal(ask({task:'ABC-1'}).covered,false)
  assert.equal(ask({repositories:['acme/app','acme/api']}).covered,false)
  assert.equal(ask({actions:['push','base-refresh']}).covered,false)
  assert.equal(ask({},manual.replace('| approved |','| pending |')).covered,false)
  assert.match(ask({},manual.replace(/(\| 4 \|.*\n)/,'$1| 4 | XY-1 | P | push | e | o | approved |\n')).reason,/used twice/)
  assert.deepEqual(ask({},manual.replace('| push |','| push, base-refresh |')).actions,['push','base-refresh'])
})
