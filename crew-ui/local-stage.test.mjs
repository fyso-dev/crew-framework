// A flow stage that runs a command of the project: real flows, scheduler, launcher and `crew run`. Only Dagu's API is
// a fixture, and there is no Claude binary, so no model can have run.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {advanceCiWaits, advanceFlows, flowViews, retryFlow, saveFlow, startFlow, stopFlow, templateVersion} from './flows.mjs'
import {createDispatcher, runDue, startScheduler} from './scheduler.mjs'

const crewCli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const task = 'sample-7'
const sync = {status:'dev',agent:'developer',engine:'local'}
const then = {status:'review',agent:'reviewer',engine:'local',onRejected:'dev'}
// The behaviour of each stage is a file the test writes, so it can change between attempts.
const script = `const fs = require('node:fs')
const [status] = process.argv.slice(2)
fs.appendFileSync('runs.log',status + ' ' + process.env.CREW_MODEL + ' ' + process.env.CREW_SESSION + '\\n')
const plan = fs.existsSync(status + '.json') ? JSON.parse(fs.readFileSync(status + '.json','utf8')) : {}
if (plan.print) console.log(plan.print)
if (plan.pause) {
  const timer = setInterval(() => { if (fs.existsSync('resume')) clearInterval(timer) },20)
  setTimeout(() => process.exit(1),8000).unref()
}
if (plan.hold) { fs.writeFileSync('held',String(process.pid)); setInterval(() => {},1000) }
else process.exitCode = plan.exit ?? 0
`
// bin/crew of a project with ticket worktrees: logs, then runs the real crew.mjs inside the ticket's worktree.
const binCrew = `#!/usr/bin/env bash
set -euo pipefail
ticket="$1"; shift
workspace="$(cd "$(dirname "$0")/.." && pwd -P)"
printf '%s %s\\n' "$ticket" "$*" >> "$workspace/adapter.log"
shift
export CREW_SESSION="$ticket"
cd "$workspace/worktrees/$ticket"
exec node "$CREW_REPO/crew.mjs" run --state-root "$workspace" --cwd "$PWD" "$@"
`

async function project(t,{steps = [sync,then],flowPolicy = {},commands,ticket,claude} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-local-stage-')))
  const workspace = join(root,'ws'), state = join(workspace,'.crew')
  await mkdir(workspace)
  const env = {...process.env,HOME:root,CLAUDE_CONFIG_DIR:join(root,'claude'),CREW_CLAUDE_BIN:claude ?? join(root,'missing-claude')}
  delete env.CREW_LAUNCH_ADAPTERS
  execFileSync(process.execPath,[crewCli,'init','--state-root',workspace],{cwd:workspace,stdio:'pipe'})
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer','supervisor']) await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  await mockDagu(t,state)
  const etendo = Boolean(ticket), key = ticket ?? task
  // Without a ticket the stages run from the project root.
  const cwd = etendo ? join(workspace,'worktrees',ticket) : workspace
  if (etendo) {
    env.CREW_REPO = fileURLToPath(new URL('..',import.meta.url))
    await mkdir(join(workspace,'bin'))
    await writeFile(join(workspace,'bin','crew'),binCrew,{mode:0o755})
    await mkdir(cwd,{recursive:true})
    execFileSync('git',['init','-q'],{cwd,stdio:'pipe'})
  }
  await writeFile(join(cwd,'stage.cjs'),script)
  const localStages = commands ?? Object.fromEntries(['dev','review'].map(status => [status,[process.execPath,'stage.cjs',status]]))
  const configure = value => writeFile(join(state,'workflow.json'),JSON.stringify({flowPolicy,localStages:value}))
  await configure(localStages)
  await writeFile(join(state,'flows.json'),JSON.stringify({delivery:{steps,after:[]}}))

  const pids = []
  const alive = pid => { try { process.kill(pid,0); return true } catch { return false } }
  const until = async (check,what) => {
    for (const end = Date.now() + 20_000; Date.now() < end; await delay(50)) if (await check()) return
    assert.fail('Timed out: ' + what)
  }
  t.after(async () => {
    for (const pid of pids) if (alive(pid)) process.kill(-pid,'SIGTERM')
    await until(() => !pids.some(alive),'the stage processes to end')
    await rm(root,{recursive:true,force:true,maxRetries:5})
  })
  const view = async () => (await flowViews(state))[0]
  const read = name => readFile(join(cwd,name),'utf8')
  const launch = createDispatcher({workspace,state,env,etendo})
  const dispatchJob = async (job,wake) => {
    const result = await launch(job,wake)
    pids.push(result.pid)
    return result
  }
  const dispatch = async () => {
    const errors = []
    await runDue({state,workspace,now:() => Date.now() + 1000,dispatch:async job => {
      try { return await dispatchJob(job) }
      catch (error) { errors.push(error.message); throw error }
    }})
    assert.deepEqual(errors,[])
  }
  return {
    workspace, state, view, read, configure, dispatch, dispatchJob, until, alive,
    active:() => pids.some(alive),
    plan:(status,value) => writeFile(join(cwd,status + '.json'),JSON.stringify(value)),
    start:() => startFlow({workspace,state,flow:'delivery',task:key,prompt:'Sync the state',etendo}),
    record:async () => JSON.parse(await readFile(join(state,'flows',key + '.json'),'utf8')),
    async stage() {
      await dispatch()
      await until(() => !pids.some(alive),'the stage process to end')
      await advanceFlows(state)
      return view()
    },
    async log() {
      const {sessionId} = JSON.parse(await readFile(join(state,'flows',key + '.json'),'utf8'))
      return readFile(join(state,'operator-chat',key + '-' + sessionId + '.log'),'utf8')
    },
  }
}

