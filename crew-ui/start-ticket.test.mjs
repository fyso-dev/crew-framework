import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {pullRequestPolicy, validation} from '../factory/test-support/flow.js'
import {startEtendoTicket} from './start-ticket.mjs'
import {designMessage} from './design-messages.mjs'
import {etendoFactoryTarget} from './factory-target.mjs'
import {ticketFactoryRequests, writeSnapshot} from './factory-state.mjs'
import {flowViews} from './flows.mjs'
import {readFlowInputs} from './insights.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const crew = (cwd,...args) => exec(process.execPath,[cli,...args],{cwd})

test('native Factory start creates the ticket worktree once and pins the repository', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-etendo-factory-start-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const help = await crew(workspace,'start','--help')
  assert.match(help.stdout,/--json/)
  assert.match(help.stdout,/crew start ETP-6975/)
  await crew(workspace,'init')
  const state = join(workspace,'.crew')
  const ticket = 'ETP-1234'
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(join(workspace,'bin'),{recursive:true})
  await mockDagu(t,state)
  await writeFile(join(state,'agents','developer.md'),'# Developer')
  await writeFile(join(state,'flows.json'),JSON.stringify({bugfix:{steps:[{status:'dev',agent:'developer',engine:'factory'}],after:[]}}))
  await writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{
    task:{scope:{allow:['src/**'],protected:['package.json']},checks:[['true']]},
  }}}))
  await writeFile(join(workspace,'bin','worktree'), '#!/bin/sh\nset -eu\n' +
    'printf "%s\\n" "$*" >> invocations\n' +
    'mkdir -p "worktrees/$1/schema-forge"\n' +
    '[ "${2:-}" != --light ] || { mkdir -p "worktrees/$1/build/local-env"; : > "worktrees/$1/build/local-env/light"; }\n' +
    'for repo in "worktrees/$1" "worktrees/$1/schema-forge"; do\n' +
    '  git -C "$repo" init -q\n' +
    '  git -C "$repo" -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm Baseline\n' +
    'done\n', {mode:0o700})
  const factory = JSON.parse(await readFile(join(state,'factory.json'),'utf8'))
  factory.repositories.core = factory.repositories['schema-forge']
  await writeFile(join(state,'factory.json'),JSON.stringify(factory))
  await assert.rejects(crew(workspace,'start',ticket),error => {
    assert.equal(error.code,1)
    assert.match(error.stderr,/Choose a Factory repository: schema-forge, core/)
    assert.match(error.stderr,/crew start ETP-1234 --repo schema-forge/)
    return true
  })
  const options = {workspace,state,ticket,repository:'schema-forge',prompt:'Fix the behavior with a focused regression.'}
  const offline = structuredClone(factory)
  offline.repositories['schema-forge'].task.workflow = {blocks:{checks:{quick:['npm','ci','--offline']}}}
  await writeFile(join(state,'factory.json'),JSON.stringify(offline))
  await assert.rejects(startEtendoTicket(options),/control quick de schema-forge.*--prefer-offline/)
  await assert.rejects(readFile(join(workspace,'invocations')),{code:'ENOENT'},'no worktree for a policy that cannot run')
  await writeFile(join(state,'factory.json'),JSON.stringify(factory))
  const started = await startEtendoTicket(options)
  assert.equal(started.task,ticket)
  assert.equal(started.factoryRepository,'schema-forge')
  assert.equal(started.existing,false)
  assert.match(started.url,/#ticket=ETP-1234$/)
  assert.equal(started.repository,join(workspace,'worktrees',ticket,'schema-forge'))
  const repeated = await startEtendoTicket(options)
  assert.equal(repeated.existing,true)
  assert.equal(repeated.dagu.runId,started.dagu.runId)
  const human = await crew(workspace,'start',ticket)
  assert.match(human.stdout,/ETP-1234 · /)
  assert.match(human.stdout,/Repositorio: schema-forge/)
  assert.match(human.stdout,/Próxima acción:/)
  assert.ok(human.stdout.includes(started.url))
  const machine = JSON.parse((await crew(workspace,'start','--json',ticket)).stdout)
  assert.equal(machine.existing,true)
  assert.equal(machine.dagu.runId,started.dagu.runId)
  assert.equal(await readFile(join(workspace,'invocations'),'utf8'),ticket + '\n')

  // Validating a pull request has its own policy, and the run keeps the number.
  await assert.rejects(crew(workspace,'start',ticket,'--pull-request','7'),/already has a flow run/)
  await assert.rejects(crew(workspace,'start','ETP-1235','--repo','core','--pull-request','0'),/Usage: crew start/)
  await assert.rejects(crew(workspace,'start','ETP-1235','--repo','core','--pull-request','7'),
    /política de pull request de Factory para core/)
  assert.equal(await readFile(join(workspace,'invocations'),'utf8'),ticket + '\n','no worktree without the policy')
  factory.repositories.core = {...factory.repositories.core,pullRequest:{task:{scope:{allow:['src/**'],protected:['package.json']},
    checks:[['true']],pullRequest:pullRequestPolicy(),workflow:{maxAttempts:3,flow:validation()}}}}
  await writeFile(join(state,'factory.json'),JSON.stringify(factory))
  // The flow of the project can have more stages, also when it is the default one.
  await writeFile(join(state,'flows.json'),JSON.stringify({bugfix:{steps:[{status:'dev',agent:'developer',engine:'factory'}],after:[]},
    full:{steps:[{status:'dev',agent:'developer',engine:'factory'},{status:'review',agent:'developer'}],after:[]}}))
  for (const selected of [['--flow','full'],[]]) {
    await writeFile(join(state,'factory.json'),JSON.stringify({...factory,defaultFlow:'full'}))
    await assert.rejects(crew(workspace,'start','ETP-1235','--repo','core','--pull-request','7',...selected),/Flow "full"/)
  }
  assert.equal(await readFile(join(workspace,'invocations'),'utf8'),ticket + '\n','no worktree for a flow that cannot validate')
  await writeFile(join(state,'factory.json'),JSON.stringify({...factory,defaultFlow:'bugfix'}))
  const validating = JSON.parse((await crew(workspace,'start','--json','ETP-1235','--repo','core','--pull-request','7')).stdout)
  assert.equal(validating.pullRequest,7)
  assert.equal(validating.factoryRepository,'core')
  await assert.rejects(crew(workspace,'start','ETP-1235','--pull-request','8'),/already has a flow run/)
  assert.equal(JSON.parse((await crew(workspace,'start','--json','ETP-1235')).stdout).pullRequest,7)

  // A repository can opt into a light folder. Only that passes --light: every creation above ran without it.
  const invocations = async () => (await readFile(join(workspace,'invocations'),'utf8')).split('\n').filter(Boolean)
  assert.deepEqual(await invocations(),[ticket,'ETP-1235'])
  options.flow = 'bugfix'
  const forge = factory.repositories['schema-forge']
  for (const [name,value] of [['schema-forge',true],['schema-forge','full'],['core','light']]) {
    await writeFile(join(state,'factory.json'),JSON.stringify({...factory,
      repositories:{...factory.repositories,[name]:{...factory.repositories[name],worktree:value}}}))
    await assert.rejects(startEtendoTicket({...options,ticket:'ETP-1236',repository:name}),/worktree solo admite "light"/)
  }
  await writeFile(join(state,'factory.json'),JSON.stringify({...factory,
    repositories:{...factory.repositories,'schema-forge':{...forge,worktree:'light'}}}))
  assert.equal((await startEtendoTicket({...options,ticket:'ETP-1236'})).factoryRepository,'schema-forge')
  assert.deepEqual(await invocations(),[ticket,'ETP-1235','ETP-1236 --light'])

  // Its root is a checkout, but not one of the core; a full folder that lacks a repository says what it always said.
  for (const repository of ['core','modules/com.etendoerp.go'])
    await assert.rejects(etendoFactoryTarget(workspace,'ETP-1236',repository),error => {
      assert.match(error.message,/ETP-1236 has a light worktree.*bin\/worktree ETP-1236/)
      assert.match(designMessage(error.message),/El worktree de ETP-1236 es ligero/)
      return true
    })
  await assert.rejects(etendoFactoryTarget(workspace,ticket,'modules/com.etendoerp.go'),/missing or resolves away/)

  // A project script from before the option creates nothing, and the answer says why.
  await writeFile(join(workspace,'bin','worktree'),'#!/bin/sh\necho "worktree: unknown option: $2" >&2\nexit 2\n')
  const old = await startEtendoTicket({...options,ticket:'ETP-1237'})
  assert.equal(old.status,'failed')
  assert.match(old.reason,/does not support --light, so nothing was created/)
  await assert.rejects(readdir(join(workspace,'worktrees','ETP-1237')),{code:'ENOENT'})
})

