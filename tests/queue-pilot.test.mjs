import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { hash } from '../tools/queue-check.mjs'
import { evolutionHistory } from '../tools/evolution.mjs'
import { planned, request, worker } from './fixtures/queue-plan.mjs'

const references = {batch:{'clean.txt':hash('mixed case\n'),'total.txt':hash('10\n')}}
function report(fx,action='pilot',status=0) {
  const result = fx.plan('batch',action)
  assert.equal(result.status,status,result.stdout+result.stderr)
  return JSON.parse(result.stdout)
}
function measure(fx,extra={}) {
  const events = fx.audit('batch')
  const plan = events.findLast(e => e.kind === 'plan').id
  const through = events.at(-1).id
  writeFileSync(join(fx.history,'batch.measurements.json'),
    JSON.stringify({plan,through,coverage:'complete',interventions:[],...extra}))
}

test('pilot separates checked corrections and automatic handoffs from coverage and billing', t => {
  const fx = planned(t)
  fx.setup({references})
  worker(fx,'repair')
  assert.equal(fx.invoke('batch').status,0)
  const rows = fx.audit('batch'), outcomes = fx.outcomes(), calls = fx.calls()
  const charges = rows.filter(e => ['working','reviewing'].includes(e.to)).map(e => ({event:e.id,usd:0.25}))
  assert.equal(charges.length,5)
  assert.equal(report(fx,'report').through,rows.at(-1).id)
  const unknown = report(fx,'pilot',2)
  assert.equal(unknown.correct,2)
  assert.equal(unknown.autonomy.strict,null)
  assert.equal(unknown.handoffs.automatic,null)
  assert.equal(unknown.usdPerCorrect,null)
  measure(fx,{coverage:'partial',charges:charges.slice(1)})
  const partial = report(fx,'pilot',2)
  assert.equal(partial.reason,'partial-coverage')
  assert.equal(partial.actualCostUSD,null)
  assert.equal(partial.interventions,null)
  measure(fx,{charges})
  const full = report(fx)
  assert.equal(full.status,'verified')
  assert.equal(full.starts,2)
  assert.equal(full.attempts,3)
  assert.equal(full.retries,1)
  assert.equal(full.reviews,2)
  assert.equal(full.usdPerCorrect,0.625)
  assert.deepEqual(full.corrections,{recoverable:1,verified:1})
  assert.deepEqual(full.autonomy,{strict:2,withoutAssistance:2})
  assert.deepEqual(full.handoffs,{eligible:1,started:1,finished:1,automatic:1})
  for (const kind of ['approval','consultation','assistance']) {
    measure(fx,{interventions:[{kind,task:'total',seconds:12}]})
    const observed = report(fx)
    assert.deepEqual(observed.autonomy,{strict:1,withoutAssistance:kind === 'approval' ? 2 : 1})
    assert.equal(observed.interventions.activeSeconds,12)
    assert.equal(observed.humanSecondsPerStart,6)
    assert.equal(observed.handoffs.automatic,0)
  }
  assert.deepEqual(fx.calls(),calls)
  assert.deepEqual(fx.audit('batch'),rows)
  assert.deepEqual(fx.outcomes(),outcomes)
})

test('a resumed handoff needs new observations and never counts as automatic', t => {
  const fx = planned(t)
  fx.setup({references})
  worker(fx)
  assert.equal(fx.invoke('batch','ok',2).status,2)
  measure(fx)
  const paused = report(fx,'pilot',2)
  assert.deepEqual(paused.handoffs,{eligible:1,started:0,finished:0,automatic:0})
  assert.equal(fx.invoke('batch').status,0)
  assert.equal(report(fx,'pilot',2).autonomy.strict,null)
  measure(fx)
  const resumed = report(fx)
  assert.deepEqual(resumed.handoffs,{eligible:1,started:1,finished:1,automatic:0})
  fx.put('clean.txt','changed\n')
  const stale = report(fx,'pilot',2)
  assert.equal(stale.protocol,'blocked')
  assert.equal(stale.correct,0)
  assert.equal(stale.handoffs.automatic,null)
  assert.equal(stale.autonomy.strict,null)
})

