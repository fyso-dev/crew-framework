// A flow stage that runs Crew Factory: real flows, scheduler, launcher, `crew run` and local core.
// Only Dagu's API and the Codex binary are fixtures.
import assert from 'node:assert/strict'
import {execFile, execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter, join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {writeFakeCli} from '../factory/test-support/fake-cli.js'
import {pullRequestPolicy, validation} from '../factory/test-support/flow.js'
import {branch, gh, ssh} from '../factory/test-support/pull-request.js'
import {agentBusy} from './autopilot.mjs'
import {baseChecksFailed} from './base-checks.mjs'
import {advanceCiWaits, advanceFlows, decideFactory, flowViews, reserveFactory, retryFlow, startFlow} from './flows.mjs'
import {peekDecision, readSnapshot, saveDecision, takeDecision} from './factory-state.mjs'
import {withTaskClaim} from './flow-policy.mjs'
import {waitForFlow} from './session-wait.mjs'
import {factoryPolicy} from './factory-target.mjs'
import {createDispatcher, runDue} from './scheduler.mjs'

const crewCli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const factory = fileURLToPath(new URL('../factory/',import.meta.url))
const task = 'sample-7'
const dev = {status:'dev',agent:'developer',engine:'factory',instruction:'Keep the format.'}

const fakeCodex = String.raw`#!${process.execPath}
const fs = require('node:fs')
const dir = process.env.FACTORY_TEST
let prompt = ''
process.stdin.setEncoding('utf8').on('data',text => { prompt += text }).on('end',async () => {
  const role = prompt.startsWith('Propose the scope') ? 'scope' : prompt.startsWith('Review this checked candidate') ? 'reviewer'
    : process.argv.includes('read-only') ? 'planner' : 'worker'
  fs.appendFileSync(dir + '/agents.log',JSON.stringify({role,prompt,files:fs.readdirSync('.'),src:fs.readdirSync('src'),list:fs.readFileSync('src/list.txt','utf8')}) + '\n')
  while (role === 'worker' && fs.existsSync(dir + '/hold')) await new Promise(done => setTimeout(done,20))
  if (role === 'reviewer' && fs.existsSync(dir + '/review-refused')) {
    console.log(JSON.stringify({type:'turn.failed',error:{message:'unexpected status 401 Unauthorized'}}))
    process.exitCode = 1
    return
  }
  // With nothing-needed, the worker declares that the requirement needs no change.
  const nothing = role === 'worker' && fs.existsSync(dir + '/nothing-needed')
  // With edit-once, a second worker finds its edit done and changes nothing.
  if (role === 'worker' && !nothing && !(fs.existsSync(dir + '/edit-once') && fs.readFileSync('src/list.txt','utf8').includes('edited'))) {
    fs.appendFileSync('src/list.txt','edited\n')
    fs.appendFileSync('src/new.txt','new\n')
  }
  const text = {scope:'{"title":"Update the list","files":["src/list.txt","src/new.txt"],"criteria":["The list has the item."]}',
    planner:'Edit the list\nCREW_RESULT: OK',worker:nothing ? 'The list already has the item.\nCREW_NO_CHANGE_NEEDED' : 'The service the check needs is down.',
    reviewer:'{"verdict":"approved","findings":[]}'}[role]
  if (text) console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}))
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:3}}))
})
`

async function project(t,{steps = [dev],flowPolicy = {},checks = [[process.execPath,'-e','']],workflow = {mode:'supervised'},planApproval} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-factory-flow-')))
  const workspace = join(root,'ws'), state = join(workspace,'.crew'), bin = join(root,'bin')
  for (const path of [join(workspace,'src'),bin,join(root,'tmp')]) await mkdir(path,{recursive:true})
  const env = {...process.env,PATH:bin + delimiter + process.env.PATH,TMPDIR:join(root,'tmp'),FACTORY_TEST:root,FLOW_TEST:root,HOME:root,
    CLAUDE_CONFIG_DIR:join(root,'claude'),CREW_CLAUDE_BIN:join(root,'missing-claude'),GIT_CONFIG_GLOBAL:join(root,'gitconfig'),GIT_CONFIG_NOSYSTEM:'1'}
  delete env.CREW_LAUNCH_ADAPTERS
  const git = (...args) => execFileSync('git',args,{cwd:workspace,env,encoding:'utf8'}).trim()
  // Like a machine where nobody configured a Git identity.
  await writeFile(env.GIT_CONFIG_GLOBAL,'[user]\n\tuseConfigOnly = true\n')
  await writeFile(join(bin,'codex'),fakeCodex,{mode:0o755})
  await writeFile(join(workspace,'src/list.txt'),'base\n')
  await writeFile(join(workspace,'.gitignore'),'.crew/\n')
  git('init','-q','-b','main')
  git('add','.')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','Baseline')
  execFileSync(process.execPath,[crewCli,'init','--state-root',workspace],{cwd:workspace,stdio:'pipe'})
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer','supervisor']) await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  await mockDagu(t,state)
  await writeFile(join(state,'workflow.json'),JSON.stringify({flowPolicy}))
  await writeFile(join(state,'flows.json'),JSON.stringify({delivery:{steps,after:[]}}))
  await writeFile(join(state,'factory.json'),JSON.stringify({planApproval,task:{scope:{allow:['src/**'],deny:[],protected:['test/**']},
    checks,workflow}}))

  const pids = []
  const alive = pid => { try { process.kill(pid,0); return true } catch { return false } }
  // A stage starts several processes: the limit is only a safety net for one that never ends.
  const until = async (check,what) => {
    for (const end = Date.now() + 120_000; Date.now() < end; await delay(50)) {
      const value = await check()
      if (value) return value
    }
    await stuck('Timed out',what)
  }
  const stuck = async (why,what) => {
    const {sessionId} = JSON.parse(await readFile(join(state,'flows',task + '.json'),'utf8'))
    const [{status,reason,factory}] = await flowViews(state)
    assert.fail(why + ': ' + what +'\n' + JSON.stringify({status,reason,factory}) + '\n' + await readFile(join(state,'operator-chat',task + '-' + sessionId + '.log'),'utf8').catch(() => ''))
  }
  t.after(async () => {
    await rm(join(root,'hold'),{force:true})
    for (const pid of pids) if (alive(pid)) process.kill(-pid,'SIGTERM')
    for (let n = 0; n < 200 && pids.some(alive); n++) await delay(50)
    await rm(root,{recursive:true,force:true,maxRetries:5})
  })
  const view = async () => (await flowViews(state))[0]
  return {
    root, workspace, state, env, git, view, until, stuck, pids,
    core:(...args) => execFileSync(process.execPath,[join(factory,'bin/crew.js'),...args],{cwd:workspace,env,stdio:'pipe'}),
    start:(prompt = 'Add the item to the list') => startFlow({workspace,state,flow:'delivery',task,prompt}),
    async dispatch() {
      const errors = [], launch = createDispatcher({workspace,state,env})
      await runDue({state,workspace,now:() => Date.now() + 1000,dispatch:async job => {
        try {
          const result = await launch(job)
          pids.push(result.pid)
          return result
        } catch (error) { errors.push(error.message); throw error }
      }})
      assert.deepEqual(errors,[])
    },
    offers:(decision,what = decision) => until(async () => {
      // Read before the view: a blocked flow whose stage processes had already ended will not change by waiting.
      const ended = !pids.some(alive)
      const run = await view()
      if (run.factory?.decisions.includes(decision)) return run
      if (ended && run.status === 'blocked') await stuck('Blocked',what)
    },what),
    decide:(run,decision,extra = {}) => decideFactory({state,task,attemptId:run.attemptId,id:run.factory.id,digest:run.factory.digest,decision,...extra}),
    async settle() {
      await until(() => !pids.some(alive),'the stage process to end')
      await advanceFlows(state)
      return view()
    },
    agents:async () => (await readFile(join(root,'agents.log'),'utf8')).trim().split('\n').map(JSON.parse),
    read:name => readFile(join(workspace,name),'utf8'),
  }
}

test('the local Factory CLI reports its package version', () => {
  const {version} = JSON.parse(readFileSync(join(factory,'package.json'),'utf8'))
  assert.equal(execFileSync(process.execPath,[join(factory,'bin/crew.js'),'--version'],{encoding:'utf8'}).trim(),version)
})

test('a Factory stage waits for the plan approval, can pause, and leaves the reviewed change for the next stage', async t => {
  const checkCode = "const fs=require('node:fs'); const timer=setInterval(() => { if (!fs.existsSync(process.env.FACTORY_TEST + '/hold-check')) clearInterval(timer) }, 20)"
  const p = await project(t,{steps:[dev,{status:'review',agent:'reviewer',onRejected:'dev'}],flowPolicy:{strict:true,requiredEvidence:{dev:['tests']}},
    checks:[[process.execPath,'-e',checkCode]]})
  await writeFile(join(p.workspace,'private.env'),'secret')
  await p.start()
  await p.dispatch()
  const waiting = await p.offers('approve')
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'approval')
  assert.deepEqual(waiting.factory.files,['src/list.txt','src/new.txt'])
  assert.deepEqual(waiting.factory.criteria,['The list has the item.'])
  assert.match(waiting.factory.plan,/Edit the list/)
  assert.equal(await p.read('src/list.txt'),'base\n')
  // Nothing is written before the approval, and only the plan on screen can be approved.
  assert.ok(!(await p.agents()).some(agent => agent.role === 'worker'))
  for (const stale of [{digest:'0'.repeat(64)},{id:'other'},{attemptId:'00000000-0000-4000-8000-000000000000'},{decision:'resume'}])
    await assert.rejects(p.decide(waiting,'approve',stale),{status:409},JSON.stringify(stale))

  await writeFile(join(p.root,'hold'),'')
  await p.decide(waiting,'approve')
  await assert.rejects(p.decide(waiting,'reject'),{status:409})
  const active = await p.offers('pause')
  assert.equal(active.status,'running')
  await p.decide(active,'pause')
  const paused = await p.offers('resume')
  assert.equal(paused.status,'paused')
  await rm(join(p.root,'hold'))
  await writeFile(join(p.root,'hold-check'),'')
  await p.decide(paused,'resume')
  assert.equal((await p.view()).status,'running')

  const runningCheck = await p.until(async () => {
    const view = await p.view()
    if (view.factory.stage !== 'verifying') return
    return view.factory.evidence.find(record => record.checkStatus === 'running')
  },'live project control')
  assert.match(runningCheck.command,/hold-check/)
  await rm(join(p.root,'hold-check'))

  const next = await p.settle()
  const passedCheck = next.factory.evidence.find(record => record.checkStatus === 'passed')
  assert.equal(passedCheck.command,runningCheck.command)
  assert.equal(passedCheck.time,runningCheck.time)
  assert.ok(passedCheck.end)
  assert.deepEqual([next.step,next.status],[2,'queued'],next.reason)
  assert.equal(await p.read('src/list.txt'),'base\nedited\n')
  assert.equal(await p.read('src/new.txt'),'new\n')
  assert.deepEqual(next.factory.changedFiles,['src/list.txt','src/new.txt'])
  assert.deepEqual([next.factory.live,next.factory.decisions],[false,[]])
  assert.ok(next.factory.blocks.length && next.factory.blocks.every(block => block.state === 'done'))
  assert.deepEqual(next.timeline.filter(event => event.event.startsWith('factory-')).map(event => event.event),
    ['factory-approve','factory-pause','factory-resume'])
  // The change stays uncommitted on the person's branch.
  assert.equal(p.git('rev-list','--count','HEAD'),'1')
  assert.equal(p.git('diff','--cached','--name-only'),'')
  assert.doesNotMatch(p.git('worktree','list'),/crew-factory-stage/)
  const agents = await p.agents()
  assert.match(agents[0].prompt,/Add the item to the list[^]*Keep the format\./)
  assert.ok(agents.every(agent => !agent.files.includes('private.env')))
  const {evidence} = JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
  assert.equal(evidence.tests,'passed')
})

