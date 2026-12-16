import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { planned, request, worker } from './fixtures/queue-plan.mjs'

const comparable = {...request,criteria:[{...request.criteria[1],inputs:['other.txt'],output:'other-clean.txt'}]}
function read(result,code=0) {
  assert.equal(result.status,code,result.stdout+result.stderr)
  return JSON.parse(result.stdout)
}

function scenario(t,configure) {
  const fx = planned(t)
  configure?.(fx)
  worker(fx,'repair')
  assert.equal(fx.invoke('batch').status,0)
  const [source] = fx.outcomes()
  assert.ok(source.lesson)
  const plan = name => {
    fx.save(comparable,name)
    return read(fx.plan(name)).steps[0]
  }
  assert.equal(plan('frozen').memory.selected,source.id)
  fx.save(comparable,'consumer')
  worker(fx,'format-only')
  assert.equal(fx.invoke('consumer').status,0)
  const report = read(fx.plan('consumer','report'))
  assert.equal(report.criteria[0].lesson,source.id)
  assert.equal(fx.get('other-clean.txt'),'SÉRIE B\n')
  const {proof,event} = report.criteria[0].approval
  const file = join(fx.history,'consumer.measurements.json')
  const assessment = {task:'line',proof,correct:false}
  const reject = (overrides={}) => writeFileSync(file,JSON.stringify({
    plan:report.plan.id,through:report.through,coverage:'complete',interventions:[],
    assessments:[assessment],...overrides,
  }))
  const log = join(fx.history,'lessons.quarantine.jsonl')
  const entries = () => existsSync(log) ? readFileSync(log,'utf8').split('\n').filter(Boolean).map(JSON.parse) : []
  const pilot = () => read(fx.plan('consumer','pilot'),2)
  const recall = () => read(fx.run('recall','--state-root','../state','normalize')).map(row => row.id)
  return {fx,source,plan,assessment,event,file,reject,log,entries,pilot,recall}
}

test('a rejected reuse quarantines its actual source after restart without editing historical outcomes', t => {
  const {fx,source,plan,event,assessment,file,reject,entries,pilot,recall} = scenario(t)
  const outcomes = fx.outcomes(), audit = fx.audit('consumer')
  assert.deepEqual(recall(),[source.id])
  reject()
  assert.deepEqual(recall(),[])
  assert.deepEqual(entries(),[])
  const decision = pilot()
  assert.equal(decision.reason,'incorrect-delivery')
  assert.deepEqual(decision.quarantine,[{delivery:event,source:source.id,reason:'rejected-reuse'}])
  const [row] = entries()
  assert.equal(row.queue,'consumer')
  assert.equal(row.proof,assessment.proof)
  assert.equal(row.agent,'operator')
  assert.equal(row.session,'QUEUE')
  assert.equal(row.through,audit.at(-1).id)
  assert.equal(row.plan,audit[0].id)
  assert.deepEqual(pilot(),decision)
  unlinkSync(file)
  assert.deepEqual(recall(),[])
  assert.equal(pilot().reason,'incorrect-delivery')
  assert.deepEqual(entries(),[row])
  assert.deepEqual(fx.outcomes(),outcomes)
  assert.deepEqual(fx.audit('consumer'),audit)
  const step = plan('next')
  assert.equal(step.memory.selected,null)
  assert.equal(step.memory.skipped['rejected-reuse'],1)
  worker(fx)
  assert.equal(fx.invoke('frozen').status,0)
  const start = fx.audit('frozen')[1]
  assert.equal(start.worker,'backup')
  assert.equal(start.declined,source.id)
  assert.equal(start.reuse,undefined)
  assert.equal(start.preflight,undefined)
  assert.deepEqual(entries(),[row])
})

test('dispatch and planning discover feedback even when nobody requested a pilot report', t => {
  for (const first of ['dispatch','plan']) {
    const {fx,plan,source,reject,file,entries} = scenario(t)
    reject({coverage:'partial',interventions:undefined})
    if (first === 'plan') assert.equal(plan('after').memory.selected,null)
    else {
      worker(fx)
      assert.equal(fx.invoke('frozen').status,0)
      assert.equal(fx.audit('frozen')[1].declined,source.id)
    }
    assert.deepEqual(entries().map(row => row.source),[source.id])
    unlinkSync(file)
    assert.equal(plan('later').memory.selected,null)
  }
})

async function duringReview(fx,mode,task,submit) {
  worker(fx,mode,task)
  const child = fx.start('flow','ok')
  const exited = once(child,'exit')
  const started = join(fx.root,'review-started')
  const deadline = Date.now()+6000
  try {
    while (!existsSync(started) && child.exitCode === null && Date.now() < deadline) await delay(20)
    assert.ok(existsSync(started))
    submit()
  } finally {
    fx.release()
    await exited
  }
  assert.equal(child.exitCode,0)
}

