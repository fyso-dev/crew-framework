// The pull request feed. GitHub is two stubbed readers, Dagu a fixture and Factory the records its stage leaves.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

import {pullRequestPolicy, validation} from '../factory/test-support/flow.js'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {writeSnapshot} from './factory-state.mjs'
import {discardFlow} from './flows.mjs'
import {describeFeed, feedNews, runFeed} from './pr-feed.mjs'
import {startEtendoTicket} from './start-ticket.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const sha = letter => letter.repeat(40)
const repo = 'etendo-ai/etendo_schema_forge'
const url = (number, name = repo) => `https://github.com/${name}/pull/${number}`
const settings = {project:{owner:'etendo-ai',number:3},statuses:['Requiere humano','Completado'],assignee:'Owner',
  flow:'validate',repositories:{[repo]:'schema-forge'}}

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-pr-feed-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  await exec(process.execPath,[cli,'init'],{cwd:root})
  const state = join(root,'.crew')
  await writeFile(join(state,'pr-feed.json'),JSON.stringify(settings))
  return {root,state}
}

/** A board and its pull requests, as the two readers return them. Both can be edited between or during passes. */
function github(cards) {
  const board = cards.map((card,position) => ({id:'card-' + position,type:'Issue',state:'OPEN',status:'Completado',
    assignees:['owner'],position,...card,prs:(card.prs ?? []).map(pr => ({repo,state:'OPEN',draft:false,head:sha('a'),
      headBranch:'feature/ETP-' + pr.number,title:'Change',crossRepository:false,...pr,url:url(pr.number,pr.repo)}))}))
  const reads = {board:0,pulls:0,onBoard:null,onPull:null}
  return {board,reads,
    pr:number => board.flatMap(card => card.prs).find(pr => pr.number === number),
    readBoard:async () => {
      await reads.onBoard?.(++reads.board)
      // Board evidence has no branch, title or fork flag.
      return structuredClone(board).map(card => ({...card,
        prs:card.prs.map(({headBranch,title,crossRepository,...pr}) => pr)}))
    },
    readPullRequest:async reference => {
      await reads.onPull?.(++reads.pulls)
      return structuredClone(board.flatMap(card => card.prs).find(pr => pr.number === reference.number))
    },
  }
}

const listing = async root => (await readdir(root,{recursive:true})).sort()
const stored = async state => JSON.parse(await readFile(join(state,'pr-feed','state.json'),'utf8'))

test('only an open pull request of an eligible card, in a mapped repository and naming one ticket, is chosen', async t => {
  const {root,state} = await workspace(t)
  const run = cards => {
    const source = github(cards)
    return runFeed({workspace:root,state,dryRun:true,...source,start:() => assert.fail('a dry run starts nothing')})
  }
  const one = (pr = {}, card = {}) => [{...card,prs:[{number:1,...pr}]}]
  const rows = [
    ['eligible',one(),1],
    ['closed card with an open pull request',one({},{state:'CLOSED'}),1],
    ['same key in branch and title',one({headBranch:'feature/etp-5',title:'ETP-5: change'}),1],
    ['another column',one({},{status:'Dev'}),null],
    ['another assignee',one({},{assignees:['someone']}),null],
    ['pull request card',one({},{type:'PullRequest'}),null],
    ['draft',one({draft:true}),null,/borrador/],
    ['fork',one({crossRepository:true}),null,/fork/],
    ['closed',one({state:'CLOSED'}),null,/cerrado/],
    ['merged',one({state:'MERGED'}),null,/fusionado/],
    ['unmapped repository',one({repo:'etendo-ai/other'}),null,/repositorio/],
    ['no ticket key',one({headBranch:'feature/thing',title:'ETP5 and XETP-6'}),null,/ni la rama ni el título/],
    ['two ticket keys',one({headBranch:'feature/ETP-5',title:'ETP-6'}),null,/varias tareas: ETP-5, ETP-6/],
    ['two pull requests in a card',[{prs:[{number:1,draft:true},{number:2}]}],2,/borrador/],
    ['same pull request in two cards',[{prs:[{number:1,draft:true}]},{prs:[{number:1,draft:true}]}],null,/borrador/],
    ['first configured column first',[{prs:[{number:1}]},{status:'Requiere humano',prs:[{number:2}]}],2],
    ['board order inside a column',[{position:4,prs:[{number:1}]},{position:2,prs:[{number:2}]}],2],
  ]
  const before = await listing(root)
  for (const [name,cards,chosen,reason] of rows) {
    const result = await run(cards)
    assert.equal(result.pullRequest?.number ?? null,chosen,name)
    assert.equal(result.result,chosen ? 'started' : 'nothing',name)
    assert.equal(result.skipped.length,reason ? 1 : 0,name)
    if (reason) assert.match(result.skipped[0].reason,reason,name)
  }
  assert.deepEqual(await listing(root),before,'a dry run creates nothing')
})