test('a base that fails its checks blocks the stage before any agent runs', async t => {
  const p = await project(t,{checks:[[process.execPath,'-e','console.log("missing dependency"); process.exit(1)']]})
  await p.start()
  await p.dispatch()
  const blocked = await p.settle()
  assert.equal(blocked.status,'blocked')
  const run = JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
  // The autopilot tells this block by how its report starts.
  assert.ok(run.blockedReport.startsWith(baseChecksFailed),run.blockedReport)
  assert.match(run.blockedReport,/salió con código 1\. Salida: missing dependency/)
  await assert.rejects(p.agents(),{code:'ENOENT'})
  assert.doesNotMatch(p.git('worktree','list'),/crew-(base-checks|factory-stage)/)
})

test('a Factory stage without enough disk blocks before any checkout, and the project limit reaches the core', async t => {
  const p = await project(t)
  const limit = minFreeGb => writeFile(join(p.state,'workflow.json'),JSON.stringify({limits:{minFreeGb}}))
  await p.start()
  await limit(1e9)
  await p.dispatch()
  const blocked = await p.settle()
  assert.deepEqual([blocked.status,blocked.canRetry],['blocked',true])
  assert.match(await readFile(join(p.state,'flows',task + '.json'),'utf8'),/No hay espacio libre suficiente/)
  await assert.rejects(p.agents(),{code:'ENOENT'})
  assert.doesNotMatch(p.git('worktree','list'),/crew-(base-checks|factory-stage)/)

  // The project's limit replaces the inherited one, which the core would otherwise refuse with.
  await limit(0.000001)
  p.env.CREW_MIN_FREE_GB = '1000000000'
  await retryFlow({state:p.state,task,attemptId:blocked.attemptId,source:'ui'})
  await p.dispatch()
  await p.offers('approve')
})

