import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {badBaseLines, measureBases, readBaseRecords} from './base-sync.mjs'
import {parseFlowPolicy} from './flow-policy.mjs'
import {advanceFlows, flowViews, saveFlow, startFlow} from './flows.mjs'
import {buildInsights, loadRules, renderMarkdown} from './insights.mjs'
import {writeLaunchRecord, writeJson} from './operator.mjs'
import {maxPendingJobs, runDue} from './scheduler.mjs'

const env = {...process.env, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
  GIT_AUTHOR_NAME:'t', GIT_AUTHOR_EMAIL:'t@example.com', GIT_COMMITTER_NAME:'t', GIT_COMMITTER_EMAIL:'t@example.com'}
for (const name of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR']) delete env[name]
const git = (cwd,...args) => execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:'pipe'}).trim()
const commit = async (cwd,file,text) => {
  await writeFile(join(cwd,file),text)
  git(cwd,'add','.')
  git(cwd,'commit','-qm','change ' + file)
}

/** A bare origin, the checkout the agent works in with one commit of its own, and another one that moves the base. */
async function repositories(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-base-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  const origin = join(root,'sample.git'), work = join(root,'work'), other = join(root,'other')
  git(root,'init','-q','--bare','-b','main',origin)
  git(root,'clone','-q',origin,other)
  await writeFile(join(other,'shared.txt'),'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n')
  git(other,'add','.')
  git(other,'commit','-qm','start')
  git(other,'push','-q','origin','HEAD:main')
  git(root,'clone','-q',origin,work)
  git(work,'checkout','-qb','task')
  await commit(work,'shared.txt','mine\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n')
  const move = async (file,text) => { await commit(other,file,text); git(other,'push','-q','origin','HEAD:main') }
  return {root, work, move}
}

const line = (path,base = 'main') => 'CREW_BASE: ' + JSON.stringify({path,base})

test('the drift of a checkout decides between up to date, behind, overlapping and unread', async t => {
  const {work,move} = await repositories(t)
  const [repository] = await readBaseRecords([line(work)])
  const measure = () => measureBases([repository])
  let result = await measure()
  const [first] = result.base.repositories
  assert.deepEqual([first.name,first.behind,first.overlap,result.stale.length],['sample',0,0,0])
  assert.equal(first.headSha,git(work,'rev-parse','HEAD'))
  assert.match(first.patchId,/^[a-f0-9]{40}$/)
  assert.ok(!JSON.stringify(result.base).includes(work))
  await move('other.txt','x\n')
  result = await measure()
  assert.deepEqual([result.base.repositories[0].behind,result.base.repositories[0].overlap,result.stale.length],[1,0,0])
  await move('shared.txt','one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\ntheirs\n')
  result = await measure()
  assert.deepEqual(result.stale,[{repository:'sample',base:'main',files:['shared.txt']}])
  // The base merged in: another merge base, the same patch.
  git(work,'merge','-q','--no-edit','origin/main')
  result = await measure()
  const [merged] = result.base.repositories
  assert.deepEqual([merged.behind,merged.overlap,merged.mergeBase === first.mergeBase],[0,0,false])
  git(work,'remote','set-url','origin',join(work,'missing.git'))
  const [unread] = (await measure()).base.repositories
  assert.deepEqual(unread,{name:'missing',id:unread.id,unread:true})
})

test('repositories that share a name are told apart, whatever credentials their remote carries', async t => {
  const {work} = await repositories(t)
  const identify = async url => {
    git(work,'remote','set-url','origin',url)
    // Nothing listens there, so the entry is unread and still says which repository it is.
    const [{name,id}] = (await measureBases([{path:work,base:'main'}])).base.repositories
    assert.match(id,/^[a-f0-9]{16}$/)
    return {name,id}
  }
  const first = await identify('https://127.0.0.1:1/team-a/api.git')
  const second = await identify('https://127.0.0.1:1/team-b/api.git')
  assert.deepEqual([first.name,second.name],['api','api'])
  assert.notEqual(first.id,second.id)
  assert.deepEqual(await identify('https://user:token@127.0.0.1:1/team-a/api'),first)
})

test('records that name no usable checkout are refused', async t => {
  const {root,work} = await repositories(t)
  await mkdir(join(work,'inner'))
  const bad = [[], [line('work')], [line(work,'--upload-pack=x')], [line(work,'a..b')], [line(work),line(work)],
    [line(join(work,'inner'))], [line(root)], ['CREW_BASE: ' + JSON.stringify({path:work,base:'main',extra:1})],
    ['CREW_BASE ' + work], Array.from({length:6},() => line(work))]
  for (const records of bad) await assert.rejects(readBaseRecords(records),undefined,JSON.stringify(records))
})