test('a pass starts nothing when what it read changed, a start is refused, GitHub fails or the autopilot is on', async t => {
  const {root,state} = await workspace(t)
  const started = []
  const start = async input => {
    if (input.pullRequest === 1) throw Error('Task or session already reserved by a flow')
    if (input.pullRequest === 2) return {status:'failed',reason:'bin/worktree failed.\u001b[31m'}
    started.push(input)
    return {sessionId:'run-' + input.pullRequest}
  }
  const two = () => github([{prs:[{number:3}]}])
  const pass = (source, extra = {}) => runFeed({workspace:root,state,...source,start,...extra})

  for (const [name,edit,reason] of [
    ['status',source => { source.reads.onBoard = read => { if (read === 2) source.board[0].status = 'Dev' } },/tarjeta cambió/],
    ['assignee',source => { source.reads.onBoard = read => { if (read === 2) source.board[0].assignees = [] } },/tarjeta cambió/],
    ['head',source => { source.reads.onPull = read => { if (read === 2) source.pr(3).head = sha('b') } },/PR cambió/],
  ]) {
    const source = two()
    edit(source)
    const result = await pass(source)
    assert.equal(result.result,'nothing',name)
    assert.match(result.skipped[0].reason,reason,name)
  }
  assert.deepEqual(started,[])

  await mkdir(join(state,'autopilot'))
  const off = join(state,'autopilot','switch.json')
  for (const [content,on] of [['{"enabled":true}',true],['not json',true],['{}',true],['{"enabled":false}',false]]) {
    await writeFile(off,content)
    assert.equal((await pass(two(),{dryRun:true})).result,on ? 'autopilot-on' : 'started',content)
  }
  await rm(off)
  await symlink(join(state,'pr-feed.json'),off)
  assert.equal((await pass(two())).result,'autopilot-on','a link cannot be read')
  await rm(off)

  const refused = await pass(github([{prs:[{number:1},{number:2},{number:3}]}]))
  assert.equal(refused.result,'started')
  assert.equal(refused.pullRequest.number,3)
  assert.deepEqual(refused.skipped.map(item => item.reason),
    ['Crew no lo inició: La tarea ya está reservada por un flujo.','Crew no lo inició: bin/worktree failed. [31m'])
  assert.deepEqual([started[0].ticket,started[0].repository,started[0].flow,started[0].replaceCompleted],
    ['ETP-3','schema-forge','validate',true])

  // Nothing is left of that run, so the next pass reads the board again, and GitHub fails.
  const before = await readFile(join(state,'pr-feed','state.json'))
  const down = two()
  down.reads.onPull = () => { throw Error('GitHub did not answer') }
  await assert.rejects(pass(down),/GitHub did not answer/)
  down.reads.onBoard = () => { throw Error('board unreadable') }
  await assert.rejects(pass(down),/board unreadable/)
  assert.deepEqual(await readFile(join(state,'pr-feed','state.json')),before)
  assert.equal(started.length,1)

  await rm(join(state,'pr-feed','state.json'))
  await symlink(join(state,'pr-feed.json'),join(state,'pr-feed','state.json'))
  await assert.rejects(pass(two()),/enlace simbólico/)
  for (const change of [{extra:1},{statuses:[]},{statuses:['a"b']},{assignee:undefined},{repositories:{[repo]:'elsewhere'}},
    {project:{owner:'etendo-ai',number:0}}]) {
    await writeFile(join(state,'pr-feed.json'),JSON.stringify({...settings,...change}))
    await assert.rejects(pass(two()),/pr-feed\.json no es válido/,JSON.stringify(change))
  }
})