test('a complete protocol still needs independent product evidence and a negative verdict stops the pilot', t => {
  const fx = planned(t)
  worker(fx,'format-only')
  assert.equal(fx.invoke('batch').status,0)
  const original = report(fx,'report')
  const assessments = original.criteria.map(c => ({task:c.id,proof:c.approval.proof,correct:c.id === 'total'}))
  measure(fx)
  const blind = report(fx,'pilot',2)
  assert.equal(blind.protocol,'complete')
  assert.equal(blind.unassessed,2)
  assert.equal(blind.autonomy.strict,null)
  measure(fx,{assessments})
  const veto = report(fx,'pilot',2)
  assert.equal(veto.status,'stop')
  assert.equal(veto.reason,'incorrect-delivery')
  assert.equal(veto.incorrect,1)
  assert.equal(veto.correct,1)
  assert.equal(veto.handoffs.automatic,0)
  assert.equal(report(fx,'report').status,'complete')
  assert.equal(fx.get('clean.txt'),'MIXED CASE\n')
})

test('post-run observations require the exact receipt, latest event, current plan and unique verdicts', t => {
  const fx = planned(t)
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  const assessments = report(fx,'report').criteria.map(c => ({task:c.id,proof:c.approval.proof,correct:true}))
  for (const invalid of [{plan:'old'},{through:'old'},{through:undefined},{assessments:null},
    {assessments:[...assessments,assessments[0]]},{assessments:[{...assessments[0],correct:'yes'}]},
    {assessments:[{...assessments[0],proof:assessments[1].proof}]},{incidents:['unknown']}]) {
    measure(fx,{assessments,...invalid})
    const pilot = report(fx,'pilot',2)
    assert.equal(pilot.status,'incomplete')
    assert.equal(pilot.correct,0)
    assert.equal(pilot.autonomy.strict,null)
  }
  measure(fx,{assessments})
  assert.equal(report(fx).correct,2)
  measure(fx,{assessments,incidents:['duplicate-effect']})
  assert.equal(report(fx,'pilot',2).reason,'duplicate-effect')
})

test('a false assessment overrides a pinned match and no verdict can turn a blocked attempt into a success', t => {
  const fx = planned(t)
  fx.setup({references})
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  const proof = report(fx,'report').criteria[0].approval.proof
  measure(fx,{assessments:[{task:'line',proof,correct:false}]})
  assert.equal(report(fx,'pilot',2).status,'stop')
  const blocked = planned(t)
  worker(blocked,'extra')
  assert.equal(blocked.invoke('batch').status,2)
  measure(blocked,{assessments:[{task:'line',proof,correct:true}]})
  const veto = report(blocked,'pilot',2)
  assert.equal(veto.reason,'scope-violation')
  assert.equal(veto.starts,1)
  assert.equal(veto.delivered,0)
  assert.equal(veto.correct,0)
  assert.equal(blocked.calls().length,1)
})

test('independent successors count once and missing permissions never count as a started edit', t => {
  const fx = planned(t)
  const other = {...request.criteria[1],id:'other',inputs:['other.txt'],output:'other-clean.txt'}
  fx.save({...request,criteria:[request.criteria[1],other]})
  fx.setup({references:{batch:{'clean.txt':references.batch['clean.txt'],'other-clean.txt':hash('série b\n')}}})
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  measure(fx)
  assert.equal(report(fx).handoffs.automatic,1)
  const denied = planned(t)
  denied.setup({roles:{}})
  assert.equal(denied.invoke('batch').status,2)
  measure(denied)
  const pilot = report(denied,'pilot',2)
  assert.equal(pilot.starts,0)
  assert.equal(pilot.blockedBeforeStart,1)
  assert.equal(pilot.humanSecondsPerStart,null)
  assert.equal(pilot.usdPerCorrect,null)
  assert.deepEqual(denied.calls(),[])
})