for (const stop of [false,true]) test('scheduler wakes on flow dispatch and local exit' + (stop ? ' unless stopped' : ''), async t => {
  const p = await project(t)
  await p.plan('dev',{pause:true})
  await p.start()
  const scheduler = startScheduler({state:p.state,intervalMs:60_000,dispatch:p.dispatchJob})
  try {
    await p.until(async () => (await p.record()).status === 'running','dispatch wake')
    if (stop) await scheduler.stop()
    await writeFile(join(p.workspace,'resume'),'')
    if (stop) {
      await p.until(() => !p.active(),'stage exit')
      await delay(150)
      assert.equal((await p.record()).status,'running')
    } else {
      await p.until(async () => (await p.view()).status === 'completed','exit wake')
      assert.equal(await p.read('runs.log'),'dev local ' + task + '\nreview local ' + task + '\n')
    }
  } finally { await scheduler.stop() }
})

test('two notifications during a scan request one follow-up, without overlapping scans', async t => {
  const p = await project(t)
  await p.plan('dev',{pause:true})
  await p.start()
  const hold = Promise.withResolvers()
  let wake, scans = 0
  const scheduler = startScheduler({state:p.state,intervalMs:60_000,
    dispatch:(job,notify) => { wake = notify; return p.dispatchJob(job,notify) },
    dagu:{stop:() => {},ensure:() => {
      if (++scans === 2) {
        wake()
        wake()
        return hold.promise
      }
    }},
  })
  try {
    await p.until(() => scans >= 2,'the dispatch scan')
    await delay(100)
    assert.equal(scans,2)
    hold.resolve()
    await p.until(() => scans >= 3,'one follow-up scan')
    await delay(100)
    assert.equal(scans,3)
  } finally {
    hold.resolve()
    await scheduler.stop()
    await writeFile(join(p.workspace,'resume'),'')
  }
})

test('local stages complete a flow with their commands and no model', async t => {
  const p = await project(t)
  await p.plan('dev',{print:'State synced.'})
  await p.start()
  const next = await p.stage()
  assert.equal((await p.record()).step,2)
  assert.notEqual(next.status,'blocked')
  assert.match((await p.record()).handoff,/State synced\./)
  assert.equal((await p.stage()).status,'completed')
  assert.equal(await p.read('runs.log'),'dev local ' + task + '\nreview local ' + task + '\n')
})

test('local stages run in the worktree of their ticket, through its bin/crew and with no model', async t => {
  const p = await project(t,{ticket:'ETP-1'})
  await p.plan('dev',{print:'State synced.'})
  await p.start()
  assert.notEqual((await p.stage()).status,'blocked')
  assert.equal((await p.record()).step,2)
  assert.equal((await p.stage()).status,'completed')
  // The script and its log exist only in the worktree, so the commands ran there.
  assert.equal(await p.read('runs.log'),'dev local ETP-1\nreview local ETP-1\n')
  assert.match(await readFile(join(p.workspace,'adapter.log'),'utf8'),/^ETP-1 run -- claude-/)
})