test('the next step sees feedback submitted while its predecessor is under review', async t => {
  const {fx,source,reject,entries} = scenario(t)
  fx.save({...request,criteria:[{...request.criteria[0],id:'first'},...comparable.criteria]},'flow')
  const plan = read(fx.plan('flow'))
  assert.equal(plan.steps[1].memory.selected,source.id)
  await duringReview(fx,'ok','first',() => reject())
  const start = fx.audit('flow').find(e => e.task === 'line' && e.to === 'working')
  assert.equal(start.worker,'backup')
  assert.equal(start.declined,source.id)
  assert.equal(start.preflight,undefined)
  assert.deepEqual(entries().map(row => row.source),[source.id])
})

test('a veto submitted during the next review survives that queue advancing without extending coverage', async t => {
  for (const first of ['plan','pilot']) {
    const {fx,source,plan,entries,recall} = scenario(t)
    const count = {...request.criteria[0],inputs:['other-clean.txt'],output:'other-total.txt'}
    fx.save({...request,criteria:[...comparable.criteria,count]},'flow')
    const file = join(fx.history,'flow.measurements.json')
    let receipt, through
    await duringReview(fx,'format-only','total',() => {
      const events = fx.audit('flow')
      receipt = events.find(e => e.to === 'done')
      assert.equal(receipt.reuse,source.id)
      assert.equal(fx.get('other-clean.txt'),'SÉRIE B\n')
      assert.equal(events.at(-1).to,'reviewing')
      through = events.at(-1).id
      writeFileSync(file,JSON.stringify({plan:receipt.plan,through,coverage:'complete',interventions:[],
        assessments:[{task:receipt.task,proof:receipt.proof,correct:false}]}))
    })
    assert.notEqual(fx.audit('flow').at(-1).id,through)
    if (first === 'plan') assert.equal(plan('another').memory.selected,null)
    const decision = read(fx.plan('flow','pilot'),2)
    assert.equal(decision.reason,'incorrect-delivery')
    assert.equal(decision.interventionStatus,'unmeasured')
    assert.equal(decision.humanSecondsPerStart,null)
    assert.equal(decision.autonomy.strict,null)
    assert.deepEqual(entries().map(e => [e.source,e.delivery,e.through]),[[source.id,receipt.id,through]])
    unlinkSync(file)
    assert.deepEqual(recall(),[])
    assert.equal(plan('later').memory.selected,null)
  }
})

test('unknown snapshots, pre-delivery or contradictory evidence cannot choose a source for quarantine', t => {
  const {fx,source,plan,assessment,reject,entries,pilot} = scenario(t)
  const before = fx.audit('consumer').at(-2).id
  for (const [i,invalid] of [{plan:'unrelated'},{through:before},{through:'unknown'},{through:undefined},
    {assessments:[{...assessment,proof:source.queue.proof}]},
    {assessments:[{...assessment,task:'total'}]},
    {assessments:[assessment,{...assessment,correct:true}]}].entries()) {
    reject(invalid)
    assert.equal(pilot().status,'incomplete')
    assert.equal(plan('control-'+i).memory.selected,source.id)
    assert.deepEqual(entries(),[])
  }
  reject({assessments:[{...assessment,source:'invented'}]})
  assert.equal(pilot().quarantine[0].source,source.id)
})

test('quarantine is scoped to the linked lesson and survives the next correction', t => {
  const {fx,source,plan,assessment,reject,pilot,entries,recall} = scenario(t)
  reject()
  pilot()
  reject({assessments:[{...assessment,correct:true}]})
  assert.equal(pilot().reason,'incorrect-delivery')
  assert.equal(plan('fresh').memory.selected,null)
  worker(fx,'repair')
  assert.equal(fx.invoke('fresh').status,0)
  const fresh = fx.outcomes().at(-1)
  assert.ok(fresh.lesson)
  assert.notEqual(fresh.id,source.id)
  assert.deepEqual(recall(),[fresh.id])
  assert.equal(plan('confirmed').memory.selected,fresh.id)
  assert.deepEqual(entries().map(e => e.source),[source.id])
})

test('a pilot incident persists and truncating the safety log cannot reactivate a lesson', t => {
  const {fx,reject,log,entries,pilot,source,file} = scenario(t)
  reject({assessments:[],incidents:['scope-violation']})
  assert.equal(pilot().reason,'scope-violation')
  assert.equal(entries()[0].source,source.id)
  assert.equal(entries()[0].reason,'pilot-incident')
  unlinkSync(file)
  assert.equal(pilot().reason,'scope-violation')
  writeFileSync(log,'')
  const launches = fx.calls().length
  assert.equal(fx.invoke('frozen').status,2)
  assert.equal(fx.calls().length,launches)
  assert.notEqual(fx.run('recall','--state-root','../state','normalize').status,0)
})

test('a manual-only agent can observe a pending veto without recording a decision',t=>{
  let provider
  const {fx,reject,entries,recall} = scenario(t,fx=>{
    provider = readFileSync(join(fx.root,'bin','codex'))
  })
  reject()
  writeFileSync(join(fx.root,'bin','codex'),provider)
  fx.setup({agents:{operator:['start','review','complete','block']}})
  assert.equal(read(fx.plan('consumer','pilot'),2).reason,'permission-denied')
  assert.deepEqual(recall(),[])
  fx.seed('manual',1)
  assert.equal(fx.invoke('manual').status,0)
  assert.deepEqual(entries(),[])
})