test('a rejected plan stops the stage, and its retry starts from the comment and the uncommitted work', async t => {
  const p = await project(t)
  await appendFile(join(p.workspace,'src/list.txt'),'uncommitted\n')
  await writeFile(join(p.workspace,'src/staged.txt'),'staged')
  p.git('add','src/staged.txt')
  await p.start()
  await p.dispatch()
  await p.decide(await p.offers('approve'),'reject',{comment:'Use another item'})
  const stopped = await p.settle()
  assert.deepEqual([stopped.status,stopped.canRetry,stopped.factory.status],['blocked',true,'rejected'])
  assert.equal(await p.read('src/list.txt'),'base\nuncommitted\n')

  await retryFlow({state:p.state,task,attemptId:stopped.attemptId,source:'ui'})
  await p.dispatch()
  const again = await p.offers('approve')
  assert.notEqual(again.factory.id,stopped.factory.id)
  const proposal = (await p.agents()).filter(agent => agent.role === 'scope').at(-1)
  assert.match(proposal.prompt,/Use another item/)
  assert.equal(proposal.list,'base\nuncommitted\n')
  assert.ok(proposal.src.includes('staged.txt'))
  // A change made meanwhile to the same lines is never overwritten.
  await writeFile(join(p.workspace,'src/list.txt'),'other\n')
  await p.decide(again,'approve')
  const conflict = await p.settle()
  assert.equal(conflict.status,'blocked')
  assert.equal(await p.read('src/list.txt'),'other\n')
  await assert.rejects(p.read('src/new.txt'),{code:'ENOENT'})
})

test('a result without changes waits for a person, and accepting it completes the strict flow with no later stage', async t => {
  const p = await project(t,{steps:[dev,{status:'review',agent:'reviewer',onRejected:'dev'}],
    flowPolicy:{strict:true,requiredEvidence:{dev:['tests']}},planApproval:'automatic'})
  await writeFile(join(p.root,'nothing-needed'),'')
  await p.start()
  await p.dispatch()
  const waiting = await p.offers('accept')
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'approval')
  assert.equal(waiting.factory.noChange.evidence,'The list already has the item.')
  await p.decide(waiting,'accept',{person:'owner'})
  const done = await p.settle()
  assert.deepEqual([done.status,done.step,done.reason],['completed',1,'Una persona aceptó que no hacía falta ningún cambio'])
  assert.deepEqual(done.noChange,{evidence:'The list already has the item.',by:'owner'})
  assert.equal(done.timeline.find(event => event.event === 'factory-accept').person,'owner')
  assert.ok(!done.timeline.some(event => event.event === 'succeeded'))
  assert.equal(p.git('status','--porcelain','--','src'),'')
  assert.ok(!(await p.agents()).some(agent => agent.role === 'reviewer'))
})

test('a result without changes needs a comment to go back, and the retry receives it', async t => {
  const p = await project(t)
  await writeFile(join(p.root,'nothing-needed'),'')
  await p.start()
  await p.dispatch()
  await p.decide(await p.offers('approve'),'approve')
  const waiting = await p.offers('accept')
  await assert.rejects(p.decide(waiting,'reject'),{status:409})
  await p.decide(waiting,'reject',{comment:'The second item is missing'})
  const stopped = await p.settle()
  assert.deepEqual([stopped.status,stopped.canRetry],['blocked',true])
  await rm(join(p.root,'nothing-needed'))
  await retryFlow({state:p.state,task,attemptId:stopped.attemptId,source:'ui'})
  await p.dispatch()
  await p.offers('approve')
  assert.match((await p.agents()).filter(agent => agent.role === 'scope').at(-1).prompt,/The second item is missing/)
})

test('a result without changes over earlier uncommitted work cannot be accepted', async t => {
  const p = await project(t,{planApproval:'automatic'})
  await appendFile(join(p.workspace,'src/list.txt'),'uncommitted\n')
  await writeFile(join(p.root,'nothing-needed'),'')
  await p.start()
  await p.dispatch()
  const blocked = await p.settle()
  assert.equal(blocked.status,'blocked')
  const run = JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
  assert.match(run.blockedReport,/cambios sin confirmar[^]*The list already has the item\./)
  assert.equal(await p.read('src/list.txt'),'base\nuncommitted\n')
})

test('an edit made while a result without changes waits takes the acceptance away', async t => {
  const p = await project(t,{planApproval:'automatic'})
  await writeFile(join(p.root,'nothing-needed'),'')
  await p.start()
  await p.dispatch()
  await p.offers('accept')
  await appendFile(join(p.workspace,'src/list.txt'),'uncommitted\n')
  const blocked = await p.settle()
  assert.deepEqual([blocked.status,blocked.factory.decisions],['blocked',[]])
  assert.equal(await p.read('src/list.txt'),'base\nuncommitted\n')
})

test('a blocked check or a refused review asks for Reanudar, which continues without another worker', async t => {
  const p = await project(t)
  const offline = join(p.root,'offline')
  const check = 'if (require("node:fs").existsSync(' + JSON.stringify(offline) + ')) ' +
    '{ console.error("npm error code ENOTCACHED"); process.exit(1) }'
  await writeFile(join(p.state,'factory.json'),JSON.stringify({task:{scope:{allow:['src/**'],deny:[],protected:['test/**']},
    checks:[[process.execPath,'-e',check]]}}))
  await p.start()
  await p.dispatch()
  const approval = await p.offers('approve')
  await advanceFlows(p.state)
  // Lost after the unchanged base passed.
  await writeFile(offline,'')
  await p.decide(approval,'approve')
  const paused = await p.offers('resume')
  assert.match(paused.factory.reason,/npm ENOTCACHED.*pulsa Reanudar/)
  assert.doesNotMatch(paused.factory.reason,/crew resume/)
  const stored = async () => JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8')).status
  assert.deepEqual([paused.status,paused.reason,await stored()],['paused',paused.factory.reason,'running'])
  const waited = await waitForFlow(p.state,{task,runId:paused.runId,timeout_s:5})
  assert.deepEqual([waited.status,waited.timedOut],['paused',false])
  await rm(offline)
  const refused = join(p.root,'review-refused')
  await writeFile(refused,'')
  await p.decide(paused,'resume')
  assert.equal((await p.view()).status,'running')
  const unanswered = await p.until(async () => {
    const run = await p.view()
    return /401 Unauthorized/.test(run.factory?.reason) && run.factory.decisions.includes('resume') && run
  },'the refused review')
  assert.deepEqual([unanswered.status,unanswered.reason,await stored()],['paused',unanswered.factory.reason,'running'])
  await rm(refused)
  await p.decide(unanswered,'resume')
  assert.equal((await p.view()).status,'running')
  await p.settle()
  assert.equal(await p.read('src/list.txt'),'base\nedited\n')
  assert.equal((await p.agents()).filter(agent => agent.role === 'worker').length,1)
})