test('the setting is left out of a policy without it and names a known stage', () => {
  assert.ok(!Object.hasOwn(parseFlowPolicy({},['dev']),'baseSync'))
  assert.deepEqual(parseFlowPolicy({baseSync:{stage:'dev'}},['dev']).baseSync,{stage:'dev'})
  for (const baseSync of [{}, {stage:'nope'}, {stage:'dev',extra:1}, 'dev'])
    assert.throws(() => parseFlowPolicy({baseSync},['dev']),/Invalid flow policy/)
})

const task = 'sample-42'
const stages = [{status:'dev',agent:'developer'},{status:'review',agent:'reviewer'}]

async function flow(t, flowPolicy) {
  const git_ = await repositories(t)
  const workspace = join(git_.root,'project'), state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  if (flowPolicy) await writeJson(join(state,'workflow.json'),{flowPolicy})
  const dagu = await mockDagu(t,state)
  for (const role of ['developer','reviewer']) await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  const options = {workspace,state,flow:'delivery',task,prompt:'Private task description'}
  await saveFlow({...options,mode:'create',steps:stages,after:[]})
  await startFlow(options)
  const dispatched = []
  const tick = async (answer,beforeAdvance) => {
    await runDue({state, now:() => Date.now()+1000, identity:async () => ({started:'fixture'}), dispatch:async job => {
      dispatched.push(job)
      const {session,agent} = job.target, sessionId = job.nativeId ?? randomUUID()
      const pid = 2147483647 - dispatched.length, label = 'claude-' + sessionId.slice(0,8)
      await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume:false,flowJobId:job.id})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
      const suffix = ' executor=process model=' + job.target.model + ' execution=' + randomUUID() + '\n'
      await appendFile(join(state,'live.log'),row+'START'+suffix+row+'END exit=0'+suffix)
      await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),answer)
      return {session,sessionId,pid}
    }})
    await beforeAdvance?.()
    await advanceFlows(state)
  }
  const view = async () => (await flowViews(state))[0]
  return {...git_, state, tick, view, dispatched, dagu}
}

const done = (...lines) => ['Work done',...lines,'CREW_RESULT: OK',''].join('\n')
const theirs = count => 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\ntheirs' + count + '\n'
const agents = p => p.dispatched.map(job => job.target.agent)

test('an overlapping base sends dev back before review, at most twice', async t => {
  const p = await flow(t,{baseSync:{stage:'dev'}})
  for (const round of [1,2,3]) {
    await p.move('shared.txt',theirs(round))
    await p.tick(done(line(p.work)))
  }
  assert.deepEqual(agents(p),['developer','developer','developer'])
  assert.match(p.dispatched[0].prompt,/CREW_BASE:/)
  assert.doesNotMatch(p.dispatched[0].prompt,/sent this stage back/)
  assert.match(p.dispatched[1].prompt,/sent this stage back.*shared\.txt/)
  await p.tick(done())
  assert.deepEqual(agents(p).slice(3),['reviewer'])
  assert.ok(!p.dispatched[3].prompt.includes('CREW_BASE'))
  assert.ok(!p.dispatched[3].prompt.includes(p.work))
  const run = await p.view()
  assert.deepEqual(run.timeline.filter(event => ['base-refresh','succeeded','returned'].includes(event.event)).map(event =>
    [event.event,event.base?.repositories[0].overlap]),
  [['base-refresh',1],['base-refresh',1],['succeeded',1],['succeeded',1]])
  assert.ok(!JSON.stringify(run).includes(p.work))
})

test('a refresh that cannot be queued yet waits for the next pass', async t => {
  const p = await flow(t,{baseSync:{stage:'dev'}})
  const pending = join(p.state,'scheduler','pending')
  const fillers = Array.from({length:maxPendingJobs},(_,i) => join(pending,'filler-' + i + '.json'))
  const outages = {
    'Dagu unavailable': [() => { p.dagu.offline = true }, () => { p.dagu.offline = false }],
    'queue full': [() => Promise.all(fillers.map(path => writeFile(path,'{}'))), () => Promise.all(fillers.map(path => rm(path)))],
  }
  let round = 0
  for (const [name,[fail,recover]] of Object.entries(outages)) {
    await p.move('shared.txt',theirs(++round))
    await p.tick(done(line(p.work)),fail)
    const waiting = await p.view()
    assert.equal(waiting.status,'running',name)
    assert.equal(waiting.timeline.filter(event => event.event === 'base-refresh').length,round-1,name)
    await recover()
    await advanceFlows(p.state)
    const run = await p.view()
    assert.equal(run.status,'queued',name)
    assert.equal(run.timeline.filter(event => event.event === 'base-refresh').length,round,name)
  }
  await p.tick(done(line(p.work)))
  assert.deepEqual(agents(p),['developer','developer','developer'])
})

