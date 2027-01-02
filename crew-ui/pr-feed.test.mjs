// The pull request feed. GitHub is two stubbed readers, Dagu a fixture and Factory the records its stage leaves.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

import {pullRequestPolicy, validation} from '../factory/test-support/flow.js'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {setSwitch} from './autopilot.mjs'
import {writeSnapshot} from './factory-state.mjs'
import {etendoFactoryTarget, factoryPolicy, factoryRepositories} from './factory-target.mjs'
import {discardFlow, flowViews, relaunchFlow, startFlow, stopFlow} from './flows.mjs'
import {describeFeed, noteFailure, runFeed} from './pr-feed.mjs'
import {startEtendoTicket} from './start-ticket.mjs'
import {acquireLock} from './task-locks.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const sha = letter => letter.repeat(40)
const repo = 'etendo-ai/etendo_schema_forge'
const url = (number, name = repo) => `https://github.com/${name}/pull/${number}`
const settings = {project:{owner:'etendo-ai',number:3},statuses:['Requiere humano','Completado'],assignee:'Owner',
  flow:'validate',repositories:{[repo]:'schema-forge'}}

const factoryStep = {status:'dev',agent:'developer',engine:'factory'}
const flows = {validate:{steps:[factoryStep],after:[]},
  two:{steps:[factoryStep,{status:'review',agent:'developer'}],after:[]}}
const task = {scope:{allow:['src/**'],protected:['package.json']},checks:[['true']]}
const factory = {repositories:{'schema-forge':{task,
  pullRequest:{task:{...task,pullRequest:{...pullRequestPolicy(),repository:repo},workflow:{flow:validation()}}}}}}
// The four repositories bin/worktree prepares, as a project declares them.
const repositoryNames = {core:'etendo-ai/etendo_core','schema-forge':repo,
  schema_forge_core:'etendo-ai/schema_forge_core','modules/com.etendoerp.go':'etendo-ai/com.etendoerp.go'}
const definitions = Object.entries(factoryRepositories)
  .map(([name,path]) => ({repo:repositoryNames[name],path,base:'main'}))
const card = number => 'https://github.com/' + repo + '/issues/' + number
const queued = ticket => ({ticket,repository:'schema-forge',brief:'.crew/pr-feed/briefs/' + ticket + '.md'})

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-pr-feed-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  await exec(process.execPath,[cli,'init'],{cwd:root})
  const state = join(root,'.crew')
  await writeFile(join(state,'pr-feed.json'),JSON.stringify(settings))
  await mkdir(join(state,'agents'),{recursive:true})
  await writeFile(join(state,'agents','developer.md'),'# Developer')
  await writeFile(join(state,'flows.json'),JSON.stringify(flows))
  await writeFile(join(state,'factory.json'),JSON.stringify(factory))
  await writeFile(join(state,'repositories.json'),JSON.stringify({repositories:definitions}))
  return {root,state}
}

const gitIn = (cwd, ...args) =>
  exec('git',['-C',cwd,'-c','user.name=Test','-c','user.email=test@example.invalid',...args])

/**
 * bin/worktree, which notes each creation it runs and fails half way while a file named `broken` is there. As the real
 * one, it adds a worktree from the source checkout of each repository, cloned here from a local origin.
 */
async function worktreeCommand(root) {
  for (const name of Object.keys(factoryRepositories)) {
    const origin = join(root,'origins',name)
    await mkdir(origin,{recursive:true})
    await gitIn(origin,'init','-q','-b','main')
    await gitIn(origin,'commit','--allow-empty','-qm','Baseline')
    await exec('git',['clone','-q',origin,join(root,'sources',name)])
  }
  await mkdir(join(root,'bin'),{recursive:true})
  const pairs = Object.entries(factoryRepositories)
    .map(([name,path]) => '"' + name + ':worktrees/$1' + (path === '.' ? '' : '/' + path) + '"')
  await writeFile(join(root,'bin','worktree'),'#!/bin/sh\nset -eu\necho "$1" >> attempts\n' +
    'if test -e broken; then mkdir -p "worktrees/$1"; exit 1; fi\n' +
    'if test -e "broken-$1"; then exit 1; fi\n' +
    'for pair in ' + pairs.join(' ') + '; do\n  path="${pair#*:}"\n' +
    '  test -e "$path/.git" || git -C "sources/${pair%%:*}" worktree add -q --detach "$PWD/$path" origin/main\ndone\n',
    {mode:0o700})
}

/** Factory's record of the stage of a run, with the plan it produced. */
const planned = (state, run) =>
  writeSnapshot(state,{task:run.task,attemptId:run.jobId,finished:true,plan:'Add the change'})