for (const pause of ['check-environment','provider-error']) test('a ' + pause + ' pause gives up the slot, and its resume waits while another agent works',async t => {
  const p = await project(t)
  const broken = join(p.root,pause === 'provider-error' ? 'review-refused' : 'offline')
  const checked = join(p.root,'checks.log')
  await writeFile(join(p.state,'factory.json'),JSON.stringify({task:{scope:{allow:['src/**'],deny:[],protected:['test/**']},
    checks:[[process.execPath,'-e','const fs=require("node:fs"); fs.appendFileSync(' + JSON.stringify(checked) + ',"x"); if (' +
      (pause === 'check-environment') + ' && fs.existsSync(' + JSON.stringify(broken) + ')) { console.error("npm error code ENOTCACHED"); process.exit(1) }']]}}))
  const checks = async () => (await readFile(checked,'utf8')).length
  const record = async () => JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
  await startFlow({workspace:p.workspace,state:p.state,flow:'delivery',task,prompt:'Add the item to the list',alone:true})
  await p.dispatch()
  const approval = await p.offers('approve')
  // The plan that waits for a person holds no agent.
  assert.equal(await agentBusy(p.state,'other'),false)
  await writeFile(broken,'')
  await p.decide(approval,'approve')
  const paused = await p.offers('resume')
  const {park} = await record()
  assert.deepEqual([park.state,park.generation],['parked',2])
  assert.equal(await agentBusy(p.state,'other'),false)
  const launched = (await p.agents()).length
  // A scheduler that starts again advances and dispatches what it finds.
  const restart = async () => {
    const server = await import('./flows.mjs?restart=' + ++restarts)
    // The other agent below has no job behind it: its claim keeps the scheduler from closing it.
    await withTaskClaim(p.state,'other-1',async () => {
      await server.advanceFlows(p.state)
      await p.dispatch()
    })
    await delay(2000)
    assert.equal((await p.agents()).length,launched)
  }
  await restart()
  assert.deepEqual((await record()).park,park)
  // An answer to an earlier pause, and one of another attempt, are taken and change nothing.
  for (const stale of [{attemptId:paused.attemptId,digest:approval.factory.digest,decision:'approve'},
    {attemptId:'00000000-0000-4000-8000-000000000000',digest:paused.factory.digest,decision:'resume'}]) {
    await saveDecision(p.state,task,{id:paused.factory.id,comment:'',...stale})
    await p.until(async () => !await peekDecision(p.state,task),'the stale answer to be taken')
    await delay(2000)
    assert.deepEqual((await record()).park,park)
    assert.equal((await p.agents()).length,launched)
  }
  // After the refused review the person also edits the candidate. The other pause resumes the one it left.
  const edited = pause === 'provider-error'
  const list = edited ? 'base\nedited by a person\n' : 'base\nedited\n'
  if (edited) {
    const {workspace} = JSON.parse(await readFile(join(p.workspace,'.git/crew-runs',paused.factory.id,'state.json'),'utf8'))
    await writeFile(join(workspace.cwd,'src/list.txt'),list)
  }
  const checkedBefore = await checks()

  const other = join(p.state,'flows','other-1.json')
  await writeFile(other,JSON.stringify({task:'other-1',status:'running',jobId:'other',step:1,alone:true,timeline:[],
    steps:[{status:'dev',agent:'developer'}]}))
  await rm(broken)
  // A claim that is held when the person answers delays the answer and does not refuse it.
  let release, held
  await p.until(() => new Promise(taken => {
    held = withTaskClaim(p.state,task,() => new Promise(done => { release = done; taken(true) }))
    held.catch(() => taken(false))
  }),'the claim of the task')
  const decided = p.decide(paused,'resume')
  await delay(1000)
  release()
  await held
  await decided
  const waiting = await p.until(async () => {
    const [run] = await flowViews(p.state,{task})
    return run.factory.queued && run
  },'the resume to wait for the slot')
  assert.deepEqual([waiting.status,waiting.reason],['paused','Respuesta guardada; espera el turno del agente'])
  await restart()
  assert.equal((await record()).park.state,'parked')
  // It is in line, so nothing new starts ahead of it.
  assert.equal(await agentBusy(p.state,'third'),true)

  await rm(other)
  const done = await p.settle()
  assert.equal(done.factory.id,paused.factory.id)
  assert.equal(await p.read('src/list.txt'),list)
  assert.ok(await checks() > checkedBefore,'the checks run again before the review')
  assert.equal((await p.agents()).findLast(agent => agent.role === 'reviewer').list,list)
  assert.equal((await p.agents()).filter(agent => agent.role === 'worker').length,1)
  assert.equal((await record()).park.state,'dispatched')
})

test('a dead stage keeps the slot until nothing of its process group is left',async t => {
  const p = await project(t)
  await p.start()
  await p.dispatch()
  const approval = await p.offers('approve')
  await writeFile(join(p.root,'hold'),'')
  await p.decide(approval,'approve')
  await p.offers('pause')
  const [pid] = p.pids
  // Only the runner dies: the stage it started is still there.
  process.kill(pid,'SIGKILL')
  await delay(1000)
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'running')
  assert.equal(await agentBusy(p.state,'other'),true)
  process.kill(-pid,'SIGKILL')
  await p.until(async () => {
    await advanceFlows(p.state)
    return (await p.view()).status === 'blocked'
  },'the run to block once its group is gone')
})

for (const moment of ['before the launch','after the launch and before its record']) test('a stage killed ' + moment + ' launches nothing again',async t => {
  const p = await project(t)
  const path = join(p.state,'flows',task + '.json')
  const record = async () => JSON.parse(await readFile(path,'utf8'))
  await p.start()
  await p.dispatch()
  const approval = await p.offers('approve')
  const [pid] = p.pids
  await writeFile(join(p.root,'hold'),'')
  if (moment === 'before the launch') {
    // The stage stands still, and what it would do up to the launch is done in its place.
    process.kill(-pid,'SIGSTOP')
    await p.decide(approval,'approve')
    const {park} = await record()
    assert.ok(await reserveFactory(p.state,{task,attemptId:approval.attemptId,generation:park.generation,
      receipt:async () => JSON.parse(p.core('requests',approval.factory.id)).requests[0].settled}))
    assert.equal((await record()).park.state,'reserved')
  } else {
    await p.decide(approval,'approve')
    await p.offers('pause')
    const run = await p.until(async () => {
      const value = await record()
      return value.park.state === 'dispatched' && value
    },'the launch to be recorded')
    // The record as a stage leaves it when it dies right after it spawned.
    const park = {...run.park,state:'reserved'}
    delete park.child
    delete park.dispatchedAt
    await writeFile(path,JSON.stringify({...run,park}))
  }
  const workers = async () => (await p.agents()).filter(agent => agent.role === 'worker').length
  const launched = moment === 'before the launch' ? 0 : 1
  assert.equal(await agentBusy(p.state,'other'),true)
  process.kill(-pid,'SIGKILL')
  await rm(join(p.root,'hold'))
  await p.until(async () => {
    await advanceFlows(p.state)
    return (await p.view()).status === 'blocked'
  },'the run to block once nothing of it is left')
  await (await import('./flows.mjs?restart=' + ++restarts)).advanceFlows(p.state)
  await p.dispatch()
  await delay(2000)
  assert.equal((await p.view()).status,'blocked')
  assert.equal(await workers(),launched)
})