test('a stage without base lines is blocked and can be retried', async t => {
  const p = await flow(t,{baseSync:{stage:'dev'}})
  await p.tick(done())
  const run = await p.view()
  assert.deepEqual([run.status,run.reason,run.canRetry],['blocked',badBaseLines,true])
})

test('under strict policy the base lines go before the evidence line', async t => {
  const p = await flow(t,{strict:true,allowStandalone:false,baseSync:{stage:'dev'}})
  await p.tick(done(line(p.work),'CREW_EVIDENCE: {"summary":"Ready"}'))
  await p.tick(done('CREW_EVIDENCE: {"summary":"Fine"}'))
  assert.deepEqual(agents(p),['developer','reviewer'])
})

test('insights tells the re-runs only the base caused from those where the work changed too', () => {
  const doc = {session:'sample-1', policy:{baseSync:{stage:'dev'}}, steps:[{status:'dev'},{status:'review'}]}
  let at = 0
  const event = (id,step,name,measured) => ({attemptId:id, jobId:id, step, status:step === 1 ? 'dev' : 'review', event:name,
    at:new Date(Date.UTC(2026,0,1,0,at++)).toISOString(), ...(measured ? {base:{repositories:[{name:'sample',...measured}]}} : {})})
  const insights = timeline => buildInsights({rules:loadRules(), files:[{path:'flows/sample-1.json',
    raw:Buffer.from(JSON.stringify({...doc,timeline}))}]})
  const result = insights([
    event('a',1,'base-refresh',{mergeBase:'0',patchId:'p'}),
    event('b',1,'succeeded',{mergeBase:'1',patchId:'p'}),
    event('c',2,'rejected',{mergeBase:'1',patchId:'p'}),
    event('d',2,'rejected',{mergeBase:'2',patchId:'p'}),
    event('e',2,'rejected',{mergeBase:'3',patchId:'q'}),
    event('f',2,'succeeded'),
  ])
  assert.deepEqual(result.baseDrift,{reruns:3,baseOnly:1,mixed:1,withoutData:1,refreshes:1})
  assert.equal(result.stages.dev.firstPass.passed,1)
  assert.match(renderMarkdown(result),/## Base drift/)
  assert.ok(!Object.hasOwn(insights([event('a',1,'succeeded'),event('b',2,'succeeded')]),'baseDrift'))
  // The last stage records `completed` and a spent return limit records `blocked` on the attempt that gave the result.
  for (const [result,after] of [['succeeded','completed'],['rejected','blocked']]) {
    const ended = insights([
      event('a',2,'rejected',{mergeBase:'1',patchId:'p'}),
      event('b',2,result,{mergeBase:'2',patchId:'p'}),
      event('b',2,after),
    ])
    assert.deepEqual([ended.baseDrift.reruns,ended.baseDrift.baseOnly],[1,1],after)
  }
})

test('insights counts no re-run for a CI wait, and compares repositories that share a name one to one', () => {
  const doc = {session:'sample-1', policy:{baseSync:{stage:'dev'}}, steps:[{status:'dev'},{status:'review'}]}
  const base = {repositories:[{name:'api',id:'a',mergeBase:'1',patchId:'p'},{name:'api',id:'b',mergeBase:'2',patchId:'q'}]}
  let at = 0
  const event = (id,name,extra) => ({attemptId:id, jobId:id, step:2, status:'review', event:name,
    at:new Date(Date.UTC(2026,0,1,0,at++)).toISOString(), ...extra})
  const drift = timeline => buildInsights({rules:loadRules(), files:[{path:'flows/sample-1.json',
    raw:Buffer.from(JSON.stringify({...doc,timeline}))}]}).baseDrift
  const waited = drift([event('a','waiting-ci'), event('a','ci-result',{reason:'passed'}), event('b','succeeded',{base})])
  assert.equal(waited.reruns,0)
  const again = drift([event('a','rejected',{base}), event('b','succeeded',{base})])
  assert.deepEqual([again.reruns,again.baseOnly,again.mixed,again.withoutData],[1,0,0,0])
  const moved = {name:'api',id:'a',mergeBase:'3',patchId:'p'}
  const fewer = drift([event('a','rejected',{base}), event('b','succeeded',{base:{repositories:[moved]}})])
  assert.deepEqual([fewer.reruns,fewer.baseOnly,fewer.mixed,fewer.withoutData],[1,0,0,1])
})

test('without the setting nothing is asked or recorded', async t => {
  const p = await flow(t)
  await p.tick(done())
  await p.tick(done())
  assert.ok(p.dispatched.every(job => !job.prompt.includes('CREW_BASE')))
  assert.ok((await p.view()).timeline.every(event => !Object.hasOwn(event,'base')))
})