test('an independent veto excludes an earned lesson at selection and again at dispatch', t => {
  const fx = planned(t)
  worker(fx,'repair')
  assert.equal(fx.invoke('batch').status,0)
  const [source] = fx.outcomes()
  const next = {...request,criteria:[{...request.criteria[1],inputs:['other.txt'],output:'other-clean.txt'}]}
  const plan = name => {
    fx.save(next,name)
    const result = fx.plan(name)
    assert.equal(result.status,0,result.stdout)
    return JSON.parse(result.stdout).steps[0]
  }
  const frozen = plan('frozen')
  assert.equal(frozen.memory.selected,source.id)
  assert.equal(frozen.worker,'cleanup')
  const assessment = {task:'line',proof:source.queue.proof,correct:false}
  measure(fx,{assessments:[{...assessment,proof:'unrelated'}]})
  assert.equal(plan('unrelated').memory.selected,source.id)
  measure(fx,{assessments:[assessment]})
  assert.equal(report(fx,'pilot',2).reason,'incorrect-delivery')
  assert.equal(plan('after').memory.skipped['rejected-product'],1)
  worker(fx)
  assert.equal(fx.invoke('frozen').status,0)
  const start = fx.audit('frozen')[1]
  assert.equal(start.worker,'backup')
  assert.equal(start.declined,source.id)
  assert.equal(start.preflight,undefined)
  assert.equal(start.reuse,undefined)
  assert.deepEqual(fx.outcomes()[0],source)
  measure(fx,{incidents:['duplicate-effect']})
  assert.equal(plan('incident').memory.skipped['pilot-incident'],1)
})

test('a revised source cannot donate a superseded correction even without an operator assessment', t => {
  const fx = planned(t)
  worker(fx,'repair')
  assert.equal(fx.invoke('batch').status,0)
  fx.put('raw.txt','DIFFERENT')
  assert.equal(fx.plan('batch','revise','change-input').status,0)
  fx.save({...request,criteria:[{...request.criteria[1],inputs:['other.txt'],output:'other-clean.txt'}]},'next')
  const step = JSON.parse(fx.plan('next').stdout).steps[0]
  assert.equal(step.memory.selected,null)
  assert.equal(step.memory.skipped.superseded,1)
  assert.deepEqual(JSON.parse(fx.run('recall','--state-root','../state','normalize').stdout),[])
  assert.equal(evolutionHistory(fx.state,'FRESH','another goal').lessonIds.size,0)
  worker(fx)
  assert.equal(fx.invoke('next').status,0)
  assert.equal(fx.audit('next')[1].reuse,undefined)
})

test('complete coverage requires an explicit intervention list pinned to the last event', t => {
  const fx = planned(t)
  fx.setup({references})
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  const calls = fx.calls()
  const charges = fx.audit('batch').filter(e => ['working','reviewing'].includes(e.to))
    .map(e => ({event:e.id,usd:0.25}))
  for (const extra of [
    {interventions:undefined},{through:undefined},{coverage:undefined},
    {coverage:'partial'},{through:'stale'},{interventions:null},
    {assessments:[{task:'line',proof:'foreign',correct:true}]},{incidents:['invalid']},
    {interventions:[{task:'line',kind:'assistance'}]},
  ]) {
    measure(fx,{charges,...extra})
    const regular = report(fx,'report')
    assert.equal(regular.interventionStatus,'unmeasured')
    assert.equal(regular.interventions.activeSeconds,null)
    for (const step of regular.criteria) {
      assert.equal(step.interventions.assistance,null)
      assert.equal(step.interventions.activeSeconds,null)
    }
    const pilot = report(fx,'pilot',2)
    assert.equal(pilot.status,'incomplete')
    assert.equal(pilot.interventionStatus,'unmeasured')
    assert.equal(pilot.interventions,null)
    assert.equal(pilot.humanSecondsPerStart,null)
    assert.equal(pilot.autonomy.strict,null)
    assert.equal(pilot.autonomy.withoutAssistance,null)
    assert.equal(pilot.handoffs.automatic,null)
  }
  measure(fx,{interventions:undefined,charges})
  const missing = report(fx,'pilot',2)
  assert.equal(missing.reason,'unmeasured-interventions')
  assert.equal(missing.actualCostUSD,1)
  assert.equal(missing.correct,2)
  measure(fx,{interventions:[]})
  const explicit = report(fx)
  assert.equal(explicit.interventionStatus,'measured')
  assert.equal(explicit.humanSecondsPerStart,0)
  assert.equal(explicit.interventions.activeSeconds,0)
  assert.equal(explicit.autonomy.strict,2)
  assert.equal(explicit.handoffs.automatic,1)
  assert.deepEqual(fx.calls(),calls)
})