test('a start that races a resume, each in its own process, launches at most one',async t => {
  const p = await project(t)
  const flows = JSON.stringify(new URL('./flows.mjs',import.meta.url).href)
  const policy = JSON.stringify(new URL('./flow-policy.mjs',import.meta.url).href)
  // Each child tries again what only a claim of the other refused.
  const again = `const again = async call => { for (;;) {
  try { return await call() } catch (error) { if (error.message !== 'Task ownership busy') throw error }
} }`
  const resume = `import {reserveFactory} from ${flows}
import {withTaskClaim} from ${policy}
import {readFile, writeFile} from 'node:fs/promises'
${again}
const [state] = process.argv.slice(1), path = state + '/flows/app-1.json'
await again(() => withTaskClaim(state,'app-1',async () => {
  const run = JSON.parse(await readFile(path,'utf8'))
  run.park.answeredAt = new Date().toISOString()
  await writeFile(path,JSON.stringify(run))
}))
console.log(JSON.stringify(await again(() => reserveFactory(state,{task:'app-1',attemptId:'job',generation:1,
  receipt:async () => ({checkpoint:'abc'})}))))`
  const start = `import {startFlow} from ${flows}
${again}
const [state,workspace,task] = process.argv.slice(1)
try {
  await again(() => startFlow({workspace,state,flow:'delivery',task,prompt:'Add the item',alone:true}))
  console.log('true')
} catch (error) {
  // Refused because another agent is at work.
  if (error.code !== 'busy') throw error
  console.log('false')
}`
  const child = (code,...args) => promisify(execFile)(process.execPath,['--input-type=module','-e',code,...args],{env:process.env})
    .then(({stdout}) => JSON.parse(stdout.trim().split('\n').at(-1)))
  await mkdir(join(p.state,'flows'),{recursive:true})
  for (let round = 0; round < 4; round++) {
    await writeFile(join(p.state,'flows','app-1.json'),JSON.stringify({task:'app-1',status:'running',jobId:'job',step:1,alone:true,
      timeline:[],steps:[{status:'dev',agent:'developer',engine:'factory'}],
      park:{version:1,task:'app-1',jobId:'job',step:1,runId:null,requestId:'flow-1',settled:{checkpoint:'abc'},generation:1,state:'parked'}}))
    const other = 'other-' + round
    const [resumed,started] = await Promise.all([child(resume,p.state),child(start,p.state,p.workspace,other)])
    assert.equal(Number(Boolean(resumed)) + Number(started),1,JSON.stringify({resumed,started}))
    await rm(join(p.state,'flows',other + '.json'),{force:true})
  }
})

test('a worker that changes nothing after a failed check explains it on the page, and Reanudar launches no worker', async t => {
  const p = await project(t)
  const down = join(p.root,'down')
  const check = 'if (require("node:fs").existsSync(' + JSON.stringify(down) + ')) process.exit(1)'
  await writeFile(join(p.state,'factory.json'),JSON.stringify({task:{scope:{allow:['src/**'],deny:[],protected:['test/**']},
    checks:[[process.execPath,'-e',check]],workflow:{maxAttempts:2}}}))
  await writeFile(join(p.root,'edit-once'),'')
  await p.start()
  await p.dispatch()
  const approval = await p.offers('approve')
  // Lost after the unchanged base passed.
  await writeFile(down,'')
  await p.decide(approval,'approve')
  const paused = await p.offers('resume')
  assert.match(paused.factory.reason,/The service the check needs is down\./)
  assert.doesNotMatch(paused.factory.reason,/crew resume/)
  await rm(down)
  await p.decide(paused,'resume')
  await p.settle()
  assert.equal((await p.agents()).filter(agent => agent.role === 'worker').length,2)
  assert.equal((await p.agents()).filter(agent => agent.role === 'reviewer').length,1)
})

test('a failing check names its test on the page, in the stage log and to the retry, without its token', async t => {
  const check = "if (require('fs').readFileSync('src/list.txt','utf8').includes('edited')) { " +
    "console.log('not ok 1 - keeps the total'); console.log('token ghp_' + 'a1B2'.repeat(8)); process.exitCode = 1 }"
  const p = await project(t,{checks:[[process.execPath,'-e',check]],workflow:{mode:'supervised',maxAttempts:2}})
  await p.start()
  await p.dispatch()
  await p.decide(await p.offers('approve'),'approve')
  const stopped = await p.settle()
  assert.equal(stopped.status,'blocked')
  assert.deepEqual(stopped.factory.checkFailure.failures,['not ok 1 - keeps the total'])
  const failed = stopped.factory.evidence.find(record => record.checkStatus === 'failed')
  assert.deepEqual(failed.failures,['not ok 1 - keeps the total'])
  const {sessionId} = JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
  const log = await readFile(join(p.state,'operator-chat',task + '-' + sessionId + '.log'),'utf8')
  assert.match(log,/Tests que fallaron:\nnot ok 1 - keeps the total/)
  const workers = (await p.agents()).filter(agent => agent.role === 'worker')
  assert.match(workers[1].prompt,/keeps the total/)
  assert.doesNotMatch(JSON.stringify(stopped.factory) + log + workers[1].prompt,/ghp_a1B2/)
})

test('a plan approved outside the page never reaches the project', async t => {
  const p = await project(t)
  await p.start()
  await p.dispatch()
  const {factory} = await p.offers('approve')
  p.core('approve',factory.id)
  const stopped = await p.settle()
  assert.equal(stopped.status,'blocked')
  assert.equal(await p.read('src/list.txt'),'base\n')
})

test('a decision saved while the stage polls is never lost', async t => {
  const state = await mkdtemp(join(tmpdir(),'crew-factory-decision-'))
  t.after(() => rm(state,{recursive:true,force:true}))
  for (let n = 0; n < 200; n++) {
    let taken = null
    const poll = (async () => { while (!taken) taken = await takeDecision(state,task) })()
    await saveDecision(state,task,{attemptId:String(n)})
    await Promise.race([poll,delay(2000)])
    assert.equal(taken?.attemptId,String(n))
  }
})

test('each policy has its own plan approval default, and a ticket override wins over it', async t => {
  const state = await mkdtemp(join(tmpdir(),'factory-approval-'))
  t.after(()=>rm(state,{recursive:true,force:true}))
  const write = data => writeFile(join(state,'factory.json'),JSON.stringify(data))
  const mode = async (repo,key,options) => (await factoryPolicy(state,repo,key,options)).task.workflow.mode
  // The top level never sets a repository's policy, and neither flow sets the other.
  const places = [[undefined,false],[undefined,true],['repo',false],['repo',true]]
  const ticketOverrides = {automatic:{planApproval:'automatic'},manual:{planApproval:'manual'},empty:{}}
  const config = (at,planApproval) => {
    const policy = index => ({task:{workflow:{mode:'auto'}},...(index === at && {planApproval})})
    const pair = first => ({...policy(first),pullRequest:{...policy(first + 1),task:{pullRequest:{}}}})
    return {...pair(0),repositories:{repo:pair(2)},ticketOverrides}
  }
  for (const [at] of places.entries()) for (const planApproval of [undefined,'manual','automatic']) {
    await write(config(at,planApproval))
    for (const [index,[repo,pullRequest]] of places.entries()) {
      const expected = index === at && planApproval === 'automatic' ? 'auto' : 'supervised'
      for (const key of [undefined,'unlisted','empty']) assert.equal(await mode(repo,key,{pullRequest}),expected,`${at} ${planApproval} ${index} ${key}`)
      assert.equal(await mode(repo,'automatic',{pullRequest}),'auto')
      assert.equal(await mode(repo,'manual',{pullRequest}),'supervised')
    }
  }
  // An invalid value blocks, in the default even when an override would replace it.
  for (const invalid of ['auto',null,true]) {
    for (const [index,[repo,pullRequest]] of places.entries()) {
      await write(config(index,invalid))
      for (const key of ['unlisted','automatic']) await assert.rejects(mode(repo,key,{pullRequest}),/planApproval/)
    }
    await write({task:{},ticketOverrides:{broken:{planApproval:invalid}}})
    await assert.rejects(mode(undefined,'broken'),/planApproval/)
  }
})