test('one run at a time, until a new head: validated, published, rejected and interrupted starts', async t => {
  const {root,state} = await workspace(t)
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(join(root,'bin'),{recursive:true})
  await mockDagu(t,state)
  await writeFile(join(state,'agents','developer.md'),'# Developer')
  await writeFile(join(state,'flows.json'),JSON.stringify({validate:{steps:[{status:'dev',agent:'developer',engine:'factory'}],
    after:[]}}))
  await writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{pullRequest:{task:{
    scope:{allow:['src/**'],protected:['package.json']},checks:[['true']],pullRequest:pullRequestPolicy(),
    workflow:{flow:validation()}}}}}}))
  await writeFile(join(root,'bin','worktree'),'#!/bin/sh\nset -eu\nfor repo in "worktrees/$1" "worktrees/$1/schema-forge"; do\n' +
    '  mkdir -p "$repo"\n  git -C "$repo" init -q\n' +
    '  git -C "$repo" -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm Baseline\ndone\n',{mode:0o700})
  const source = github([{prs:[{number:7}]}])
  let starts = 0
  const pass = (extra = {}) => runFeed({workspace:root,state,...source,
    start:input => { starts++; return startEtendoTicket(input) },...extra})
  const path = join(state,'flows','ETP-7.json')
  const run = async () => JSON.parse(await readFile(path,'utf8'))
  const change = async fields => writeFile(path,JSON.stringify({...await run(),...fields}))
  // What the Factory stage leaves when it ends.
  const complete = async pull => {
    const current = await run()
    await writeSnapshot(state,{task:'ETP-7',attemptId:current.jobId,finished:true,pullRequest:{number:7,url:url(7),...pull}})
    await change({status:'completed'})
  }

  const [first,second] = await Promise.all([pass(),pass()])
  assert.deepEqual([first.result,second.result].sort(),['busy','started'])
  assert.equal(starts,1)
  assert.equal((await pass()).result,'in-progress')
  await change({status:'approval'})
  const waiting = await pass()
  assert.deepEqual([waiting.result,waiting.needsPerson,waiting.changed],['needs-person',true,true])
  assert.deepEqual(feedNews(waiting),['Requiere tu atención: PR ' + repo + '#7 (ETP-7): espera la aprobación del plan.'])
  const same = await pass()
  assert.equal(same.changed,false)
  assert.deepEqual([describeFeed(same),feedNews(same)],[['Sin cambios desde la pasada anterior.'],[]])

  // A correction that Crew pushed is the new head, and it is not validated again.
  await complete({head:sha('a'),validated:sha('b'),pushed:true})
  source.pr(7).head = sha('b')
  const published = await pass()
  assert.deepEqual([published.result,published.settled.outcome],['nothing','published'])
  assert.deepEqual(feedNews(published),['PR ' + repo + '#7 (ETP-7) corregido y publicado.'])
  assert.match(published.skipped[0].reason,/corrección que publicó Crew/)
  assert.equal(starts,1)

  // New commits make it eligible again, and the completed run gives way.
  source.pr(7).head = sha('c')
  assert.equal((await pass()).result,'started')
  assert.equal((await readdir(join(state,'flows','completed'))).length,1)
  await complete({head:sha('c'),validated:sha('c'),pushed:false})
  const validated = await pass()
  assert.equal(validated.settled.outcome,'validated')
  assert.match(validated.skipped[0].reason,/ya se validó/)
  assert.equal(starts,2)

  // The process died after the intent: the run it created is adopted, and one that never existed is started once.
  source.pr(7).head = sha('d')
  // The completed run still in place validated this pull request too, but it is not the run of that intent.
  await writeFile(join(state,'pr-feed','state.json'),JSON.stringify({...await stored(state),active:{repository:repo,number:7,
    head:sha('d'),ticket:'ETP-7',startedAt:new Date().toISOString(),previous:(await run()).dagu.runId}}))
  const retried = await pass()
  assert.deepEqual([retried.result,retried.settled],['started',undefined])
  const {active,...rest} = await stored(state)
  const {runId,...intent} = active
  assert.ok(intent.previous && intent.previous !== runId)
  const lose = () => writeFile(join(state,'pr-feed','state.json'),JSON.stringify({...rest,active:intent}))
  await lose()
  assert.equal((await pass()).result,'in-progress')
  assert.equal((await stored(state)).active.runId,runId)
  assert.equal(starts,3)
  await change({status:'blocked',reason:'Cambió la rama'})
  await discardFlow({state,task:'ETP-7',attemptId:(await run()).jobId})
  const rejected = await pass()
  assert.equal(rejected.settled.outcome,'rejected')
  assert.match(rejected.skipped[0].reason,/una persona rechazó/)
  assert.deepEqual(feedNews(rejected),[])

  source.pr(7).head = sha('e')
  await lose()
  assert.equal((await pass()).result,'started','an intent without a run is selected again')
  assert.equal(starts,4)

  // Completed with no record of Factory: nothing says it is good, so a person looks and it is not repeated.
  await change({status:'completed'})
  const unproven = await pass()
  assert.deepEqual([unproven.settled.outcome,unproven.needsPerson,starts],['blocked',true,4])
  assert.match(feedNews(unproven)[0],/sin un registro de validación/)
})