/** A board and its pull requests, as the two readers return them. Both can be edited between or during passes. */
function github(cards) {
  const board = cards.map((card,position) => ({id:'card-' + position,type:'Issue',state:'OPEN',status:'Completado',
    assignees:['owner'],position,url:'https://github.com/' + repo + '/issues/' + (100 + position),title:'Card',...card,
    prs:(card.prs ?? []).map(pr => ({repo,state:'OPEN',draft:false,head:sha('a'),
      headBranch:'feature/ETP-' + pr.number,title:'Change',crossRepository:false,...pr,url:url(pr.number,pr.repo)}))}))
  const reads = {board:0,pulls:0,onBoard:null,onPull:null}
  return {board,reads,
    pr:number => board.flatMap(card => card.prs).find(pr => pr.number === number),
    readBoard:async () => {
      // Counted apart: an optional call does not evaluate its argument.
      reads.board++
      await reads.onBoard?.(reads.board)
      // Board evidence has no branch, title or fork flag.
      return structuredClone(board).map(card => ({...card,
        prs:card.prs.map(({headBranch,title,crossRepository,...pr}) => pr)}))
    },
    readPullRequest:async reference => {
      reads.pulls++
      await reads.onPull?.(reads.pulls)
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
  const started = [], intents = []
  const start = async input => {
    intents.push([input.pullRequest,(await stored(state).catch(() => null))?.active?.number])
    if (input.pullRequest === 1) throw Error('Task or session already reserved by a flow')
    if (input.pullRequest === 2) return {status:'failed',reason:'Nothing was created.\u001b[31m'}
    started.push(input)
    return {sessionId:'run-' + input.pullRequest}
  }
  const two = () => github([{prs:[{number:3}]}])
  const pass = (source, extra = {}) => runFeed({workspace:root,state,...source,start,notify:() => true,...extra})

  for (const [name,edit,reason] of [
    ['status',source => { source.reads.onBoard = read => { if (read === 2) source.board[0].status = 'Dev' } },/tarjeta cambió/],
    ['assignee',source => { source.reads.onBoard = read => { if (read === 2) source.board[0].assignees = [] } },/tarjeta cambió/],
    ['head',source => { source.reads.onPull = read => { if (read === 2) source.pr(3).head = sha('b') } },/PR cambió/],
    ['closed',source => { source.reads.onPull = read => { if (read === 2) source.pr(3).state = 'CLOSED' } },/PR cambió/],
    ['draft',source => { source.reads.onPull = read => { if (read === 2) source.pr(3).draft = true } },/PR cambió/],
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
  const unreadable = await pass(two())
  assert.deepEqual([unreadable.result,unreadable.needsPerson],['autopilot-on',true],'a link cannot be read')
  assert.deepEqual(unreadable.news,['No se inicia nada: no se puede leer .crew/autopilot/switch.json: corrígelo o bórralo.'])
  assert.deepEqual((await pass(two())).news,[])
  await rm(off)

  // Every candidate refused is said, once: otherwise a broken setting looks like an empty board.
  const none = () => github([{prs:[{number:1},{number:2}]}])
  const all = await pass(none())
  assert.deepEqual([all.result,all.count,all.needsPerson,all.changed],['refused',2,true,true])
  assert.deepEqual(all.news,['2 PRs no se pudieron iniciar. El primer motivo: La tarea ya está reservada por un flujo.'])
  assert.deepEqual((await pass(none())).news,[])
  assert.deepEqual((await pass(github([{prs:[{number:1},{number:2},{number:4,draft:true}]}]))).news,[],
    'an unrelated draft is not news')
  // A failure is told once while it lasts. A completed pass ends it, even while the refusal it keeps silent remains.
  const failures = []
  const fail = () => noteFailure(state,'La pasada falló: GitHub',text => failures.push(text))
  await fail()
  await fail()
  assert.equal(failures.length,1)
  assert.deepEqual((await pass(none())).news,[],'what still waits stays told')
  await fail()
  assert.equal(failures.length,2)

  const mixed = github([{prs:[{number:1},{number:2},{number:3}]}])
  const refused = await pass(mixed)
  assert.equal(mixed.reads.board,2,'the board is not read again for each candidate')
  assert.equal(refused.result,'started')
  assert.equal(refused.pullRequest.number,3)
  assert.deepEqual(refused.skipped.map(item => item.reason),
    ['Crew no lo inició: La tarea ya está reservada por un flujo.','Crew no lo inició: Nothing was created. [31m'])
  // Each intent was on disk before its start, so a pass that dies there leaves a trace.
  assert.ok(intents.length && intents.every(([number,written]) => number === written))
  assert.deepEqual([started[0].ticket,started[0].repository,started[0].flow,started[0].replaceCompleted],
    ['ETP-3','schema-forge','validate',true])

  // An ending is announced even when its pass dies after a refused start had written the state.
  await mkdir(join(state,'flows','completed'),{recursive:true})
  await writeFile(join(state,'flows','completed','ETP-9-gone.json'),JSON.stringify({task:'ETP-9'}))
  await writeFile(join(state,'pr-feed','state.json'),JSON.stringify({version:1,handled:{},active:{repository:repo,number:9,
    head:sha('a'),ticket:'ETP-9',runId:'gone',startedAt:new Date().toISOString()}}))
  const cut = github([{prs:[{number:1},{number:3}]}])
  cut.reads.onPull = read => { if (read === 3) throw Error('GitHub did not answer') }
  await assert.rejects(pass(cut),/GitHub did not answer/)
  assert.equal((await pass(github([]))).settled?.outcome,'blocked')
  assert.equal((await pass(github([]))).settled,undefined)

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
  await rm(join(state,'pr-feed','state.json'))
  const unread = two()
  await writeFile(join(root,'brief.md'),'Outside')
  await symlink(join(root,'brief.md'),join(state,'ETP-link'))
  await writeFile(join(state,'ETP-big'),'x'.repeat(1801))
  await writeFile(join(state,'ETP-empty'),' \n')
  for (const [change,message = /pr-feed\.json no es válido/] of [[{extra:1}],[{statuses:[]}],[{statuses:['a"b']}],
    [{assignee:undefined}],[{repositories:{[repo]:'elsewhere'}}],[{project:{owner:'etendo-ai',number:0}}],
    // The policy of another repository would validate a different pull request with the same number.
    [{repositories:{'etendo-ai/other':'schema-forge'}},/política de pull request en .* es de etendo-ai\/etendo_schema_forge/],
    [{repositories:{[repo]:'core'}},/Falta la política de pull request/],
    [{flow:'missing'},/no tiene el flujo missing/],[{flow:'two'},/exactamente una etapa/],
    [{tickets:null},/tickets necesita flow y queue/],
    [{tickets:{flow:'validate',queue:[],retry:true}},/solo admite además minFreeGb/],
    [{tickets:{flow:'validate',queue:[],minFreeGb:'6'}},/número de GB/],
    [{tickets:{flow:'validate',queue:[{...queued('ETP-1'),prompt:'x'}]}},/tickets\.queue/],
    [{tickets:{flow:'validate',queue:[queued('ETP-1'),queued('ETP-1')]}},/tickets\.queue/],
    [{tickets:{flow:'two',queue:[]}},/no puede ejecutar una tarea/],
    [{tickets:{flow:'validate',queue:[{...queued('ETP-1'),repository:'core'}]}},/Falta la política de Factory para core/],
    ...['ETP-none','ETP-link','ETP-big','ETP-empty'].map(name =>
      [{tickets:{flow:'validate',queue:[{...queued('ETP-1'),brief:'.crew/' + name}]}},/el brief .* dentro de \.crew/]),
    [{tickets:{flow:'validate',queue:[{...queued('ETP-1'),brief:'.crew/../brief.md'}]}},/el brief/]]) {
    await writeFile(join(state,'pr-feed.json'),JSON.stringify({...settings,...change}))
    await assert.rejects(pass(unread),message,JSON.stringify(change))
  }
  assert.equal(unread.reads.board,0,'a setting is refused before GitHub is read')
  await writeFile(join(state,'pr-feed.json'),
    JSON.stringify({...settings,repositories:{[repo.toUpperCase()]:'schema-forge'}}))
  assert.equal((await pass(two(),{dryRun:true})).result,'started')
})

test('one run at a time, until a new head: validated, published, rejected and interrupted starts', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  const source = github([{prs:[{number:7}]}])
  let starts = 0
  const pass = (extra = {}) => runFeed({workspace:root,state,...source,
    start:input => { starts++; return startEtendoTicket(input) },notify:() => true,...extra})
  const path = join(state,'flows','ETP-7.json')
  const run = async () => JSON.parse(await readFile(path,'utf8'))
  const change = async fields => writeFile(path,JSON.stringify({...await run(),...fields}))
  // What the Factory stage leaves when it ends.
  const complete = async pull => {
    const current = await run()
    await writeSnapshot(state,{task:'ETP-7',attemptId:current.jobId,finished:true,pullRequest:{number:7,url:url(7),...pull}})
    await change({status:'completed'})
  }

  // A person validated a head with `crew start`: the feed records it and does not repeat it.
  const hand = github([{prs:[{number:9}]}])
  await startEtendoTicket({workspace:root,state,ticket:'ETP-9',flow:'validate',repository:'schema-forge',pullRequest:9})
  const manual = join(state,'flows','ETP-9.json')
  const own = JSON.parse(await readFile(manual,'utf8'))
  await writeFile(manual,JSON.stringify({...own,status:'completed'}))
  const record = address => writeSnapshot(state,{task:'ETP-9',attemptId:own.jobId,finished:true,
    pullRequest:{number:9,url:address,head:sha('f'),validated:sha('a'),pushed:true}})
  // A record of the same number in another repository says nothing about this pull request.
  await record(url(9,'etendo-ai/other'))
  assert.equal((await pass({...hand,dryRun:true})).result,'started')
  await record(url(9))
  const byHand = await pass(hand)
  assert.deepEqual([byHand.result,byHand.settled,starts],['nothing',undefined,0])
  assert.match(byHand.skipped[0].reason,/corrección que publicó Crew/)
  assert.equal((await stored(state)).handled[repo + '#9'].outcome,'published')

  const [first,second] = await Promise.all([pass(),pass()])
  assert.deepEqual([first.result,second.result].sort(),['busy','started'])
  assert.equal(starts,1)
  assert.equal((await pass()).result,'in-progress')
  // Nothing moves a queued run without Crew: after half an hour somebody is told, once.
  await change({status:'queued'})
  const after = minutes => ({now:() => Date.now() + minutes * 60_000})
  assert.equal((await pass(after(29))).result,'in-progress')
  const stalled = await pass(after(31))
  assert.deepEqual([stalled.result,stalled.needsPerson,stalled.news.length],['needs-person',true,1])
  assert.match(stalled.news[0],/no avanza.*comprueba que Crew esté abierto/)
  assert.deepEqual((await pass(after(45))).news,[])
  // A running stage is given three hours, counted from whatever Factory wrote last.
  await change({status:'running'})
  assert.equal((await pass(after(179))).result,'in-progress')
  const quiet = await pass(after(181))
  assert.deepEqual([quiet.result,quiet.news.length],['needs-person',1])
  assert.match(quiet.news[0],/más de 3 horas/)
  const {jobId:attemptId} = await run()
  const request = 'flow-12345678-12345678-1234-1234-1234-123456789012'
  const stage = fields => writeSnapshot(state,{task:'ETP-7',attemptId,id:request,status:'running',action:null,...fields})
  await stage()
  const journal = join(root,'sources','schema-forge','.git','crew-runs')
  await mkdir(journal,{recursive:true})
  await writeFile(join(journal,request + '.jsonl'),'')
  const written = new Date(Date.now() + 170 * 60_000)
  await utimes(join(journal,request + '.jsonl'),written,written)
  assert.equal((await pass(after(181))).result,'in-progress','the journal shows an agent at work')
  // A pause is a person's: it keeps its own reason.
  await stage({action:'resume',reason:'En pausa'})
  assert.equal((await pass(after(600))).reason,'En pausa')
  assert.deepEqual((await pass(after(601))).news,[],'a pause is told once')
  await rm(join(state,'flows','factory','ETP-7.json'))
  await change({status:'approval'})
  const waiting = await pass()
  assert.deepEqual([waiting.result,waiting.needsPerson,waiting.changed],['needs-person',true,true])
  assert.deepEqual(waiting.news,['Requiere tu atención: PR ' + repo + '#7 (ETP-7): espera la aprobación del plan.'])
  const same = await pass()
  assert.equal(same.changed,false)
  assert.deepEqual([describeFeed(same),same.news],[['Sin cambios desde la pasada anterior.'],[]])
  // A retried attempt that waits again is news again.
  const {jobId} = await run()
  await change({jobId:randomUUID()})
  const retriedWait = await pass()
  assert.deepEqual([retriedWait.result,retriedWait.changed],['needs-person',true])
  await change({jobId})
  // Once nothing waits, the same wait coming back is told again.
  await change({status:'running'})
  assert.equal((await pass()).result,'in-progress')
  await change({status:'approval'})
  assert.equal((await pass()).news.length,1)

  // A correction that Crew pushed is the new head, and it is not validated again.
  await complete({head:sha('a'),validated:sha('b'),pushed:true})
  source.pr(7).head = sha('b')
  // A manual pass sees the ending, and the notification after it fails: it stays due until one is shown.
  const published = await pass({notify:undefined})
  assert.deepEqual([published.result,published.settled.outcome],['nothing','published'])
  assert.match(published.skipped[0].reason,/corrección que publicó Crew/)
  assert.equal(starts,1)
  const ending = ['PR ' + repo + '#7 (ETP-7) corregido y publicado.']
  for (const notify of [() => false,() => true]) assert.deepEqual((await pass({notify})).news,ending)
  assert.deepEqual((await pass()).news,[])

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
  // The process had died before saving the run id, and the owner discarded the run before the next pass.
  await lose()
  const rejected = await pass()
  assert.equal(rejected.settled.outcome,'rejected')
  assert.match(rejected.skipped[0].reason,/una persona rechazó/)
  assert.deepEqual(rejected.news,[])

  source.pr(7).head = sha('e')
  // Older runs of this pull request are not the one of a later intent.
  await writeFile(join(state,'pr-feed','state.json'),
    JSON.stringify({...rest,active:{...intent,startedAt:new Date().toISOString()}}))
  const again = await pass()
  assert.deepEqual([again.result,again.settled,starts],['started',undefined,4],'an intent without a run is selected again')

  // Completed with no record of Factory: nothing says it is good, so a person looks and it is not repeated.
  await change({status:'completed'})
  const unproven = await pass()
  assert.deepEqual([unproven.settled.outcome,unproven.needsPerson,starts],['blocked',true,4])
  assert.match(unproven.news[0],/sin un registro de validación/)
})

test('a failure after the worktree step holds the feed until the worktree or the pull request changes', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  await writeFile(join(root,'broken'),'')
  const source = github([{prs:[{number:7}]},{prs:[{number:8}]}])
  const pass = () => runFeed({workspace:root,state,...source,notify:() => true})
  const attempts = async () => (await readFile(join(root,'attempts'),'utf8')).trim().split('\n')
  const outcome = async () => { const done = await pass(); return [done.result,done.ticket,done.changed] }

  const failed = await pass()
  assert.deepEqual([failed.result,failed.ticket,failed.needsPerson],['failed','ETP-7',true])
  assert.match(failed.news[0],/^La pasada falló: .*ETP-7.*bin\/worktree failed/)
  // The next pass creates nothing, not even for another ticket, and does not repeat the notice.
  assert.deepEqual(await outcome(),['needs-person','ETP-7',false])
  assert.deepEqual(await attempts(),['ETP-7'])
  // New commits: tried again, over the partial worktree that is still there.
  source.pr(7).head = sha('b')
  assert.deepEqual((await outcome()).slice(0,2),['failed','ETP-7'])
  assert.deepEqual(await attempts(),['ETP-7'])
  // It left the columns, so the next one is tried.
  source.board[0].status = 'Dev'
  assert.deepEqual((await outcome()).slice(0,2),['failed','ETP-8'])
  // A person finished that worktree: the feed goes on with it.
  await rm(join(root,'broken'))
  await exec(join(root,'bin','worktree'),['ETP-8'],{cwd:root})
  assert.deepEqual((await outcome()).slice(0,2),['started','ETP-8'])
  assert.equal((await stored(state)).stuck,undefined)
})

test('a ticket that alone cannot get a worktree does not keep the others waiting', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  for (const ticket of ['ETP-7','ETP-8']) await writeFile(join(root,'broken-' + ticket),'')
  const source = github([{prs:[{number:7}]},{prs:[{number:8}]}])
  const pass = async (extra = {}) => {
    const done = await runFeed({workspace:root,state,...source,notify:() => true,...extra})
    return [done.result,done.ticket,done.news.length]
  }
  // One start per pass, the oldest failure first, and each failure told once although they alternate.
  for (const expected of [['failed','ETP-7',1],['failed','ETP-8',1],['failed','ETP-7',0],['failed','ETP-8',0]])
    assert.deepEqual(await pass(),expected)
  // One that never failed goes before both, although it is last on the board.
  source.board.push(...github([{prs:[{number:9}]}]).board.map(card => ({...card,id:'card-9',position:9})))
  assert.deepEqual(await pass(),['started','ETP-9',0])
  // A queued ticket that never failed goes before them too.
  await writeFile(join(state,'pr-feed.json'),
    JSON.stringify({...settings,tickets:{flow:'validate',queue:[queued('ETP-20')]}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  await writeFile(join(root,queued('ETP-20').brief),'Build it')
  source.board.push(...github([{ticket:'ETP-20'}]).board.map(card => ({...card,id:'card-20'})))
  const run = join(state,'flows','ETP-9.json')
  await writeFile(run,JSON.stringify({...JSON.parse(await readFile(run,'utf8')),status:'completed'}))
  assert.deepEqual((await pass({readOpenPulls:async () => []})).slice(0,2),['started','ETP-20'])
  const attempts = await readFile(join(root,'attempts'),'utf8')
  assert.deepEqual(attempts.trim().split('\n'),['ETP-7','ETP-8','ETP-7','ETP-8','ETP-9','ETP-20'])
})

test('the queue starts listed tickets one at a time, waits for a person, moves past a failure and replaces nothing', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  const queue = ['ETP-1','ETP-2','ETP-3','ETP-4','ETP-5','ETP-6','ETP-10','ETP-7','ETP-8'].map(queued)
  await writeFile(join(state,'pr-feed.json'),JSON.stringify({...settings,tickets:{flow:'validate',minFreeGb:6,queue}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  for (const {ticket,brief} of queue) await writeFile(join(root,brief),ticket + ': build it\n')
  await writeFile(join(root,'broken-ETP-10'),'')
  const merged = {number:40,state:'MERGED'}
  // ETP-9 is as eligible as the others and is not in the queue.
  const source = github([{ticket:'ETP-1'},{ticket:'ETP-2'},{ticket:'ETP-3'},{ticket:'ETP-4',prs:[merged]},
    {ticket:'ETP-5',state:'CLOSED'},{ticket:'ETP-6',prs:[{number:60,draft:true}]},{ticket:'ETP-9'},{ticket:'ETP-10'},
    {ticket:'ETP-7'},{ticket:'ETP-8'}])
  const prompts = []
  const pass = (extra = {}) => runFeed({workspace:root,state,...source,notify:() => true,freeBytes:() => 6 * 1024 ** 3,
    readOpenPulls:async () => [],
    start:input => { prompts.push([input.ticket,input.prompt]); return startEtendoTicket(input) },...extra})
  const path = ticket => join(state,'flows',ticket + '.json')
  const run = async ticket => JSON.parse(await readFile(path(ticket),'utf8'))
  const change = async (ticket, fields) => writeFile(path(ticket),JSON.stringify({...await run(ticket),...fields}))
  const attempts = async () => (await readFile(join(root,'attempts'),'utf8').catch(() => '')).split('\n').filter(Boolean)

  // What exists already: a run that ended, one that is still on disk and a session at work.
  await mkdir(join(state,'flows','completed'),{recursive:true})
  await writeFile(join(state,'flows','completed','ETP-1-old.json'),JSON.stringify({task:'ETP-1'}))
  await startEtendoTicket({workspace:root,state,ticket:'ETP-2',flow:'validate',repository:'schema-forge',prompt:'By hand'})
  await change('ETP-2',{status:'completed'})
  const own = await readFile(path('ETP-2'),'utf8')
  await mkdir(join(state,'operator-chat'),{recursive:true})
  await writeFile(join(state,'operator-chat','ETP-3.lock'),String(process.pid))
  await rm(join(root,'attempts'))

  source.board.push(...github([{prs:[{number:70}]}]).board.map(item => ({...item,id:'card-70'})))
  const before = await listing(root)
  const preview = await pass({dryRun:true})
  assert.deepEqual([preview.result,preview.pullRequest?.number],['started',70],'pull requests come first')
  assert.ok(preview.skipped.some(item => item.ticket === 'ETP-7' && /en cola, detrás de PR .*#70/.test(item.reason)))
  source.board.pop()
  const next = await pass({dryRun:true})
  assert.deepEqual([next.result,next.ticket],['started','ETP-10'])
  for (const [ticket,reason] of [['ETP-1',/ya tuvo un flujo/],['ETP-2',/ya tiene un flujo/],['ETP-3',/una sesión/],
    ['ETP-4',/fusionados/],['ETP-5',/cerrada/],['ETP-6',/PR abierto/],['ETP-7',/detrás de tarea ETP-10/]])
    assert.match(next.skipped.find(item => item.ticket === ticket)?.reason ?? '',reason,ticket)
  assert.deepEqual(await listing(root),before,'a dry run writes nothing')

  // Too little room on the worktrees volume: nothing starts, and it is said once.
  const full = () => pass({freeBytes:() => 5 * 1024 ** 3})
  const low = await full()
  assert.deepEqual([low.result,low.needsPerson,low.news.length],['needs-person',true,1])
  assert.match(low.news[0],/menos de 6 GB libres/)
  assert.deepEqual((await full()).news,[])
  assert.deepEqual(await attempts(),[])

  // A start that fails without leaving a worktree is told once, and the ticket goes after the others.
  const failed = await pass()
  assert.deepEqual([failed.result,failed.ticket],['failed','ETP-10'])
  assert.match(failed.news.join(),/no se pudo iniciar la tarea ETP-10: bin\/worktree failed/)

  const [first,second] = await Promise.all([pass(),pass()])
  assert.deepEqual([first.result,second.result].sort(),['busy','started'])
  assert.deepEqual(prompts.at(-1),['ETP-7','ETP-7: build it'])
  assert.equal((await pass()).result,'in-progress')
  await change('ETP-7',{status:'approval'})
  const waiting = await pass()
  assert.deepEqual([waiting.result,waiting.ticket,waiting.news.length],['needs-person','ETP-7',1])
  assert.deepEqual(await attempts(),['ETP-10','ETP-7'],'a plan to approve holds the queue')

  await planned(state,await run('ETP-7'))
  await change('ETP-7',{status:'blocked',reason:'Cambió la rama'})
  // Crew also blocks a run it cannot verify: its agent may still be at work.
  const session = join(state,'operator-chat','ETP-7.lock')
  await writeFile(session,String(process.pid))
  const alive = await pass()
  assert.deepEqual([alive.result,alive.ticket,alive.settled],['needs-person','ETP-7',undefined])
  assert.deepEqual(await attempts(),['ETP-10','ETP-7'])
  await rm(session)
  const moved = await pass()
  assert.deepEqual([moved.result,moved.ticket,moved.settled.outcome,moved.needsPerson],['started','ETP-8','blocked',true])
  assert.match(moved.news.join(),/Tarea ETP-7 bloqueada: Cambió la rama/)
  assert.equal((await run('ETP-7')).status,'blocked','the blocked run is kept')

  // A person retried the blocked one: it is waited for before anything else starts.
  await change('ETP-7',{status:'running'})
  await change('ETP-8',{status:'completed'})
  const resumed = await pass()
  assert.deepEqual([resumed.result,resumed.ticket,resumed.settled.outcome],['in-progress','ETP-7','completed'])
  assert.deepEqual(resumed.news,['Tarea ETP-8 terminada: revisa el resultado en Crew.'])
  await change('ETP-7',{status:'completed'})
  // The one that never ran is still due. A failure that leaves a partial worktree holds everything, pull requests too.
  await rm(join(root,'broken-ETP-10'))
  await writeFile(join(root,'broken'),'')
  const held = await pass()
  assert.deepEqual([held.result,held.ticket,held.settled.outcome],['failed','ETP-10','completed'])
  source.board.push(...github([{prs:[{number:70}]}]).board.map(item => ({...item,id:'card-70'})))
  const waits = await pass()
  assert.deepEqual([waits.result,waits.ticket,waits.news],['needs-person','ETP-10',[]])
  source.board.pop()
  assert.deepEqual(await attempts(),['ETP-10','ETP-7','ETP-8','ETP-10'])
  // A person finished that worktree: the ticket starts, as it was never started.
  await rm(join(root,'broken'))
  await exec(join(root,'bin','worktree'),['ETP-10'],{cwd:root})
  assert.deepEqual([(await pass()).ticket,(await stored(state)).stuck],['ETP-10',undefined])
  await change('ETP-10',{status:'completed'})

  const drained = await pass()
  assert.deepEqual([drained.result,drained.settled.outcome],['nothing','completed'])
  assert.match(describeFeed(drained).join('\n'),/tareas de la cola/)
  assert.match(drained.skipped.find(item => item.ticket === 'ETP-10').reason,/la cola ya la inició/)
  assert.deepEqual((await pass()).news,[])
  assert.equal(await readFile(path('ETP-2'),'utf8'),own)

  // A run that was there before is not taken over. One that this start wrote before failing is followed.
  await rm(join(state,'pr-feed','state.json'))
  await writeFile(join(state,'pr-feed.json'),
    JSON.stringify({...settings,tickets:{flow:'validate',queue:[queued('ETP-4')]}}))
  source.board[3].prs = []
  const written = createdAt => async input => {
    input.onWorktree()
    return {existing:true,factoryRepository:'schema-forge',dagu:{runId:'other'},createdAt:createdAt()}
  }
  const raced = await pass({start:written(() => '2000-01-01T00:00:00.000Z')})
  assert.deepEqual([raced.result,raced.refused[0].ticket],['refused','ETP-4'])
  assert.match(raced.news[0],/^1 tarea no se pudo iniciar/)
  const {active,tickets,stuck} = await stored(state)
  assert.deepEqual([active,tickets,stuck],[null,undefined,undefined])
  assert.equal((await pass({start:written(() => new Date().toISOString())})).result,'started')
  assert.equal((await stored(state)).active.ticket,'ETP-4')
})

test('a queued ticket with work or an open pull request of its own is not started', async t => {
  const {root,state} = await workspace(t)
  await worktreeCommand(root)
  const tickets = [11,12,13,14,15,16,17,20,21,22,23,25,26,19,18,24].map(number => 'ETP-' + number)
  // ETP-19 works in core, whose checkout holds the other ones and the settings Crew writes.
  const core = 'etendo-ai/etendo_core'
  await writeFile(join(state,'factory.json'),
    JSON.stringify({repositories:{...factory.repositories,core:{task}}}))
  await writeFile(join(state,'pr-feed.json'),JSON.stringify({...settings,tickets:{flow:'validate',
    queue:tickets.map(ticket => ({...queued(ticket),...(ticket === 'ETP-19' ? {repository:'core'} : {})}))}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  for (const ticket of tickets) await writeFile(join(root,queued(ticket).brief),'Build it')
  const checkout = ticket => join(root,'worktrees',ticket,'schema-forge')
  const git = (ticket, ...args) => exec('git',['-C',checkout(ticket),'-c','user.name=Test',
    '-c','user.email=test@example.invalid',...args])
  const commit = ticket => git(ticket,'commit','--allow-empty','-qm','By hand')
  for (const ticket of [...tickets.slice(0,4),'ETP-19']) await exec(join(root,'bin','worktree'),[ticket],{cwd:root})
  await mkdir(join(root,'worktrees','ETP-19','.claude'))
  await writeFile(join(root,'worktrees','ETP-19','.claude','settings.local.json'),'{}')
  await writeFile(join(checkout('ETP-11'),'notes.txt'),'Half way')
  await commit('ETP-12')
  // The commit stays on the ticket branch while the checkout is elsewhere.
  await git('ETP-13','checkout','-qb','feature/ETP-13')
  await commit('ETP-13')
  await git('ETP-13','checkout','-q','--detach','refs/remotes/origin/main')
  await git('ETP-14','symbolic-ref','HEAD','refs/heads/nothing')
  await mkdir(join(root,'worktrees','ETP-15'),{recursive:true})
  // Without a worktree, a branch of the ticket is what bin/worktree would resume, local or in origin.
  const source = join(root,'sources','schema-forge'), origin = join(root,'origins','schema-forge')
  // Each with its own message: the same commit in two repositories would be known to both.
  const work = async (directory, message = 'Earlier') =>
    (await gitIn(directory,'commit-tree','HEAD^{tree}','-p','HEAD','-m',message)).stdout.trim()
  await gitIn(source,'branch','feature/ETP-20',await work(source))
  await gitIn(source,'update-ref','refs/remotes/origin/feature/ETP-21',await work(source))
  // One head this checkout does not have, and one it has without a ref.
  await gitIn(origin,'branch','feature/ETP-22',await work(origin,'Only in origin'))
  await gitIn(origin,'branch','feature/ETP-23',await work(origin,'Fetched'))
  await gitIn(source,'fetch','-q',origin,'refs/heads/feature/ETP-23')
  // bin/worktree prepares the same branch in the other repositories of the task too.
  await gitIn(join(root,'sources','core'),'branch','feature/ETP-25',await work(join(root,'sources','core')))
  const go = join(root,'origins','modules','com.etendoerp.go')
  await gitIn(go,'branch','feature/ETP-26',await work(go,'Only in origin'))
  // A branch with nothing of its own holds nothing back.
  await gitIn(origin,'branch','feature/ETP-24','main')
  await gitIn(source,'branch','feature/ETP-24','origin/main')
  await rm(join(root,'attempts'))
  // Numbers that only look alike say nothing about a ticket.
  const open = [{head:'feature/ETP-16',title:'Change'},{head:'fix',title:'Revert etp-17 and ETP-99'},
    {head:'feature/ETP-180',title:'ETP-180: other'}].map((pull,index) => ({...pull,url:url(index + 1)}))
  const asked = [], started = []
  const board = github(tickets.map(ticket => ({ticket})))
  const pass = (extra = {}) => runFeed({workspace:root,state,...board,notify:() => true,
    readOpenPulls:async name => { asked.push(name); return open },
    start:async input => { started.push(input.ticket); return {dagu:{runId:'run'},createdAt:new Date().toISOString()} },
    ...extra})

  const preview = await pass({dryRun:true})
  assert.deepEqual([preview.result,preview.ticket],['started','ETP-19'])
  assert.deepEqual(asked,[repo,core],'each list is read once')
  const reasons = [/sin commitear/,/commits que no están en origin\/main/,/commits que no están en origin\/main/,
    /no se puede inspeccionar/,/no se puede inspeccionar/,/PR abierto .*pull\/1$/,/PR abierto .*pull\/2$/]
  const skipped = (result, ticket) => result.skipped.find(item => item.ticket === ticket)?.reason ?? ''
  for (const [index,reason] of reasons.entries())
    assert.match(skipped(preview,tickets[index]),reason,tickets[index])
  for (const [ticket,reason] of [['ETP-20',/en schema-forge su rama tiene commits/],
    ['ETP-21',/en schema-forge su rama tiene commits/],['ETP-22',/en schema-forge su rama en origin/],
    ['ETP-23',/en schema-forge su rama en origin/],['ETP-25',/en core su rama tiene commits/],
    ['ETP-26',/en modules\/com\.etendoerp\.go su rama en origin/],['ETP-24',/detrás de tarea ETP-19/]])
    assert.match(skipped(preview,ticket),reason,ticket)
  assert.equal((await gitIn(source,'for-each-ref','refs/remotes/origin/feature/ETP-22')).stdout,'','no ref is written')

  // A list GitHub does not give is a failure, never an empty list.
  await assert.rejects(pass({readOpenPulls:async () => { throw Error('GitHub board source: no') }}),/GitHub board/)
  await gitIn(source,'remote','set-url','origin',join(root,'gone'))
  await assert.rejects(pass(),/No se pudo consultar la rama feature\/ETP-16 en origin/)
  await gitIn(source,'remote','set-url','origin',origin)
  assert.deepEqual(started,[])
  assert.deepEqual([(await pass()).ticket,started],['ETP-19',['ETP-19']])

  // A branch that cannot be looked up concerns every ticket without a worktree: it is said once, not skipped quietly,
  // and pull requests go on.
  const waits = async (reason, news) => {
    const done = await pass()
    assert.deepEqual([done.result,done.needsPerson,done.news.length],['needs-person',true,news],String(reason))
    assert.match(done.reason,reason)
  }
  await exec(join(root,'bin','worktree'),['ETP-99'],{cwd:root})
  const other = join(root,'worktrees','ETP-99','schema-forge')
  await rm(other,{recursive:true})
  await mkdir(other)
  await gitIn(other,'init','-q')
  await waits(/en schema-forge .*repositorios distintos/,1)
  await waits(/repositorios distintos/,0)
  board.board.push(...github([{prs:[{number:70}]}]).board.map(item => ({...item,id:'card-70'})))
  assert.equal((await pass()).pullRequest.number,70)
  board.board.pop()
  await waits(/repositorios distintos/,0)
  // Found again and lost again: it is news once more.
  const kept = join(root,'kept')
  await rename(join(root,'worktrees','ETP-99'),kept)
  assert.equal((await pass()).ticket,'ETP-18')
  await rename(kept,join(root,'worktrees','ETP-99'))
  await waits(/repositorios distintos/,1)
  await rm(join(root,'worktrees','ETP-99'),{recursive:true})
  const declare = list => writeFile(join(state,'repositories.json'),JSON.stringify({repositories:list}))
  await declare(definitions.filter(row => row.path !== 'schema_forge_core'))
  await waits(/en schema_forge_core .*repositories\.json/,1)
  await declare(definitions)
  await rm(join(root,'worktrees'),{recursive:true})
  await waits(/en core .*no hay un worktree de otra tarea/,1)

  await rm(join(state,'repositories.json'))
  await assert.rejects(pass(),/la rama base de schema-forge/)
})

test('the source repositories are found from partial, sparse ticket folders', async t => {
  const {root,state} = await workspace(t)
  await worktreeCommand(root)
  await writeFile(join(state,'pr-feed.json'),
    JSON.stringify({...settings,tickets:{flow:'validate',queue:[queued('ETP-30'),queued('ETP-31')]}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  for (const ticket of ['ETP-30','ETP-31']) await writeFile(join(root,queued(ticket).brief),'Build it')
  const folders = {'ETP-1':['schema-forge'],'ETP-2':['schema_forge_core','modules/com.etendoerp.go']}
  for (const [ticket,kept] of Object.entries(folders)) {
    await exec(join(root,'bin','worktree'),[ticket],{cwd:root})
    const folder = join(root,'worktrees',ticket)
    for (const path of Object.values(factoryRepositories))
      if (path !== '.' && !kept.includes(path)) await rm(join(folder,path),{recursive:true})
    await exec('git',['-C',folder,'sparse-checkout','set','--cone'])
    await assert.rejects(etendoFactoryTarget(root,ticket,'core'),/is a sparse checkout/)
  }
  const core = join(root,'sources','core')
  const own = (await gitIn(core,'commit-tree','HEAD^{tree}','-p','HEAD','-m','Earlier')).stdout.trim()
  await gitIn(core,'branch','feature/ETP-30',own)

  const board = github(['ETP-30','ETP-31'].map(ticket => ({ticket})))
  const started = []
  const pass = () => runFeed({workspace:root,state,...board,notify:() => true,readOpenPulls:async () => [],
    start:async input => { started.push(input.ticket); return {dagu:{runId:'run'},createdAt:new Date().toISOString()} },
    dryRun:true})
  const found = await pass()
  assert.deepEqual([found.result,found.ticket],['started','ETP-31'])
  assert.match(found.skipped.find(item => item.ticket === 'ETP-30').reason,/en core su rama tiene commits/)

  await rm(join(root,'worktrees','ETP-2','modules','com.etendoerp.go'),{recursive:true})
  const missing = await pass()
  assert.deepEqual([missing.result,missing.needsPerson],['needs-person',true])
  assert.match(missing.reason,/en modules\/com\.etendoerp\.go .*no hay un worktree de otra tarea/)
  assert.deepEqual(started,[])
})

test('a queue whose runs end badly stops until a person acts on one of them or on the list', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  const queue = [1,2,3,4,5,6,7,8,9,10].map(number => queued('ETP-' + number))
  const configure = list => writeFile(join(state,'pr-feed.json'),
    JSON.stringify({...settings,tickets:{flow:'validate',queue:list}}))
  await configure(queue)
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  for (const {brief} of queue) await writeFile(join(root,brief),'Build it')
  await exec(join(root,'bin','worktree'),['ETP-90'],{cwd:root})
  const source = github(queue.map(({ticket}) => ({ticket})))
  const pass = (extra = {}) => runFeed({workspace:root,state,...source,notify:() => true,
    readOpenPulls:async () => [],...extra})
  const path = ticket => join(state,'flows',ticket + '.json')
  const run = async ticket => JSON.parse(await readFile(path(ticket),'utf8'))
  const change = async (ticket, fields) => writeFile(path(ticket),JSON.stringify({...await run(ticket),...fields}))
  const end = async (ticket, status, plan = true) => {
    if (plan) await planned(state,await run(ticket))
    await change(ticket,{status})
  }
  const started = async (ticket, news) => {
    const done = await pass()
    assert.deepEqual([done.result,done.ticket],['started',ticket])
    if (news) assert.match(done.news.join(),news)
  }
  const held = async (news, reason) => {
    const done = await pass()
    assert.deepEqual([done.result,done.needsPerson],['needs-person',true])
    assert.match(done.reason,reason)
    assert.equal(done.news.length,news ? 1 : 0)
    if (news) assert.match(done.news[0],news)
  }

  // Factory stopped before any plan, as with an expired login: it is said once and nothing else starts.
  await started('ETP-1')
  await end('ETP-1','blocked',false)
  await held(/ETP-1 bloqueada.*la cola se detiene/,/la cola está detenida.*sin preparar un plan en ETP-1/)
  await held(null,/la cola está detenida/)
  source.board.push(...github([{prs:[{number:70}]}]).board.map(item => ({...item,id:'card-70'})))
  assert.equal((await pass({dryRun:true})).pullRequest.number,70,'pull requests are not the queue')
  source.board.pop()
  // Retried, and blocked again before the next pass saw it run: still held.
  const jobId = randomUUID()
  await change('ETP-1',{jobId,timeline:[...(await run('ETP-1')).timeline,{...(await run('ETP-1')).timeline.at(-1),jobId}]})
  await held(/ETP-1 bloqueada/,/la cola está detenida/)
  // Retried: it is followed again, and the queue goes on after it.
  await change('ETP-1',{status:'running'})
  assert.deepEqual([(await pass()).ticket,(await pass()).result],['ETP-1','in-progress'])
  await end('ETP-1','completed')
  // The session outlives the run: the feed holds, says so after an hour, and only once.
  const session = await acquireLock(state,'ETP-1')
  const after = minutes => pass({now:() => Date.now() + minutes * 60_000})
  const recent = await after(59)
  assert.deepEqual([recent.result,recent.news],['in-progress',[]])
  const long = await after(61)
  assert.deepEqual([long.result,long.ticket,long.needsPerson,long.news.length],['needs-person','ETP-1',true,1])
  assert.match(long.news[0],/ETP-1.*más de 60 minutos/)
  assert.deepEqual((await after(90)).news,[])
  await session.release()
  // A lock that cannot be read is nobody's to judge but a person's, and is told at once.
  await writeFile(join(state,'operator-chat','ETP-1.lock'),'?')
  const unreadable = await pass()
  assert.deepEqual([unreadable.result,unreadable.ticket],['needs-person','ETP-1'])
  assert.match(unreadable.news.join(),/no se puede comprobar/)
  await rm(join(state,'operator-chat','ETP-1.lock'))
  await started('ETP-2')

  // One bad end does not stop it and a completed run resets the count. Two in a row stop it.
  await end('ETP-2','blocked')
  await started('ETP-3',/la cola sigue/)
  await end('ETP-3','completed')
  await started('ETP-4')
  await end('ETP-4','blocked')
  await started('ETP-5',/la cola sigue/)
  await end('ETP-5','blocked')
  await held(/la cola se detiene/,/dos ejecuciones seguidas.*ETP-4 o ETP-5/)
  await discardFlow({state,task:'ETP-4',attemptId:(await run('ETP-4')).jobId})
  await started('ETP-6')

  // Editing the list releases it too.
  await end('ETP-6','blocked',false)
  await held(/la cola se detiene/,/la cola está detenida/)
  await configure(queue.filter(item => item.ticket !== 'ETP-10'))
  await started('ETP-7')

  // A record taken away does not say when the run ended: the wait counts from when the feed first saw it.
  await rm(path('ETP-7'))
  const left = await acquireLock(state,'ETP-7')
  assert.equal((await after(0)).result,'in-progress')
  assert.match((await after(61)).news.join(),/ETP-7.*más de 60 minutos/)
  await left.release()
  // A pass that died inside bin/worktree left an intent and half a worktree: it is told, and nothing replaces it.
  await mkdir(join(root,'worktrees','ETP-8'))
  await writeFile(join(state,'pr-feed','state.json'),JSON.stringify({...await stored(state),
    active:{kind:'ticket',ticket:'ETP-8',repository:'schema-forge',startedAt:new Date().toISOString()}}))
  const died = await pass()
  assert.deepEqual([died.result,died.ticket,died.news.length],['needs-person','ETP-8',1])
  assert.match(died.news[0],/ETP-8.*interrumpió/)
  assert.deepEqual([(await pass()).news,(await stored(state)).stuck.ticket],[[],'ETP-8'])
  await assert.rejects(readFile(path('ETP-9')),{code:'ENOENT'})
})

test('a base that fails its checks holds the queue, said once, until the base or the environment is fixed', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  const queue = ['ETP-1','ETP-2'].map(queued)
  await writeFile(join(state,'pr-feed.json'),JSON.stringify({...settings,tickets:{flow:'validate',queue}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  for (const {brief} of queue) await writeFile(join(root,brief),'Build it')
  // Only the origin can resolve the repository of a ticket without a worktree.
  await exec(join(root,'bin','worktree'),['ETP-90'],{cwd:root})
  await rm(join(root,'attempts'))
  // Passes with a file in the base commit, or with one outside Git standing for the environment.
  const environment = join(root,'environment-fixed')
  const check = [process.execPath,'-e','const fs = require("node:fs")\n' +
    'if (!fs.existsSync("ok.txt") && !fs.existsSync(' + JSON.stringify(environment) + ')) {\n' +
    '  console.log("missing dependency of a second repository"); process.exit(1)\n}']
  await writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{
    ...factory.repositories['schema-forge'],task:{...task,checks:[check]}}}}))
  const source = github([{ticket:'ETP-1'},{ticket:'ETP-2'}])
  const pass = (extra = {}) => runFeed({workspace:root,state,...source,notify:() => true,readOpenPulls:async () => [],...extra})
  const attempts = () => readFile(join(root,'attempts'),'utf8').catch(() => '')
  const untouched = async () => {
    assert.equal(await attempts(),'')
    assert.deepEqual(await flowViews(state),[])
    // Without a change there is no state file at all.
    assert.equal((await stored(state).catch(() => ({}))).tickets,undefined)
  }

  const unchecked = await pass({dryRun:true})
  assert.deepEqual([unchecked.result,unchecked.base],['started','unchecked'])
  const never = () => assert.fail('nothing starts on a failing base')
  const first = await pass({start:never})
  assert.deepEqual([first.result,first.needsPerson,first.news.length],['needs-person',true,1])
  assert.match(first.news[0],/la cola está detenida.*schema-forge.*salió con código 1.*missing dependency/)
  const second = await pass({start:never})
  assert.deepEqual([second.result,second.news,second.skipped],['needs-person',[],[]])
  await untouched()
  assert.equal((await pass({dryRun:true})).result,'needs-person')

  // A pull request is still validated, and the base is not news again afterwards.
  source.board.push(...github([{prs:[{number:70}]}]).board.map(item => ({...item,id:'card-70'})))
  const validating = await pass({start:async () => ({sessionId:'run-70'})})
  assert.deepEqual([validating.result,validating.pullRequest.number],['started',70])
  source.board.pop()
  assert.deepEqual((await pass({start:never})).news,[])
  await untouched()

  await writeFile(environment,'')
  assert.equal((await pass({start:never})).result,'needs-person','the failure is reused')
  const released = await pass({recheck:true})
  assert.deepEqual([released.result,released.ticket],['started','ETP-1'])

  // A planned run that ends blocked has the base checked again, and one that now fails holds the queue at once.
  await rm(environment)
  const run = JSON.parse(await readFile(join(state,'flows','ETP-1.json'),'utf8'))
  await planned(state,run)
  await writeFile(join(state,'flows','ETP-1.json'),JSON.stringify({...run,status:'blocked',reason:'Faltan dependencias'}))
  const stopped = await pass()
  assert.deepEqual([stopped.result,stopped.settled.outcome],['needs-person','blocked'])
  assert.match(stopped.reason,/los controles fallan en la base/)
  assert.equal(await attempts(),'ETP-1\n')

  // A fixed base commit releases the queue by itself.
  const origin = join(root,'origins','schema-forge')
  await writeFile(join(origin,'ok.txt'),'')
  await gitIn(origin,'add','ok.txt')
  await gitIn(origin,'commit','-qm','Fix the base')
  const next = await pass()
  assert.deepEqual([next.result,next.ticket],['started','ETP-2'])
})

test('a ticket that stops being eligible while its base is checked is not started, and "off" skips the check', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  const queue = ['ETP-1','ETP-2','ETP-3'].map(queued)
  await writeFile(join(state,'pr-feed.json'),JSON.stringify({...settings,tickets:{flow:'validate',queue}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  for (const {brief} of queue) await writeFile(join(root,brief),'Build it')
  await exec(join(root,'bin','worktree'),['ETP-90'],{cwd:root})
  const policy = extra => writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{
    ...factory.repositories['schema-forge'],...extra}}}))
  // The check leaves a mark, which is when the board and the pull requests change.
  const mark = join(root,'checked')
  await policy({task:{...task,checks:[[process.execPath,'-e',
    'require("node:fs").writeFileSync(' + JSON.stringify(mark) + ',"")']]}})
  const source = github([{ticket:'ETP-1'},{ticket:'ETP-2'},{ticket:'ETP-3'}])
  const checked = () => readFile(mark).then(() => true,() => false)
  source.reads.onBoard = async () => { if (await checked()) source.board[0].state = 'CLOSED' }
  const readOpenPulls = async () => await checked()
    ? [{head:'feature/ETP-2',title:'Change',url:url(81)}] : []
  const started = []
  const pass = () => runFeed({workspace:root,state,...source,notify:() => true,readOpenPulls,
    start:async ({ticket}) => { started.push(ticket); return {sessionId:'run-' + ticket} }})
  await pass()
  assert.deepEqual(started,['ETP-3'])

  await rm(join(state,'pr-feed','state.json'))
  await policy({baseChecks:'off',task:{...task,checks:[[process.execPath,'-e','process.exit(1)']]}})
  await pass()
  assert.deepEqual(started,['ETP-3','ETP-3'])

  await rm(join(state,'pr-feed','state.json'))
  await policy({baseChecks:'no'})
  await assert.rejects(factoryPolicy(state,'schema-forge'),/baseChecks solo admite "off"/)
})

test('the feed and the autopilot do not both start work', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  await exec(join(root,'bin','worktree'),['ETP-90'],{cwd:root})
  await writeFile(join(state,'pr-feed.json'),
    JSON.stringify({...settings,tickets:{flow:'validate',queue:[queued('ETP-8')]}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  await writeFile(join(root,queued('ETP-8').brief),'Build it')
  const source = github([{prs:[{number:7}]},{ticket:'ETP-8'}])
  const pass = (extra = {}) => runFeed({workspace:root,state,...source,readOpenPulls:async () => [],...extra})
  const toggle = enabled => setSwitch(state,enabled,{user:'owner'})
  // Switched on while the worktree was being created: no run, and nothing is held.
  const late = () => pass({start:async input => { await toggle(true); return startEtendoTicket(input) }})
  const stopped = async ticket => {
    await toggle(false)
    const done = await late()
    assert.deepEqual([done.result,done.needsPerson],['autopilot-on',false],ticket)
    await assert.rejects(readFile(join(state,'flows',ticket + '.json')),{code:'ENOENT'})
    const {active,stuck,deferred} = await stored(state)
    assert.deepEqual([active,stuck,deferred],[null,undefined,undefined],ticket)
  }
  await stopped('ETP-7')
  source.board[0].status = 'Dev'
  await stopped('ETP-8')
  source.board[0].status = 'Completado'
  // The feed first: the autopilot's own start is refused while that run is at work.
  await toggle(false)
  assert.equal((await pass()).ticket,'ETP-7')
  await toggle(true)
  await assert.rejects(startFlow({workspace:root,state,flow:'validate',task:'repo-1',prompt:'Board task',alone:true}),
    /Another flow is working/)
  assert.equal((await pass()).result,'autopilot-on')
})

/** A workspace with a pull request or a queued ticket to start, beside the flow of another task, `repo-1`. */
async function besideAnotherFlow(t, kind) {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  await exec(join(root,'bin','worktree'),['ETP-90'],{cwd:root})
  await writeFile(join(state,'pr-feed.json'),
    JSON.stringify({...settings,tickets:{flow:'validate',queue:[queued('ETP-8')]}}))
  await mkdir(join(state,'pr-feed','briefs'),{recursive:true})
  await writeFile(join(root,queued('ETP-8').brief),'Build it')
  const source = github([kind === 'pull' ? {prs:[{number:7}]} : {ticket:'ETP-8'}])
  const ticket = kind === 'pull' ? 'ETP-7' : 'ETP-8'
  const pass = (extra = {}) => runFeed({workspace:root,state,...source,readOpenPulls:async () => [],...extra})
  const reserve = () => startFlow({workspace:root,state,flow:'validate',task:'repo-1',prompt:'Board task'})
  const path = join(state,'flows','repo-1.json')
  const put = async (status, extra) =>
    writeFile(path,JSON.stringify({...JSON.parse(await readFile(path,'utf8')),status,...extra}))
  const untouched = async name => {
    const data = await stored(state).catch(error => { if (error.code !== 'ENOENT') throw error; return {} })
    assert.deepEqual([data.active ?? null,data.stuck,data.deferred],[null,undefined,undefined],name)
    await assert.rejects(readFile(join(state,'flows',ticket + '.json')),{code:'ENOENT'},name)
  }
  return {root,state,ticket,pass,reserve,put,untouched}
}

test('the feed waits for the flow of another task that is at work, with the autopilot off', async t => {
  for (const kind of ['pull','ticket']) {
    const {root,pass,reserve,put,untouched} = await besideAnotherFlow(t,kind)
    await reserve()
    for (const status of ['starting','queued','running','advancing','stopping']) {
      await put(status)
      for (const dryRun of [true,false]) {
        const done = await pass({dryRun,start:() => assert.fail('nothing is started')})
        assert.deepEqual([done.result,done.ticket,done.needsPerson],['in-progress','repo-1',false],kind + ' ' + status)
      }
      await untouched(kind + ' ' + status)
    }
    assert.equal(await readFile(join(root,'attempts'),'utf8'),'ETP-90\n','no worktree was created')
    // One that stopped moving is said, not waited for in silence.
    await put('queued')
    const late = await pass({now:() => Date.now() + 31 * 60_000})
    assert.deepEqual([late.result,late.ticket],['needs-person','repo-1'],kind)
    assert.match(late.reason,/no avanza/)
    await untouched(kind)
  }
})

test('a stop of another task that does not finish is told once, counted from its request', async t => {
  for (const kind of ['pull','ticket']) {
    const {pass,reserve,put,untouched} = await besideAnotherFlow(t,kind)
    await reserve()
    const asked = Date.now(), date = minutes => new Date(asked + minutes * 60_000).toISOString()
    const after = async minutes => {
      const done = await pass({now:() => asked + minutes * 60_000,notify:() => true,
        start:() => assert.fail('nothing is started')})
      assert.equal(done.ticket,'repo-1',kind)
      return done
    }
    await put('stopping',{stop:{at:date(0),source:'local-ui'},updatedAt:date(0),reason:'Crew could not end the Dagu run'})
    assert.equal((await after(29)).result,'in-progress',kind)
    const late = await after(31)
    assert.equal(late.result,'needs-person',kind)
    assert.equal(late.reason,
      'la detención no ha terminado después de más de 30 minutos: Crew no pudo terminar la ejecución de Dagu.')
    assert.equal(late.news.length,1,kind)
    assert.deepEqual((await after(32)).news,[],kind)
    // A new reason renews `updatedAt`, and the limit does not start over.
    await put('stopping',{updatedAt:date(30),reason:'Crew could not cancel the pending job'})
    const changed = await after(31)
    assert.deepEqual([changed.result,changed.news.length],['needs-person',1],kind)
    assert.match(changed.reason,/Crew no pudo cancelar el trabajo pendiente/)
    // Without the date of the request it counts from the last change.
    await put('stopping',{stop:undefined,reason:''})
    assert.equal((await after(59)).result,'in-progress',kind)
    assert.match((await after(61)).reason,/la detención no ha terminado.*comprueba que Crew esté abierto/)
    await untouched(kind)
  }
})

test('the run of the feed that does not finish stopping is told', async t => {
  const {root,state} = await workspace(t)
  await mockDagu(t,state)
  await worktreeCommand(root)
  const source = github([{prs:[{number:7}]}])
  const pass = minutes => runFeed({workspace:root,state,...source,notify:() => true,
    now:() => Date.now() + minutes * 60_000})
  assert.equal((await pass(0)).result,'started')
  const path = join(state,'flows','ETP-7.json')
  const put = async extra => writeFile(path,JSON.stringify({...JSON.parse(await readFile(path,'utf8')),...extra}))
  const at = new Date().toISOString()
  await put({status:'stopping',stop:{at,source:'local-ui'},updatedAt:at})
  assert.equal((await pass(29)).result,'in-progress')
  const late = await pass(31)
  assert.deepEqual([late.result,late.ticket,late.pullRequest.number],['needs-person','ETP-7',7])
  assert.match(late.reason,/la detención no ha terminado/)
  await put({status:'stopped'})
  assert.match((await pass(32)).reason,/está detenida/)
})

test('the feed starts beside a flow that is blocked or waits for CI or a person', async t => {
  for (const status of ['blocked','waiting-ci','waiting-human','approval','stopped']) {
    for (const kind of ['pull','ticket']) {
      const {ticket,pass,reserve,put} = await besideAnotherFlow(t,kind)
      await reserve()
      await put(status)
      const done = await pass()
      assert.deepEqual([done.result,done.ticket],['started',ticket],kind + ' ' + status)
    }
  }
})

test('the feed starts beside a Factory stage that asks a person or is paused, though its record says it runs', async t => {
  for (const [kind,action,shown] of [['pull','approve','approval'],['ticket','approve','approval'],
    ['pull','resume','paused'],['ticket','resume','paused']]) {
    const {state,ticket,pass,reserve} = await besideAnotherFlow(t,kind)
    await reserve()
    const path = join(state,'flows','repo-1.json')
    const run = JSON.parse(await readFile(path,'utf8')), jobId = randomUUID()
    await writeFile(path,JSON.stringify({...run,status:'running',jobId,timeline:[...run.timeline,{jobId}]}))
    await writeSnapshot(state,{task:'repo-1',attemptId:jobId,action,plan:'Add the change'})
    assert.equal((await flowViews(state)).find(item => item.task === 'repo-1').status,shown)
    // What the page shows frees nothing: only the receipt that the stage records does.
    const record = JSON.parse(await readFile(path,'utf8'))
    await writeFile(path,JSON.stringify({...record,park:{version:1,task:'repo-1',jobId,step:record.step,
      runId:record.dagu?.runId ?? null,requestId:'flow-1',settled:{checkpoint:'abc'},generation:1,state:'parked'}}))
    const done = await pass()
    assert.deepEqual([done.result,done.ticket],['started',ticket],kind + ' ' + action)
  }
})

test('a flow reserved while the worktree is created comes first, and nothing is held', async t => {
  for (const kind of ['pull','ticket']) {
    const {ticket,pass,reserve,put,untouched} = await besideAnotherFlow(t,kind)
    const done = await pass({start:async input => { await reserve(); return startEtendoTicket(input) }})
    assert.deepEqual([done.result,done.ticket,done.skipped],['in-progress','repo-1',[]],kind)
    await untouched(kind)
    await put('completed')
    const next = await pass()
    assert.deepEqual([next.result,next.ticket],['started',ticket],kind)
  }
})

test('a validation that a person stops and relaunches is still the run of the feed', async t => {
  for (const archived of [false,true]) {
    const {root,state} = await workspace(t)
    await mockDagu(t,state)
    await worktreeCommand(root)
    const source = github([{prs:[{number:7}]}])
    let starts = 0
    const pass = () => runFeed({workspace:root,state,...source,
      start:input => { starts++; return startEtendoTicket(input) },notify:() => true})
    const path = join(state,'flows','ETP-7.json')
    const run = async () => JSON.parse(await readFile(path,'utf8'))
    assert.equal((await pass()).result,'started')
    const first = (await run()).dagu.runId
    // Twice between two passes: the second relaunch no longer names the run the feed started.
    for (let again = 0; again < 2; again++) {
      const {runId} = (await flowViews(state)).find(item => item.task === 'ETP-7')
      await stopFlow({state,task:'ETP-7',runId,source:'local-ui'})
      assert.equal((await pass()).result,'needs-person')
      await relaunchFlow({state,task:'ETP-7',runId,instruction:'Look at the tests',source:'local-ui'})
    }
    const relaunched = await run()
    assert.notEqual(relaunched.dagu.runId,first)
    // In the second round no pass sees the relaunched run before it ends and is archived under its new id.
    if (!archived) assert.equal((await pass()).result,'in-progress')
    await writeSnapshot(state,{task:'ETP-7',attemptId:relaunched.jobId,finished:true,
      pullRequest:{number:7,url:url(7),head:sha('a'),validated:sha('a')}})
    await writeFile(path,JSON.stringify({...relaunched,status:'completed'}))
    if (archived) {
      await mkdir(join(state,'flows','completed'),{recursive:true})
      await rename(path,join(state,'flows','completed','ETP-7-' + relaunched.dagu.runId + '.json'))
    }
    const done = await pass()
    assert.equal(done.settled?.outcome,'validated',String(archived))
    assert.equal((await stored(state)).handled[repo + '#7'].runId,relaunched.dagu.runId)
    assert.equal(starts,1,String(archived))
  }
})