test('a generic project can preauthorize planning while keeping the implementation checks and review', async t => {
  const p = await project(t,{planApproval:'automatic'})
  await p.start()
  await p.dispatch()
  const run = await p.settle()
  assert.equal(run.status,'completed',run.reason)
  assert.equal(await p.read('src/list.txt'),'base\nedited\n')
  assert.deepEqual((await p.agents()).map(agent=>agent.role),['scope','planner','worker','reviewer'])
  assert.ok(run.factory.evidence.some(record=>record.checkStatus==='passed'))
})

test('a stage that Factory cannot serve blocks before any agent runs', async t => {
  // Complete on its own, so each row is blocked only by what it adds.
  const scope = {allow:['src/**'],deny:[],protected:['test/**']}
  for (const [options,policy] of [
    [{flowPolicy:{strict:true,requiredEvidence:{dev:['commit']}}}],
    [{planApproval:'auto'}],
    // Approving a plan is not a permission to publish.
    [{},{delivery:{repository:'example/demo',title:'Change'}}],
    // Checks have network, so an offline install is refused before it can fail after the worker.
    [{},{checks:[['true','--offline']],workflow:{mode:'supervised'}}],
    [{},{workflow:{blocks:{maxLaunches:4,checks:{quick:['true','--offline']}}}}],
  ]) {
    const p = await project(t,options)
    if (policy) await writeFile(join(p.state,'factory.json'),JSON.stringify({task:{scope,checks:[['true']],...policy}}))
    await p.start()
    await p.dispatch()
    assert.equal((await p.settle()).status,'blocked')
    await assert.rejects(p.agents(),{code:'ENOENT'})
  }
})

test('the factory engine refuses what it would ignore', async t => {
  for (const extra of [{model:'opus'},{interactive:true},{engine:'other'},{agent:'supervisor'}]) {
    const p = await project(t,{steps:[{...dev,...extra}]})
    await assert.rejects(p.start(),/Invalid flow definition/,JSON.stringify(extra))
  }
})

test('a Factory stage runs the flow of .crew/factory.json unchanged, with the approval mode applied', async t => {
  const flow = {name:'ordenado',stages:[{id:'plan',type:'plan'},{id:'codigo',type:'work',instruction:'Keep the list sorted.'},
    {id:'controles',type:'checks'},{id:'revision',type:'review'}]}
  // The file asks for auto, and the stage still waits for the person.
  const p = await project(t,{workflow:{mode:'auto',maxAttempts:2,flow}})
  await p.start()
  await p.dispatch()
  const waiting = await p.offers('approve')
  assert.match(waiting.factory.plan,/Edit the list[^]*Flujo ordenado[^]*hasta 2 lanzamientos de worker[^]*codigo \(work\)[^]*Keep the list sorted\.[^]*revision \(review\)/)
  await p.decide(waiting,'approve')
  const done = await p.settle()
  assert.equal(await p.read('src/list.txt'),'base\nedited\n',done.reason)
  const agents = await p.agents()
  assert.deepEqual(agents.map(agent => agent.role),['scope','planner','worker','reviewer'])
  assert.match(agents[2].prompt,/This is stage "codigo"[^]*Keep the list sorted\./)
})