test('a completed run gives way to a new validation and stays readable; any other run is left as it is', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-replace-completed-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  await crew(workspace,'init')
  const state = join(workspace,'.crew'), ticket = 'ETP-7'
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(join(workspace,'bin'),{recursive:true})
  await mockDagu(t,state)
  await writeFile(join(state,'agents','developer.md'),'# Developer')
  const single = {steps:[{status:'dev',agent:'developer',engine:'factory'}],after:[]}
  await writeFile(join(state,'flows.json'),JSON.stringify({validate:single,
    long:{steps:[...single.steps,{status:'review',agent:'developer'}],after:[]}}))
  const policy = {task:{scope:{allow:['src/**'],protected:['package.json']},checks:[['true']],pullRequest:pullRequestPolicy(),workflow:{flow:validation()}}}
  await writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{pullRequest:policy}}}))
  await writeFile(join(workspace,'bin','worktree'),'#!/bin/sh\nset -eu\nfor repo in "worktrees/$1" "worktrees/$1/schema-forge"; do\n' +
    '  mkdir -p "$repo"\n  git -C "$repo" init -q\n' +
    '  git -C "$repo" -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm Baseline\ndone\n',{mode:0o700})
  const path = join(state,'flows',ticket + '.json')
  const stored = async () => JSON.parse(await readFile(path,'utf8'))
  const change = async fields => writeFile(path,JSON.stringify({...await stored(),...fields}))
  const start = (extra = {}) => startEtendoTicket({workspace,state,ticket,flow:'validate',repository:'schema-forge',
    pullRequest:7,...extra})
  const replace = (extra = {}) => start({pullRequest:8,replaceCompleted:true,...extra})
  await assert.rejects(start({pullRequest:undefined,replaceCompleted:true}),/Only a pull request validation/)
  const first = await start()

  for (const status of ['queued','running','blocked','approval','waiting-human']) {
    await change({status})
    const before = await readFile(path,'utf8')
    await assert.rejects(replace(),/already has a flow run/,status)
    assert.equal((await start({replaceCompleted:true})).existing,true,status)
    assert.equal(await readFile(path,'utf8'),before,status)
  }

  await change({status:'completed'})
  const completed = await stored()
  await writeSnapshot(state,{task:ticket,attemptId:completed.jobId,id:'old-request',finished:true,status:'review'})
  await assert.rejects(replace({flow:'long'}),/Flow "long" cannot run on a pull request/)
  await change({completionJobs:[{agent:'token-saver',session:'token-saver',status:'pending'}]})
  await assert.rejects(replace(),/follow-up jobs/)
  await change({completionJobs:[]})
  // crew start does not replace anything.
  await assert.rejects(start({pullRequest:8}),/already has a flow run/)
  assert.equal(await readdir(join(state,'flows','completed')).catch(error => error.code),'ENOENT')

  const before = await stored()
  const second = await replace()
  assert.deepEqual([second.existing,second.pullRequest],[false,8])
  assert.notEqual(second.dagu.runId,first.dagu.runId)
  const archived = join(state,'flows','completed',ticket + '-' + first.dagu.runId + '.json')
  assert.deepEqual(JSON.parse(await readFile(archived,'utf8')),before)
  assert.equal((await flowViews(state)).find(run => run.task === ticket).factory,undefined)
  assert.equal((await ticketFactoryRequests(state,ticket)).length,2)
  assert.ok(readFlowInputs(state).some(file => file.path.startsWith('flows/completed/')))
})