test('an already invalidated delivery cannot originate a new decision from a historical observation',t=>{
  const {fx,source,reject,pilot,plan,entries} = scenario(t)
  fx.save({...comparable,criteria:[{...comparable.criteria[0],requirement:'Apply revised formatting.'}]},'consumer')
  const revised = read(fx.plan('consumer','revise','changed-contract'))
  assert.ok(revised.invalidated.includes('line'))
  reject()
  assert.equal(pilot().interventionStatus,'unmeasured')
  assert.equal(plan('replacement').memory.selected,source.id)
  assert.deepEqual(entries(),[])
})

test('a consumer veto during the next diagnostic stops dispatch before any worker attempt',async t=>{
  const {fx,source,reject,file,entries} = scenario(t,fx=>{
    const mark = key=>JSON.stringify(join(fx.root,key))
    writeFileSync(fx.checkPath,readFileSync(fx.checkPath,'utf8')+'\n'+[
      "import {existsSync,writeFileSync} from 'node:fs'",
      "import {setTimeout as pause} from 'node:timers/promises'",
      "if (existsSync("+mark('armed')+") && !existsSync("+mark('release')+")) {",
      "  writeFileSync("+mark('checking')+",'')",
      "  while (!existsSync("+mark('release')+")) await pause(10)",
      "}",
    ].join('\n'))
  })
  worker(fx)
  const before = fx.calls()
  writeFileSync(join(fx.root,'armed'),'')
  const child = fx.start('frozen','ok')
  const closed = once(child,'close')
  try {
    const deadline = Date.now()+4000
    while (Date.now()<deadline && !existsSync(join(fx.root,'checking'))) await delay(20)
    assert.ok(existsSync(join(fx.root,'checking')))
    reject()
  } finally { fx.release() }
  assert.equal((await closed)[0],2)
  assert.deepEqual(fx.calls(),before)
  assert.equal(entries()[0].source,source.id)
  unlinkSync(file)
  assert.equal(fx.invoke('frozen').status,0)
  const start = fx.audit('frozen').find(e=>e.to==='working')
  assert.equal(start.worker,'backup')
  assert.equal(start.declined,source.id)
  assert.equal(start.preflight,undefined)
  assert.equal(start.reuse,undefined)
})

test('a release is scoped, separately granted and idempotent, preserving the product rejection and manual veto',t=>{
  const {fx,source,reject,pilot,entries,file,recall,plan} = scenario(t)
  reject()
  pilot()
  const [hold] = entries()
  assert.equal(hold.basis,'precaution')
  assert.equal(hold.causality,'unproven')
  unlinkSync(file)
  assert.equal(read(fx.plan('consumer','report')).activeQuarantines[0].id,hold.id)
  const release = (queue='consumer',id=hold.id) => fx.plan(queue,'release',id,'verified-false-positive')
  assert.equal(read(release(),2).reason,'permission-denied')
  const agents = {operator:[...fx.actions,'release-quarantine']}
  fx.setup({agents,revokedLessons:[source.id]})
  assert.equal(read(release('batch'),2).reason,'invalid-release')
  assert.equal(read(release('consumer',source.id),2).reason,'invalid-release')
  const decision = read(release())
  assert.equal(decision.remaining,0)
  assert.deepEqual(read(release()),decision)
  assert.deepEqual(read(fx.plan('consumer','report')).activeQuarantines,[])
  assert.deepEqual(recall(),[])
  fx.setup({agents})
  reject()
  assert.equal(pilot().reason,'incorrect-delivery')
  assert.equal(plan('after').memory.selected,source.id)
  assert.deepEqual(entries()[0],hold)
  assert.deepEqual(entries().map(e=>e.action),['hold','release'])
})

test('one release cannot clear another rejection of the same source',t=>{
  const {fx,source,plan,pilot,reject,entries,recall} = scenario(t)
  assert.equal(plan('another').memory.selected,source.id)
  assert.equal(fx.invoke('another').status,0)
  const second = read(fx.plan('another','report'))
  writeFileSync(join(fx.history,'another.measurements.json'),JSON.stringify({
    plan:second.plan.id,through:second.through,
    assessments:[{task:'line',proof:second.criteria[0].approval.proof,correct:false}],
  }))
  reject()
  pilot()
  read(fx.plan('another','pilot'),2)
  const [a,b] = entries()
  assert.equal(a.source,b.source)
  fx.setup({agents:{operator:[...fx.actions,'release-quarantine']}})
  assert.equal(read(fx.plan('consumer','release',a.id,'checked')).remaining,1)
  assert.deepEqual(recall(),[])
  assert.equal(read(fx.plan('another','release',b.id,'checked')).remaining,0)
  assert.deepEqual(recall(),[source.id])
})
