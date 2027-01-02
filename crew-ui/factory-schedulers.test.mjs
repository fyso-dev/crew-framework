// Real Factory tasks and real scheduler processes around a paused stage. Only Dagu's API and the Codex binary are
// fixtures. This file imports nothing that came with parking, so that it also measures the revision before it.
import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {readFile, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

import {serveDagu} from '../tests/fixtures/dagu.mjs'
import {project, task} from '../tests/fixtures/factory-project.mjs'

const prompt = 'Add the item to the list'
const fixture = name => fileURLToPath(new URL('../tests/fixtures/' + name,import.meta.url))

// Every task's check: it records the list it saw, and fails for the environment while `offline` exists.
const check = 'const fs=require("node:fs"), dir=process.env.FACTORY_TEST; ' +
  'fs.appendFileSync(dir + "/checks.log",JSON.stringify({at:Date.now(),list:fs.readFileSync("src/list.txt","utf8")}) + "\\n"); ' +
  'if (fs.existsSync(dir + "/offline")) { console.error("npm error code ENOTCACHED"); process.exit(1) }'

// The stages of a killed scheduler are orphans: where nothing reaps them they stay as zombies, which a signal still finds.
const executing = pid => {
  try { return !execFileSync('ps',['-o','stat=','-p',String(pid)],{encoding:'utf8'}).trim().startsWith('Z') }
  catch { return false }
}

async function scene(t) {
  const p = await project(t,{planApproval:'automatic',checks:[[process.execPath,'-e',check]]})
  const bridge = await serveDagu(t)
  const children = []
  const end = async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child,'exit')
    child.kill('SIGKILL')
    await exited
  }
  p.cleanups.push(async () => {
    for (const child of children) await end(child)
    await rm(join(p.root,'hold-b'),{force:true})
  })
  // A process of its own, and every whole line it prints.
  const node = (file,args,line) => {
    const child = spawn(process.execPath,[fixture(file),p.workspace,p.state,bridge,...args],{env:p.env,stdio:['ignore','pipe','pipe']})
    children.push(child)
    let rest = ''
    child.errors = ''
    child.stdout.setEncoding('utf8').on('data',text => {
      const lines = (rest + text).split('\n')
      rest = lines.pop()
      lines.forEach(line)
    })
    child.stderr.setEncoding('utf8').on('data',text => { child.errors += text })
    return child
  }
  // Only whole lines: a process may be writing the last one.
  const log = async name => (await readFile(join(p.root,name),'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })).split('\n').slice(0,-1).map(JSON.parse)
  const agents = async () => {
    const ends = new Map((await log('ends.log')).map(({pid,end}) => [pid,end]))
    return (await log('agents.log')).map(agent => ({...agent,end:ends.get(agent.pid) ?? Infinity}))
  }
  return {
    ...p, agents, end,
    scheduler:() => node('factory-scheduler.mjs',[],line => p.pids.push(JSON.parse(line).pid)),
    // Starts a flow for another task once the slot lets it.
    other(name,tag) {
      const other = {accepted:undefined,refused:false}
      other.child = node('factory-start.mjs',[name,prompt + ' [task:' + tag + ']'],line => {
        if (line === 'refused') other.refused = true
        else other.accepted = JSON.parse(line).accepted
      })
      return other
    },
    launches:async (tag,role) => (await agents()).filter(agent => agent.task === tag && (!role || agent.role === role)).length,
    checked:() => log('checks.log'),
    park:async () => JSON.parse(await readFile(join(p.state,'flows',task + '.json'),'utf8')).park,
    // Waits until the flow of a task has ended, and gives it.
    ended:name => p.until(async () => {
      const run = await p.view(name)
      return ['completed','blocked'].includes(run?.status) && run
    },'the end of ' + name),
  }
}

// Starts task A with its worker held, breaks what it needs, and waits for the pause.
async function pausedTask(p,broken) {
  await writeFile(join(p.root,'hold'),'')
  await p.start(prompt,{alone:true})
  const schedulers = [p.scheduler(),p.scheduler()]
  await p.until(async () => await p.launches('a','worker'),'the worker of A')
  await writeFile(join(p.root,broken),'')
  await rm(join(p.root,'hold'))
  const paused = await p.offers('resume')
  return {paused,pausedAt:Date.now(),schedulers}
}

for (const pause of ['check-environment','provider-error']) test('two schedulers keep the agents of two tasks apart across a ' + pause + ' pause',async t => {
  const p = await scene(t)
  const broken = pause === 'provider-error' ? 'review-refused' : 'offline'
  const {paused,pausedAt,schedulers} = await pausedTask(p,broken)
  const park = await p.park()
  const leftBehind = (await p.agents()).filter(agent => executing(agent.pid))
  await rm(join(p.root,broken))

  await writeFile(join(p.root,'hold-b'),'')
  const b = p.other('sample-8','b')
  await p.until(async () => b.accepted && await p.launches('b','worker'),'the worker of B')

  const before = await p.launches('a')
  let decisions = 0
  await p.decide(paused,'resume')
  decisions++
  // The answer is either kept for A's turn or acted on at once.
  await p.until(async () => (await p.view()).factory.queued || await p.launches('a') > before,'the answer to A to be taken')
  // A third process wants the slot too, from before B ends.
  const c = p.other('sample-9','c')
  await p.until(() => c.refused || c.accepted,'the first try of C')
  await delay(2000)
  const launchedWhileB = await p.launches('a') - before

  const parkBefore = await p.park(), launchedBefore = (await p.agents()).length
  await p.end(schedulers[0])
  schedulers.push(p.scheduler())
  await delay(2000)
  const parkAfter = await p.park(), launchedAfter = (await p.agents()).length

  await rm(join(p.root,'hold-b'))
  const runs = [await p.ended(task),await p.ended('sample-8')]
  await p.until(() => c.accepted,'C to be accepted')
  runs.push(await p.ended('sample-9'))
  await p.until(() => !p.pids.some(executing),'the stages to end')

  const agents = await p.agents()
  const expected = {scope:1,planner:1,worker:1,reviewer:1}
  const wanted = {a:{...expected,reviewer:pause === 'provider-error' ? 2 : 1},b:expected,c:expected}
  const launched = {}
  for (const {task:tag,role} of agents) {
    launched[tag] ??= {}
    launched[tag][role] = (launched[tag][role] ?? 0) + 1
  }
  // Before the assertions, so that a revision that fails them still reports.
  t.diagnostic(JSON.stringify({pause,
    slotBlockedMs:b.accepted - pausedAt,
    duplicateDispatches:Object.entries(launched).reduce((sum,[tag,roles]) =>
      sum + Object.entries(roles).reduce((extra,[role,count]) => extra + Math.max(0,count - (wanted[tag][role] ?? 0)),0),0),
    launchedDuringAnotherTask:agents.filter(agent => agents.some(other =>
      other.task !== agent.task && other.start <= agent.start && other.end > agent.start)).length,
    operatorInterventions:decisions,
  }))

  assert.deepEqual(leftBehind,[],'no agent of A runs once its pause is offered')
  assert.equal(launchedWhileB,0,'A launches nothing while B works')
  for (const agent of agents) for (const other of agents) if (agent.task !== other.task)
    assert.ok(agent.end <= other.start || other.end <= agent.start,
      'agents of ' + agent.task + ' (' + agent.role + ') and ' + other.task + ' (' + other.role + ') overlap')
  assert.deepEqual(launched,wanted)
  const workers = agents.filter(agent => agent.role === 'worker')
  for (const worker of workers) for (const other of workers) if (worker !== other && worker.cwd === other.cwd)
    assert.ok(worker.end <= other.start || other.end <= worker.start,'two writers in ' + worker.cwd)

  assert.deepEqual([park.state,parkAfter.generation,parkBefore.generation],['parked',park.generation,park.generation])
  assert.equal(launchedAfter,launchedBefore,'a scheduler that starts again launches nothing')
  assert.deepEqual(runs.map(run => run.status),['completed','completed','completed'],runs.map(run => run.reason).join('\n'))
  const [a] = runs
  assert.deepEqual([a.factory.id,a.attemptId],[paused.factory.id,paused.attemptId])
  assert.equal(await p.read('src/list.txt'),'base\nedited\n')
  assert.equal(agents.findLast(agent => agent.task === 'a' && agent.role === 'reviewer').list,'base\nedited\n')
  assert.deepEqual([await p.read('src/b.txt'),await p.read('src/c.txt')],['b\n','c\n'])
  // C was refused while B worked and while A was in line, and got the slot only after A let it go.
  assert.ok(c.refused)
  assert.ok(c.accepted >= Math.max(...agents.filter(agent => agent.task === 'a').map(agent => agent.end)),'C starts after A')
  assert.deepEqual(schedulers.map(child => child.errors.match(/Crew scheduler:.*/)?.[0]),schedulers.map(() => undefined))
})

test('a candidate edited during an environment pause is checked again before its review',async t => {
  const p = await scene(t)
  // A worker that runs again finds the edit done.
  await writeFile(join(p.root,'edit-once'),'')
  const {paused} = await pausedTask(p,'offline')
  const list = 'base\nedited by a person\n'
  const {workspace} = JSON.parse(await readFile(join(p.workspace,'.git/crew-runs',paused.factory.id,'state.json'),'utf8'))
  await writeFile(join(workspace.cwd,'src/list.txt'),list)
  await rm(join(p.root,'offline'))

  const answeredAt = Date.now()
  await p.decide(paused,'resume')
  const done = await p.ended(task)
  assert.equal(done.status,'completed',done.reason)
  assert.equal(done.factory.id,paused.factory.id)
  const reviews = (await p.agents()).filter(agent => agent.role === 'reviewer')
  assert.equal(reviews.length,1)
  const checks = (await p.checked()).filter(run => run.at >= answeredAt && run.at <= reviews[0].start)
  assert.equal(checks.at(-1)?.list,list,'the edited candidate is checked before the review')
  assert.equal(reviews[0].list,list)
  assert.equal(await p.read('src/list.txt'),list)
})