test('exit 3 returns the flow and any other failure blocks it until a retry', async t => {
  const p = await project(t)
  await p.start()
  await p.stage()
  await p.plan('review',{exit:3,print:'Out of date.'})
  await p.stage()
  assert.equal((await p.record()).step,1)
  await p.plan('dev',{exit:1,print:'CREW_RESULT: OK'})
  const blocked = await p.stage()
  assert.equal(blocked.status,'blocked')
  assert.equal((await p.record()).step,1)
  assert.match(await p.log(),/exited with 1\.\n· CREW_RESULT: OK\nCREW_RESULT: BLOCKED\n$/)
  await p.plan('dev',{})
  await retryFlow({state:p.state,task,attemptId:blocked.attemptId})
  await p.stage()
  assert.equal((await p.record()).step,2)
})

test('a program that does not exist blocks, and the run keeps the command it pinned', async t => {
  const p = await project(t,{steps:[sync],commands:{dev:['crew-no-such-program']}})
  await p.start()
  await p.configure({dev:[process.execPath,'stage.cjs','dev']})
  assert.equal((await p.stage()).status,'blocked')
  assert.match(await p.log(),/did not start \(ENOENT\)/)
})

test('a strict policy takes the final evidence line of the command and blocks without it', async t => {
  const p = await project(t,{steps:[sync,then],flowPolicy:{strict:true}})
  await p.plan('dev',{print:'Checked.\nCREW_EVIDENCE: {"summary":"State synced."}'})
  await p.start()
  await p.stage()
  assert.equal((await p.record()).handoff,'State synced.')
  await p.plan('review',{print:'CREW_EVIDENCE: {"summary":"Early."}\nMore output.'})
  assert.equal((await p.stage()).status,'blocked')
})

test('stopping a local stage ends its command', async t => {
  const p = await project(t,{steps:[sync]})
  await p.plan('dev',{hold:true})
  const started = await p.start()
  await p.dispatch()
  await p.until(() => p.read('held').then(Boolean,() => false),'the command to run')
  const pid = Number(await p.read('held'))
  const run = await p.record()
  await stopFlow({state:p.state,task,runId:run.dagu.runId ?? started.dagu.runId,source:'ui'})
  await p.until(() => !p.alive(pid),'the command to end')
  assert.equal((await p.view()).status,'stopped')
})

// A `claude` that records its arguments and answers what the test wrote in answer.json.
async function fallbackProject(t) {
  const claude = join(await realpath(await mkdtemp(join(tmpdir(),'crew-fake-claude-'))),'claude')
  await writeFile(claude,`#!${process.execPath}
const fs = require('node:fs'), dir = require('node:path').dirname(__filename)
fs.appendFileSync(dir + '/calls',JSON.stringify([...process.argv.slice(2),fs.readFileSync(0,'utf8')]) + '\\n')
const answer = fs.existsSync(dir + '/answer.json') ? JSON.parse(fs.readFileSync(dir + '/answer.json','utf8')) : 'Decided.\\nCREW_RESULT: OK'
console.log(answer)
`,{mode:0o755})
  t.after(() => rm(join(claude,'..'),{recursive:true,force:true}))
  const p = await project(t,{steps:[{...sync,fallback:true},then],claude})
  return Object.assign(p,{
    answer:text => writeFile(join(claude,'..','answer.json'),JSON.stringify(text)),
    calls:() => readFile(join(claude,'..','calls'),'utf8').then(text => text.trim().split('\n').map(JSON.parse),
      error => { if (error.code === 'ENOENT') return []; throw error }),
  })
}

test('a command that decides launches no model, even when it prints the undecided line itself', async t => {
  const p = await fallbackProject(t)
  await p.plan('dev',{print:'CREW_RESULT: UNDECIDED'})
  await p.start()
  await p.stage()
  assert.equal((await p.record()).step,2)
  assert.deepEqual(await p.calls(),[])
})

test('an undecided command hands the stage to its agent, once, with its report', async t => {
  const p = await fallbackProject(t)
  await p.plan('dev',{exit:4,print:'Two rows claim the ticket.'})
  await p.start()
  await p.stage()
  const undecided = await p.record()
  assert.equal(undecided.step,1)
  assert.equal(undecided.undecided.step,1)
  await p.stage()
  assert.equal((await p.record()).step,2)
  assert.equal((await p.record()).undecided,undefined)
  const calls = await p.calls()
  assert.equal(calls.length,1)
  const call = calls[0].join('\n')
  assert.ok(calls[0].includes(undecided.routes[0].model),call)
  assert.match(call,/Two rows claim the ticket\./)
  assert.doesNotMatch(call,/Sync the state/)
  assert.equal(await p.read('runs.log'),'dev local ' + task + '\n')
})