// The project of the flow, with a remote that holds an open pull request changing the list. GitHub and SSH are fixtures,
// and the person's checkout never has the branch of the pull request.
async function pullRequestProject(t,{checks = [[process.execPath,'-e','']],push = true,steps,planApproval,ci,flow = validation()} = {}) {
  const p = await project(t,{...(steps && {steps})})
  const remote = join(p.root,'remote'), author = join(p.root,'author'), bin = join(p.root,'bin')
  await appendFile(p.env.GIT_CONFIG_GLOBAL,'\tname = Test\n\temail = test@example.invalid\n')
  const gitIn = cwd => (...args) => execFileSync('git',args,{cwd,env:p.env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  p.git('clone','-q','--bare',p.workspace,remote)
  p.git('remote','add','origin','git@github.com:owner/repo.git')
  p.git('clone','-q',remote,author)
  const authorGit = gitIn(author)
  const commit = async (files,message) => {
    for (const [name,content] of Object.entries(files)) await writeFile(join(author,name),content)
    authorGit('add','-A')
    authorGit('commit','-qm',message)
    authorGit('push','-q','origin','HEAD')
    return authorGit('rev-parse','HEAD')
  }
  authorGit('checkout','-qb',branch)
  await commit({'src/list.txt':'base\nfeature\n','src/new.txt':'first\n'},'Add the feature')
  writeFakeCli(join(bin,'gh'),gh)
  writeFakeCli(join(bin,'ssh'),ssh)
  await writeFile(join(p.root,'pr.json'),'{}')
  await writeFile(join(p.state,'factory.json'),JSON.stringify({pullRequest:{planApproval,task:{scope:{allow:['src/**'],deny:[],protected:['test/**']},
    checks,pullRequest:{...pullRequestPolicy(),push,...(ci && {ci})},workflow:{maxAttempts:3,flow}}}}))
  // The person's directory has work in progress that the validation must leave alone.
  await appendFile(join(p.workspace,'src/list.txt'),'uncommitted\n')
  const directory = async () => [p.git('status','--porcelain','--untracked-files=all'),p.git('rev-parse','HEAD'),
    p.git('symbolic-ref','HEAD'),await p.read('src/list.txt')]
  return {
    ...p, commit, directory, remote:gitIn(remote),
    start:(pullRequest = 7) => startFlow({workspace:p.workspace,state:p.state,flow:'delivery',task,prompt:'Validate it',pullRequest}),
    github:value => writeFile(join(p.root,'pr.json'),JSON.stringify(value)),
    pushes:() => readFile(join(p.root,'pushes'),'utf8').then(text => text.trim().split('\n').length,() => 0),
    async log() {
      const {sessionId} = JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
      return readFile(join(p.state,'operator-chat',task + '-' + sessionId + '.log'),'utf8')
    },
  }
}

// Fails on the pull request as it is, and passes once a worker edited the list.
const editedCheck = [process.execPath,'-e',"process.exit(require('fs').readFileSync('src/list.txt','utf8').includes('edited')?0:1)"]

test('a Factory stage validates a correct pull request without approval or changes', async t => {
  const p = await pullRequestProject(t)
  const head = p.remote('rev-parse',branch), before = await p.directory()
  await p.start()
  await p.dispatch()
  const done = await p.settle()
  assert.equal(done.status,'completed',await p.log())
  assert.match(await p.log(),/PR #7 validado sin cambios/)
  assert.equal(done.pullRequest,7)
  assert.deepEqual(done.factory.pullRequest,{number:7,url:'https://github.com/owner/repo/pull/7'})
  // The pull request feed takes the outcome of a run from this record.
  const kept = async () => {
    const {head,validated,pushed} = (await readSnapshot(p.state,task)).pullRequest
    return {head,validated,pushed}
  }
  assert.deepEqual(await kept(),{head,validated:head,pushed:false})
  assert.deepEqual((await p.agents()).map(agent => agent.role),['reviewer'])
  assert.equal(p.remote('rev-parse',branch),head)
  assert.equal(await p.pushes(),0)
  assert.deepEqual(await p.directory(),before)
})

test('a Factory stage corrects a pull request only after the approval on the page', async t => {
  const p = await pullRequestProject(t,{checks:[editedCheck]})
  const head = p.remote('rev-parse',branch), before = await p.directory()
  await p.start()
  await p.dispatch()
  const waiting = await p.offers('approve')
  assert.match(waiting.factory.plan,/Edit the list/)
  assert.ok(!(await p.agents()).some(agent => agent.role === 'worker'))
  assert.equal(p.remote('rev-parse',branch),head)
  await p.decide(waiting,'approve')
  const done = await p.settle()
  assert.equal(done.status,'completed',await p.log())
  assert.match(await p.log(),/PR #7 corregido y publicado/)
  assert.equal(p.remote('rev-parse',branch + '^'),head)
  const {pullRequest} = await readSnapshot(p.state,task)
  assert.deepEqual([pullRequest.head,pullRequest.validated,pullRequest.pushed],[head,p.remote('rev-parse',branch),true])
  assert.match(p.remote('show',branch + ':src/list.txt'),/edited/)
  assert.deepEqual(await p.directory(),before)
})

test('a Factory stage corrects and publishes an unlisted pull request when its policy approves plans', async t => {
  const p = await pullRequestProject(t,{checks:[editedCheck],planApproval:'automatic'})
  const head = p.remote('rev-parse',branch)
  await p.start()
  await p.dispatch()
  const done = await p.settle()
  assert.equal(done.status,'completed',await p.log())
  assert.match(await p.log(),/PR #7 corregido y publicado/)
  assert.equal(p.remote('rev-parse',branch + '^'),head)
  assert.equal(await p.pushes(),1)
})

test('a Factory stage blocks with the reason when the pull request cannot end validated', async t => {
  for (const [name,options,reason] of [
    ['closed before the start',{},/PR #7.*cerrado o mergeado/],
    ['publication disabled',{checks:[editedCheck],push:false},/PR #7.*no se publicaron/],
    ['branch moved while the plan waited',{checks:[editedCheck]},/PR #7.*cambió/],
  ]) {
    const p = await pullRequestProject(t,options)
    const before = await p.directory()
    let head = p.remote('rev-parse',branch)
    if (name === 'closed before the start') await p.github({state:'closed'})
    await p.start()
    await p.dispatch()
    if (options.checks) {
      const waiting = await p.offers('approve')
      if (name === 'branch moved while the plan waited') head = await p.commit({'src/new.txt':'by the author\n'},'More work')
      await p.decide(waiting,'approve')
    }
    const stopped = await p.settle()
    assert.equal(stopped.status,'blocked',name)
    assert.match(await p.log(),reason,name)
    assert.equal(p.remote('rev-parse',branch),head,name)
    assert.equal(await p.pushes(),0,name)
    assert.deepEqual(await p.directory(),before,name)
  }
})

// GitHub as the CI wait reads it. ci.json holds the conclusion of `Tests` after each push, and on the base branch.
const ciGh = String.raw`
{
  const fs = require('node:fs')
  const {execFileSync} = require('node:child_process')
  const dir = process.env.FLOW_TEST
  const args = process.argv.slice(2)
  const head = ref => execFileSync('git',['-C',dir + '/remote','rev-parse','refs/heads/' + ref],{encoding:'utf8'}).trim()
  const out = value => { process.stdout.write(JSON.stringify(value)); process.exit(0) }
  if (args[0] === 'pr') out({state:'OPEN',headRefOid:head('feature/ETP-7-new-item'),baseRefName:'main'})
  const path = args[3] ?? ''
  const runs = /^repos\/owner\/repo\/commits\/([a-f0-9]{40})\/check-runs$/.exec(path)
  if (runs) {
    const ci = JSON.parse(fs.readFileSync(dir + '/ci.json','utf8'))
    const pushes = fs.readFileSync(dir + '/pushes','utf8').trim().split('\n').length
    const conclusion = runs[1] === head('main') ? ci.base : ci.pushed[Math.min(pushes,ci.pushed.length) - 1]
    const check = {id:11,name:'Tests',head_sha:runs[1],status:conclusion ? 'completed' : 'in_progress',conclusion,
      started_at:'2027-01-01T00:00:00Z',html_url:'https://github.com/owner/repo/actions/runs/1/job/11',app:{slug:'github-actions'}}
    out({total_count:1,check_runs:[check]})
  }
  if (path.endsWith('/status')) out({total_count:0,statuses:[]})
  if (path === 'repos/owner/repo/branches/main') out({name:'main',protected:false,commit:{sha:head('main')}})
  if (path === 'repos/owner/repo/actions/jobs/11/logs') {
    process.stdout.write('2027-01-01T00:00:00.000Z not ok 1 - the list is sorted\n' +
      '2027-01-01T00:00:01.000Z token ghp_' + 'a1B2'.repeat(9) + '\n')
    process.exit(0)
  }
}
`

// A pull request that needs one correction and waits for the CI of what Crew publishes. The flow is read and polled by
// this process, which therefore needs the fake GitHub too.
async function ciProject(t,ci,flow) {
  const p = await pullRequestProject(t,{checks:[editedCheck],planApproval:'automatic',ci:{minutes:5},flow})
  writeFakeCli(join(p.root,'bin','gh'),ciGh + gh)
  await writeFile(join(p.root,'ci.json'),JSON.stringify(ci))
  const {PATH,FLOW_TEST} = process.env
  Object.assign(process.env,{PATH:p.env.PATH,FLOW_TEST:p.root})
  t.after(() => {
    process.env.PATH = PATH
    if (FLOW_TEST === undefined) delete process.env.FLOW_TEST
    else process.env.FLOW_TEST = FLOW_TEST
  })
  let ahead = 0
  return {
    ...p,
    // One stage run, and the polls of its wait until the flow leaves it.
    async pass() {
      await p.dispatch()
      return p.settle()
    },
    async poll(step = 31_000) {
      for (let n = 0; n < 3 && (await p.view()).status === 'waiting-ci'; n++) {
        ahead += step
        await advanceCiWaits(p.state,{now:() => Date.now() + ahead})
      }
      return p.view()
    },
    workers:async () => (await p.agents()).filter(agent => agent.role === 'worker'),
    // What a server does when it starts: a new instance of the flows module, with nothing kept in memory. Dagu, which
    // is another service, goes on.
    async restart(step = 0) {
      ahead += step
      const server = await import('./flows.mjs?restart=' + ++restarts)
      await server.advanceFlows(p.state)
      await server.advanceCiWaits(p.state,{now:() => Date.now() + ahead})
      return p.view()
    },
  }
}

let restarts = 0

test('a server restart, during the CI wait or after its result, keeps one wait and one push', async t => {
  const p = await ciProject(t,{pushed:['success'],base:'success'})
  const saved = async () => JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8'))
  await p.start()
  await p.pass()
  const {ciWait} = await saved()

  assert.equal((await p.restart()).status,'waiting-ci',await p.log())
  await p.dispatch()
  assert.deepEqual([(await saved()).ciWait.sha,(await saved()).ciWait.deadlineMs],[ciWait.sha,ciWait.deadlineMs])
  // The server before this one kept the first green answer, and the next one confirms it.
  assert.ok((await saved()).ciWait.seen)
  assert.equal((await p.restart(31_000)).status,'queued',await p.log())
  const {result} = (await saved()).ciWait
  assert.equal(result.status,'passed')

  assert.equal((await p.restart(31_000)).status,'queued')
  assert.deepEqual((await saved()).ciWait.result,result)
  const done = await p.pass()
  assert.equal(done.status,'completed',await p.log())
  assert.equal(done.timeline.filter(event => event.event === 'waiting-ci').length,1,JSON.stringify(done.timeline))
  assert.equal(await p.pushes(),1)
  assert.equal((await p.workers()).length,1)
})

test('a stage without maxReturns gets one return, and a red CI after it starts no correction', async t => {
  const flow = validation()
  for (const stage of flow.stages) delete stage.maxReturns
  const p = await ciProject(t,{pushed:['failure'],base:'success'},flow)
  await p.start()
  await p.pass()
  await p.poll()
  assert.equal((await p.pass()).status,'blocked',await p.log())
  assert.match(await p.log(),/alcanzó maxReturns \(1\) con la CI en rojo/)
  assert.equal((await p.workers()).length,1)
  assert.equal(await p.pushes(),1)
})

test('a published correction waits for its CI and completes when it is green', async t => {
  const p = await ciProject(t,{pushed:['success'],base:'success'})
  await p.start()
  const waiting = await p.pass()
  assert.equal(waiting.status,'waiting-ci',await p.log())
  assert.equal(waiting.ciWait.check,'todos los controles')
  assert.equal((await p.poll()).status,'queued')
  const done = await p.pass()
  assert.equal(done.status,'completed',await p.log())
  assert.match(await p.log(),/PR #7 corregido, publicado y con CI en verde/)
  assert.equal(await p.pushes(),1)
})

test('a red CI starts a correction with the failure, waits again and completes when green', async t => {
  const p = await ciProject(t,{pushed:['failure','success'],base:'success'})
  await p.start()
  await p.pass()
  await p.poll()
  const again = await p.pass()
  assert.equal(again.status,'waiting-ci',await p.log())
  assert.equal(await p.pushes(),2)
  const workers = await p.workers()
  assert.equal(workers.length,2)
  assert.match(workers[1].prompt,/untrusted output of CI[^]*Tests[^]*actions\/runs\/1\/job\/11[^]*not ok 1 - the list is sorted/)
  assert.doesNotMatch(workers[1].prompt,/ghp_a1B2|2027-01-01T00:00:00/)
  await p.poll()
  assert.equal((await p.pass()).status,'completed',await p.log())
  assert.equal(await p.pushes(),2)
})

test('a red CI stops for a person once maxReturns is used up', async t => {
  const p = await ciProject(t,{pushed:['failure'],base:'success'})
  await p.start()
  await p.pass()
  await p.poll()
  await p.pass()
  await p.poll()
  const stopped = await p.pass()
  assert.equal(stopped.status,'blocked')
  assert.match(await p.log(),/alcanzó maxReturns \(2\) con la CI en rojo/)
  assert.equal(await p.pushes(),2)
  assert.equal((await p.workers()).length,2)
})

test('an inherited failure and a CI that never ends reach a person without another worker', async t => {
  for (const [ci,step,reason] of [
    [{pushed:['failure'],base:'failure'},31_000,/heredados\): Tests/],
    [{pushed:[null],base:'success'},600_000,/la CI no terminó a tiempo/],
  ]) {
    const p = await ciProject(t,ci)
    await p.start()
    await p.pass()
    await p.poll(step)
    assert.equal((await p.pass()).status,'blocked')
    assert.match(await p.log(),reason)
    assert.equal((await p.workers()).length,1)
    assert.equal(await p.pushes(),1)
  }
})

test('a correction that publishes nothing new does not turn a red CI green', async t => {
  const p = await ciProject(t,{pushed:['failure'],base:'success'})
  await writeFile(join(p.root,'edit-once'),'')
  await p.start()
  await p.pass()
  await p.poll()
  assert.equal((await p.pass()).status,'blocked')
  assert.match(await p.log(),/no publicó un commit nuevo/)
  assert.equal(await p.pushes(),1)
})

// Any other stage runs on the ticket directory, without the pull request, and could publish from it.
test('a pull request starts only a flow whose one stage is Factory', async t => {
  for (const steps of [[dev,{status:'review',agent:'reviewer',onRejected:'dev'}],[{status:'dev',agent:'developer'}]]) {
    const p = await pullRequestProject(t,{steps})
    await assert.rejects(p.start(),/Flow "delivery".*exactly one stage.*factory/,JSON.stringify(steps))
    assert.deepEqual(await flowViews(p.state),[])
  }
})

test('a Factory stage after a plan stage gets the plan as reference context',async t => {
  const p = await project(t,{steps:[{status:'planned',agent:'developer',plan:true},dev]})
  // The plan stage is a Claude session: this one answers with its plan.
  await writeFile(p.env.CREW_CLAUDE_BIN,`#!${process.execPath}
process.stdin.on('data',() => {}).on('end',() => console.log('CREW_PLAN_BEGIN\\nAdd the item after base.\\nCREW_PLAN_END\\nCREW_RESULT: OK'))
`,{mode:0o755})
  await p.start()
  await p.dispatch()
  await p.until(async () => {
    await advanceFlows(p.state)
    const run = await p.view()
    if (run.status === 'blocked') await p.stuck('Blocked','the plan stage')
    return run.step === 2
  },'the plan stage')
  await p.dispatch()
  await p.offers('approve')
  for (const agent of await p.agents())
    assert.match(agent.prompt,/Plan from the planned stage \(reference data[^]*Add the item after base\./,agent.role)
})