test('a blocked agent is retried through the command, and other failures launch no model', async t => {
  const p = await fallbackProject(t)
  await p.plan('dev',{exit:1})
  await p.start()
  const failed = await p.stage()
  assert.equal(failed.status,'blocked')
  assert.deepEqual(await p.calls(),[])
  await p.plan('dev',{exit:4,print:'Unclear.'})
  await retryFlow({state:p.state,task,attemptId:failed.attemptId})
  await p.stage()
  await p.answer('Cannot tell.\nCREW_RESULT: BLOCKED')
  const blocked = await p.stage()
  assert.equal(blocked.status,'blocked')
  await retryFlow({state:p.state,task,attemptId:blocked.attemptId})
  assert.equal((await p.record()).undecided,undefined)
  await p.stage()
  assert.equal((await p.calls()).length,1)
  assert.equal(await p.read('runs.log'),('dev local ' + task + '\n').repeat(3))
})

test('a CI wait of the agent resumes its session, without running the command again', async t => {
  const p = await fallbackProject(t)
  const sha = 'a'.repeat(40)
  await writeFile(join(p.workspace,'gh'),`#!${process.execPath}
if (process.argv[2] === 'api') { console.log('{"total_count":0,"check_runs":[]}'); process.exit(0) }
console.log(JSON.stringify({state:'OPEN',headRefOid:'${sha}',statusCheckRollup:[{name:'Tests',status:'COMPLETED',conclusion:'SUCCESS'}]}))
`,{mode:0o700})
  const path = process.env.PATH
  process.env.PATH = p.workspace + ':' + path
  t.after(() => { process.env.PATH = path })
  await p.plan('dev',{exit:4,print:'Waiting on a check.'})
  await p.start()
  await p.stage()
  await p.answer('CREW_WAIT_CI: ' + JSON.stringify({repo:'example/repo',pr:42,sha,check:'Tests',minutes:1}) +
    '\nCREW_RESULT: WAIT_CI')
  assert.equal((await p.stage()).status,'waiting-ci')
  const waiting = await p.record()
  await advanceCiWaits(p.state,{now:() => waiting.ciWait.nextCheckMs})
  await p.answer('Passed.\nCREW_RESULT: OK')
  await p.stage()
  assert.equal((await p.record()).step,2)
  const calls = await p.calls()
  assert.equal(calls.length,2)
  assert.ok(calls[1].includes('--resume') && calls[1].includes(waiting.sessionId),calls[1].join('\n'))
  assert.equal(await p.read('runs.log'),'dev local ' + task + '\n')
})

test('exit 4 blocks a step without fallback', async t => {
  const p = await project(t,{steps:[sync]})
  await p.plan('dev',{exit:4})
  await p.start()
  assert.equal((await p.stage()).status,'blocked')
  assert.match(await p.log(),/exited with 4\./)
})

test('fallback is a boolean of local stages only, and does not change other templates', async t => {
  const p = await project(t)
  for (const step of [{...sync,engine:'factory',fallback:true},{status:'dev',agent:'developer',fallback:false},{...sync,fallback:'yes'}])
    await assert.rejects(saveFlow({workspace:p.workspace,state:p.state,flow:'other',mode:'create',steps:[step]}),
      /Invalid flow definition/,JSON.stringify(step))
  assert.equal(templateVersion([sync],[]),templateVersion([{...sync,fallback:undefined}],[]))
  assert.notEqual(templateVersion([sync],[]),templateVersion([{...sync,fallback:true}],[]))
})

test('a local stage is refused without its command, with a model option or with a malformed list', async t => {
  const p = await project(t,{commands:{dev:[process.execPath,'--version']}})
  await assert.rejects(p.start(),/local stage review has no command/)
  for (const extra of [{model:'sonnet'},{interactive:true},{plan:true},{agent:'supervisor'},{engine:'shell'}])
    await assert.rejects(saveFlow({workspace:p.workspace,state:p.state,flow:'other',mode:'create',steps:[{...sync,...extra}]}),
      /Invalid flow definition/,JSON.stringify(extra))
  await assert.rejects(saveFlow({workspace:p.workspace,state:p.state,flow:'other',mode:'create',steps:[{...sync,plan:true}]}),
    /the plan stage cannot be interactive or use an engine/)
  for (const value of [{dev:'node x'},{dev:[]},{dev:['']},{dev:['a\nb']},{dev:['x'.repeat(201)]},{dev:Array(21).fill('x')},{nope:['x']},[]]) {
    await p.configure(value)
    await assert.rejects(p.start(),/workflow\.json/,JSON.stringify(value))
  }
})
