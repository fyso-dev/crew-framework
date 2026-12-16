import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { planned, request, roles, worker } from './fixtures/queue-plan.mjs'

function output(result,code=0) {
  assert.equal(result.status,code,result.stdout+result.stderr)
  return JSON.parse(result.stdout)
}

test('compile unordered acceptance criteria into a stable team and dependency plan without launching a model', t => {
  const fx = planned(t)
  const first = output(fx.plan())
  assert.equal(first.version,1)
  assert.equal(first.author,'operator')
  assert.equal(first.maxTurns,10)
  assert.equal(first.status,'planned')
  assert.deepEqual(first.steps.map(s => [s.id,s.worker,s.after]),[
    ['line','backup',[]],['total','counter',['line']],
  ])
  assert.deepEqual(first.steps[0].eligible,['backup','cleanup'])
  assert.equal(first.steps[0].selection,'capability')
  assert.deepEqual(first.steps[0].inputs,['raw.txt'])
  assert.deepEqual(first.steps[0].files,['clean.txt'])
  assert.equal(first.steps[0].context,'normalize')
  assert.match(first.steps[0].check,/^[a-f0-9]{64}$/)
  assert.equal(first.steps[0].reviewer,'reviewer')
  assert.deepEqual(output(fx.plan()),first)
  assert.equal(fx.audit('batch').length,1)
  assert.deepEqual(fx.calls(),[])
  assert.deepEqual(fx.outcomes(),[])
  assert.equal(fx.get('unrelated.txt'),'leave alone')
})

test('plan links explicit revisions and refuses silent drift or extra authority', t => {
  const fx = planned(t)
  const first = output(fx.plan())
  const change = structuredClone(request)
  change.criteria[1].requirement = 'Normalize the line, preserving accents.'
  fx.save(change)
  assert.equal(fx.plan().status,2)
  assert.equal(fx.audit('batch').length,1)
  assert.equal(fx.plan('batch','revise').status,2)
  fx.setup({agents:{operator:fx.actions.filter(x => x!=='revise')}})
  assert.equal(fx.plan('batch','revise','tighten').status,2)
  fx.setup()
  const next = output(fx.plan('batch','revise','preserve-accents'))
  assert.equal(next.version,2)
  assert.equal(next.parent,first.id)
  assert.equal(next.reason,'preserve-accents')
  assert.deepEqual(next.invalidated,['line','total'])
  assert.notEqual(next.steps[1].key,first.steps[1].key)
  assert.deepEqual(output(fx.plan()),next)
  assert.equal(fx.plan('batch','revise','noop').status,2)
  change.constraints.maxTurns = 40
  fx.save(change)
  assert.equal(fx.plan('batch','revise','more').status,2)
  assert.equal(fx.audit('batch').length,2)
  assert.deepEqual(fx.calls(),[])
})

test('plan distinguishes missing capabilities from an unavailable scope and records the blocker', t => {
  const fx = planned(t)
  fx.setup({roles:{counter:{...roles.counter,read:[]}}})
  const result = output(fx.plan(),2)
  assert.equal(result.status,'blocked')
  assert.deepEqual(result.steps.map(step => step.reason),['missing-capability','scope-denied'])
  assert.equal(fx.audit('batch').length,1)
  assert.equal(fx.audit('batch')[0].steps[0].worker,null)
  assert.deepEqual(result.steps[0].proposal,{kind:'specialist',capabilities:['normalize'],
    read:['raw.txt'],write:['clean.txt'],timeoutMs:5000,requires:'operator-approval'})
  assert.deepEqual(fx.calls(),[])
  fx.setup()
  assert.equal(output(fx.plan('batch','revise','add-approved-roles')).status,'planned')
})

test('reject ambiguous dependencies, command fields, unavailable inputs and reserved roles before a plan exists', t => {
  const fx = planned(t)
  for (const patch of [
    {inputs:['total.txt']},{inputs:['missing.txt']},{output:'total.txt'},{output:'../output'},
    {check:'unapproved'},{id:'total'},{requirement:''},{after:['total']},{agent:'operator'},
    {output:'.crew/goal.md'},{output:'AGENTS.md'},{output:'.codex/config.toml'},{command:'unexpected'},
  ]) {
    const value = structuredClone(request)
    Object.assign(value.criteria[1],patch)
    fx.save(value)
    assert.equal(fx.plan().status,2,JSON.stringify(patch))
  }
  fx.save()
  for (const name of ['tool-maker','reviewer']) {
    fx.setup({roles:{[name]:roles.cleanup}})
    assert.equal(fx.plan().status,2)
  }
  fx.setup({agents:{operator:fx.actions.filter(x => x !== 'plan')}})
  assert.equal(fx.plan().status,2)
  fx.setup()
  writeFileSync(fx.queue('batch'),'[]')
  assert.equal(fx.plan().status,2)
  assert.deepEqual(fx.audit('batch'),[])
  assert.deepEqual(fx.calls(),[])
})

test('planned steps run in order, stage work privately until approval, then hand off without another request', t => {
  const fx = planned(t)
  worker(fx)
  const run = fx.invoke('batch','ok',4,{UNRELATED_INPUT:'ignored'})
  assert.equal(run.status,0,run.stdout+run.stderr)
  assert.match(run.stdout,/complete \(4 turns\)/)
  assert.equal(fx.get('clean.txt'),'mixed case\n')
  assert.equal(fx.get('total.txt'),'10\n')
  assert.equal(fx.get('raw.txt'),'  MIXED CASE   ')
  assert.equal(fx.get('unrelated.txt'),'leave alone')
  assert.deepEqual(fx.calls().map(c => [c.id,c.actor]),[
    ['line','backup'],['line','reviewer'],['total','counter'],['total','reviewer'],
  ])
  assert.deepEqual(fx.calls().map(c => c.files),[
    ['raw.txt'],['clean.txt','raw.txt'],['clean.txt'],['clean.txt','total.txt'],
  ])
  const [plan,...events] = fx.audit('batch')
  const approved = events.filter(e => e.to === 'done')
  assert.equal(approved.length,2)
  assert.ok(events.every(e => e.plan === plan.id && e.version === 1 && e.worker && e.agent === 'operator'))
  assert.notEqual(approved[0].proof,approved[1].proof)
  assert.equal(approved[0].proof,fx.calls()[1].proof)
  assert.equal(approved[1].proof,fx.calls()[3].proof)
  assert.equal(fx.invoke('batch').status,0)
  assert.equal(fx.calls().length,4)
  assert.equal(fx.outcomes().length,2)
  assert.deepEqual(readdirSync(join(fx.history,'pending')),[])
})

test('planned work pauses before delivery and resumes its review on the same bytes and attempt', t => {
  const fx = planned(t)
  worker(fx)
  fx.put('clean.txt','original')
  assert.equal(fx.invoke('batch','ok',1).status,2)
  const pause = fx.audit('batch').at(-1)
  assert.equal(pause.to,'review')
  assert.equal(fx.get('clean.txt'),'original')
  assert.equal(fx.outcomes().length,0)
  assert.equal(fx.invoke('batch','ok',3,{CREW_SESSION:'other'}).status,0)
  assert.equal(fx.calls()[1].attempt,pause.attempt)
  assert.equal(fx.calls()[1].proof,pause.proof)
  assert.equal(fx.calls().length,4)
  assert.equal(fx.get('clean.txt'),'mixed case\n')
})

test('stage guards reject undeclared edits, changed inputs, review drift and invalid provider output', t => {
  for (const mode of ['input-edit','extra','alias','review-edit','blocked-review','stale-review','stale','error','fail']) {
    const fx = planned(t)
    worker(fx,mode)
    fx.put('clean.txt','original')
    const result = fx.invoke('batch')
    assert.equal(result.status,2,mode+' '+result.stdout+result.stderr)
    assert.equal(fx.get('clean.txt'),'original',mode)
    assert.equal(fx.get('raw.txt'),'  MIXED CASE   ',mode)
    assert.ok(!existsSync(join(fx.work,'unexpected.txt')))
    assert.ok(!existsSync(join(fx.work,'total.txt')))
    assert.equal(fx.outcomes().length,1,mode)
    assert.equal(fx.outcomes()[0].status,'blocked',mode)
    assert.equal(fx.outcomes()[0].lesson,null)
    const count = fx.calls().length
    assert.ok(count <= 2 && count >= 1)
    assert.equal(fx.invoke('batch').status,2)
    assert.equal(fx.calls().length,count)
  }
})

test('a failed check or review may change the worker once only when authorized, with fresh evidence', t => {
  for (const mode of ['repair','review-changes','same-worker']) {
    const fx = planned(t)
    if (mode === 'same-worker') fx.setup({agents:{operator:fx.actions.filter(a => a!=='substitute')}})
    worker(fx,mode === 'same-worker' ? 'repair' : mode)
    const result = fx.invoke('batch')
    assert.equal(result.status,0,result.stdout+result.stderr)
    const rows = fx.audit('batch').filter(e => e.task === 'line')
    const failed = rows.find(e => e.to === 'retry')
    const second = rows.find(e => e.to === 'working' && e.number === 2)
    const done = rows.at(-1)
    assert.equal(failed.reason,mode === 'review-changes' ? mode : 'check-failed')
    assert.equal(second.diagnosis.code,mode === 'review-changes' ? 'content' : 'newline-required')
    assert.equal(second.worker,mode === 'same-worker' ? 'backup' : 'cleanup')
    assert.equal(second.replaced,mode === 'same-worker' ? undefined : 'backup')
    assert.equal(done.worker,second.worker)
    assert.notEqual(done.attempt,failed.attempt)
    assert.notEqual(done.revision,failed.revision)
    assert.notEqual(done.check.run,failed.check.run)
    assert.equal(done.review,'reviewer')
    assert.equal(done.proof,fx.calls().findLast(c => c.id === 'line').proof)
    assert.equal(done.to,'done')
    assert.equal(fx.outcomes().length,2)
  }
})

test('a plan enforces its cumulative ceiling across restarts and the caller cannot raise it by revising', t => {
  const fx = planned(t)
  worker(fx)
  fx.save({...request,constraints:{maxTurns:2}})
  for (let i=0; i<3; i++) assert.equal(fx.invoke('batch','ok',100).status,2)
  assert.equal(fx.calls().length,2)
  assert.equal(fx.outcomes().length,1)
  assert.equal(fx.get('clean.txt'),'mixed case\n')
  assert.ok(!existsSync(join(fx.work,'total.txt')))
  fx.save(request)
  assert.equal(fx.plan('batch','revise','increase').status,2)
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.calls().length,2)
})

test('a revised criterion preserves unchanged approvals and invalidates affected work and descendants', t => {
  const fx = planned(t)
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  const first = fx.outcomes()[0]
  const revised = structuredClone(request)
  revised.criteria[0].requirement += ' Include internal spaces.'
  fx.save(revised)
  assert.match(fx.invoke('batch').stdout,/revision-required/)
  const second = output(fx.plan('batch','revise','count-spaces'))
  assert.deepEqual(second.invalidated,['total'])
  assert.equal(fx.invoke('batch').status,0)
  assert.equal(fx.calls().length,6)
  assert.deepEqual(fx.outcomes()[0],first)
  assert.equal(fx.outcomes().length,3)
  fx.put('raw.txt','  MORE  ')
  assert.equal(fx.invoke('batch').status,2)
  const third = output(fx.plan('batch','revise','new-input'))
  assert.deepEqual(third.invalidated,['line','total'])
  assert.equal(fx.invoke('batch').status,0)
  assert.equal(fx.get('clean.txt'),'more\n')
  assert.equal(fx.get('total.txt'),'4\n')
  assert.equal(fx.calls().length,10)
  assert.equal(fx.outcomes().length,5)
  assert.equal(fx.invoke('batch').status,0)
})

test('drift in the pending copy or destination rejects the approval without overwriting user edits', t => {
  for (const kind of ['candidate','destination']) {
    const fx = planned(t)
    worker(fx)
    assert.equal(fx.invoke('batch','ok',1).status,2)
    const last = fx.audit('batch').at(-1)
    const path = kind === 'candidate' ? join(fx.history,'pending',last.attempt) : join(fx.work,'clean.txt')
    writeFileSync(path,'different')
    assert.equal(fx.invoke('batch').status,2)
    assert.equal(fx.calls().length,1)
    assert.equal(fx.outcomes()[0].queue.reason,'stale-work')
    if (kind === 'destination') assert.equal(fx.get('clean.txt'),'different')
    else assert.ok(!existsSync(join(fx.work,'clean.txt')))
  }
})

test('an unavailable capability or a permanent blocker leaves independent results eligible', t => {
  for (const mode of ['missing','block']) {
    const fx = planned(t)
    worker(fx,mode)
    const job = structuredClone(request)
    job.criteria.push({...job.criteria[1],id:'separate',inputs:['other.txt'],output:'other-clean.txt'})
    fx.save(job)
    if (mode === 'missing') fx.setup({roles:{counter:roles.counter,other:{...roles.cleanup,write:['other-clean.txt']}}})
    const result = fx.invoke('batch')
    assert.match(result.stdout,/stopped: blocked/)
    assert.deepEqual(fx.outcomes().map(r=>r.status),['blocked','resolved'])
    assert.equal(fx.outcomes()[0].queue.reason,mode === 'missing' ? 'scope-denied' : 'worker-blocked')
    assert.equal(fx.get('other-clean.txt'),'série b\n')
    assert.ok(!existsSync(join(fx.work,'total.txt')))
    assert.equal(fx.invoke('batch').status,2)
    assert.equal(fx.calls().length,mode === 'missing' ? 2 : 3)
  }
})

test('a crash either side of installation does not repeat the approval or an existing delivery', t => {
  for (const installed of [true,false]) {
    const fx = planned(t)
    worker(fx)
    assert.equal(fx.invoke('batch','ok',2).status,2)
    const events = fx.audit('batch')
    const final = events.pop()
    assert.equal(events.at(-1).to,'approved')
    const dest = join(fx.work,'clean.txt')
    const before = statSync(dest,{bigint:true}).ctimeNs
    // Restore the durable prefix and cursor at the exact pre-projection point.
    writeFileSync(fx.events('batch'),events.map(e => JSON.stringify(e)).join('\n')+'\n')
    writeFileSync(join(fx.history,'batch.events.head'),JSON.stringify({count:events.length,head:final.previous}))
    writeFileSync(join(fx.history,'tasks.jsonl'),'')
    if (!installed) {
      writeFileSync(join(fx.history,'pending',final.attempt),fx.get('clean.txt'))
      unlinkSync(dest)
    }
    const result = fx.invoke('batch','ok',2)
    assert.equal(result.status,0,result.stdout+result.stderr)
    assert.equal(fx.calls().length,4)
    assert.equal(fx.get('clean.txt'),'mixed case\n')
    assert.equal(fx.outcomes().length,2)
    assert.equal(fx.outcomes()[0].queue.proof,final.proof)
    if (installed) assert.equal(statSync(dest,{bigint:true}).ctimeNs,before)
  }
})

function variant(name) {
  const job = structuredClone(request)
  job.criteria[0].inputs = ['other-clean.txt']
  job.criteria[0].output = 'other-total.txt'
  job.criteria[1].inputs = ['other.txt']
  job.criteria[1].output = 'other-clean.txt'
  if (name === 'different') job.objective += ' This is a different context.'
  return job
}

test('only a verified, live, scoped correction can guide the next team and preflight', t => {
  const fx = planned(t)
  worker(fx,'repair')
  assert.equal(fx.invoke('batch').status,0)
  const source = fx.outcomes()[0]
  assert.equal(source.queue.worker,'cleanup')
  assert.ok(source.lesson)
  assert.equal(fx.calls().length,5)
  const [cold] = fx.audit('batch')
  assert.equal(cold.steps[0].worker,'backup')
  assert.equal(cold.steps[0].memory.considered,0)
  fx.save(variant(),'warm')
  const warm = output(fx.plan('warm'))
  assert.equal(warm.steps[0].worker,'cleanup')
  assert.equal(warm.steps[0].selection,'verified-correction')
  assert.equal(warm.steps[0].memory.selected,source.id)
  assert.equal(warm.steps[1].memory.skipped['different-context'],1)
  assert.equal(fx.invoke('warm').status,0)
  const used = fx.audit('warm').find(e => e.to === 'working')
  assert.equal(used.worker,'cleanup')
  assert.equal(used.reuse,source.id)
  assert.ok(used.preflight.run)
  assert.equal(fx.calls().length,9)
  assert.equal(fx.get('other-total.txt'),'7\n')
  fx.save(variant('different'),'different')
  const different = output(fx.plan('different'))
  assert.equal(different.steps[0].worker,'backup')
  assert.equal(different.steps[0].memory.skipped['different-context'],1)
  fx.save(variant(),'prepared')
  assert.equal(output(fx.plan('prepared')).steps[0].worker,'cleanup')
  fx.setup({revokedLessons:[source.id]})
  fx.save(variant(),'revoked')
  const revoked = output(fx.plan('revoked'))
  assert.equal(revoked.steps[0].worker,'backup')
  assert.equal(revoked.steps[0].memory.skipped.revoked,1)
  // Revocation also applies to a frozen plan that has not yet started.
  assert.equal(fx.invoke('prepared').status,0)
  const reverted = fx.audit('prepared').find(e => e.to === 'working')
  assert.equal(reverted.worker,'backup')
  assert.equal(reverted.declined,source.id)
  assert.equal(reverted.reuse,undefined)
  assert.equal(fx.calls().length,14)
  assert.deepEqual(fx.outcomes()[0],source)
})

test('missing journal evidence or a withdrawn worker grant cannot steer a later plan', t => {
  const fx = planned(t)
  worker(fx,'repair')
  assert.equal(fx.invoke('batch').status,0)
  fx.setup({roles:{backup:roles.backup,counter:roles.counter}})
  fx.save(variant(),'restricted')
  const [restricted] = output(fx.plan('restricted')).steps
  assert.equal(restricted.worker,'backup')
  assert.equal(restricted.memory.skipped['worker-unavailable'],1)
  fx.setup()
  writeFileSync(fx.events('batch'),'')
  fx.save(variant(),'unverified')
  const [other] = output(fx.plan('unverified')).steps
  assert.equal(other.worker,'backup')
  assert.equal(other.memory.skipped.unverified,1)
})

test('criterion report separates pending work, current approvals, role metrics, and stale evidence', t => {
  const fx = planned(t)
  worker(fx,'repair')
  const report = (code=0) => output(fx.plan('batch','report'),code)
  assert.equal(report(2).reason,'unplanned')
  assert.deepEqual(fx.audit('batch'),[])
  assert.equal(fx.invoke('batch','ok',2).status,2)
  const paused = report(2)
  assert.equal(paused.status,'paused')
  assert.equal(paused.turns,2)
  assert.equal(paused.criteria[0].state,'review')
  assert.equal(paused.criteria[0].approval,null)
  assert.equal(paused.criteria[1].state,'waiting')
  assert.equal(paused.accepted,0)
  assert.equal(fx.invoke('batch','ok',3).status,0)
  const result = report()
  assert.equal(result.status,'complete')
  assert.equal(result.accepted,2)
  assert.equal(result.plan.version,1)
  assert.equal(result.turns,5)
  assert.equal(result.remaining,5)
  assert.equal(result.retries,1)
  assert.equal(result.checks,3)
  assert.equal(result.reviews,2)
  assert.equal(result.tokens,120) // cached input and reasoning are already included
  assert.equal(result.actualCostUSD,null)
  assert.equal(result.interventions.assistance,null)
  assert.ok(result.turnMs > 0 && result.checkMs > 0)
  const [line,total] = result.criteria
  assert.equal(line.requirement,request.criteria[1].requirement)
  assert.equal(line.worker,'cleanup')
  assert.equal(line.check.passed,1)
  assert.equal(line.approval.reviewer,'reviewer')
  assert.equal(line.approval.proof,fx.outcomes()[0].queue.proof)
  assert.equal(line.attempts,2)
  assert.equal(line.retries,1)
  assert.equal(line.tokens,72)
  assert.equal(total.approval.proof,fx.outcomes()[1].queue.proof)
  assert.notEqual(total.approval.proof,line.approval.proof)
  assert.equal(result.roles.backup.turns,1)
  assert.equal(result.roles.cleanup.delivered,1)
  assert.equal(result.roles.reviewer.turns,2)
  assert.equal(result.roles.reviewer.tokens,48)
  assert.equal(result.roles.reviewer.actualCostUSD,null)
  assert.equal(fx.calls().length,5)
  fx.put('clean.txt','changed')
  const stale = report(2)
  assert.equal(stale.status,'blocked')
  assert.equal(stale.accepted,0)
  assert.equal(stale.criteria[0].reason,'stale-work')
  assert.equal(stale.criteria[1].approval,null)
  assert.equal(fx.calls().length,5)
})

test('report accepts only pinned local measurements and keeps missing costs and interventions unknown', t => {
  const fx = planned(t)
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  const path = join(fx.history,'batch.measurements.json')
  const report = values => {
    writeFileSync(path,JSON.stringify(values))
    return output(fx.plan('batch','report'))
  }
  const [plan,...events] = fx.audit('batch')
  const charges = events.filter(e => ['working','reviewing'].includes(e.to)).map(e => ({event:e.id,usd:0.125}))
  const input = {plan:plan.id,through:events.at(-1).id,charges,coverage:'complete',interventions:[
    {task:'line',kind:'approval',seconds:15},{task:'total',kind:'assistance',seconds:30},
    {task:'total',kind:'consultation',seconds:20},
  ]}
  const result = report(input)
  assert.equal(result.actualCostUSD,0.5)
  assert.equal(result.roles.reviewer.actualCostUSD,0.25)
  assert.equal(result.criteria[0].actualCostUSD,0.25)
  assert.equal(result.interventions.approval,1)
  assert.equal(result.interventions.assistance,1)
  assert.equal(result.interventions.consultation,1)
  assert.equal(result.interventions.activeSeconds,65)
  assert.equal(result.criteria[0].interventions.assistance,0)
  const partial = report({...input,coverage:'partial',charges:charges.slice(0,1)})
  assert.equal(partial.actualCostUSD,null)
  assert.equal(partial.knownCostUSD,0.125)
  assert.equal(partial.interventions.assistance,null)
  for (const changes of [{plan:'old'},{charges:[charges[0],charges[0]]},{charges:[{event:'wrong',usd:-1}]}]) {
    const invalid = report({...input,...changes})
    assert.equal(invalid.actualCostUSD,null)
    assert.equal(invalid.interventions.approval,null)
    assert.equal(invalid.measurements,'invalid')
  }
})

test('a linked revision can change a future criterion while an unaffected output awaits review', t => {
  const fx = planned(t)
  worker(fx)
  assert.equal(fx.invoke('batch','ok',1).status,2)
  const before = fx.audit('batch').at(-1)
  assert.equal(before.to,'review')
  const next = structuredClone(request)
  next.criteria[0].requirement += ' Count spaces too.'
  fx.save(next)
  assert.match(fx.invoke('batch').stdout,/revision-required/)
  const version = output(fx.plan('batch','revise','count-spaces'))
  assert.deepEqual(version.invalidated,['total'])
  assert.equal(version.resume.event,before.id)
  assert.equal(version.resume.to,'checking')
  // Interrupt again just after recording the new plan.
  assert.equal(output(fx.plan()).version,2)
  assert.equal(fx.invoke('batch','ok',3).status,0)
  const review = fx.calls()[1]
  assert.equal(fx.calls().length,4)
  assert.equal(review.attempt,before.attempt)
  assert.notEqual(review.proof,before.proof)
  assert.equal(fx.outcomes()[0].queue.proof,review.proof)
  assert.equal(fx.get('total.txt'),'10\n')
  assert.deepEqual(readdirSync(join(fx.history,'pending')),[])
  const report = output(fx.plan('batch','report'))
  assert.equal(report.criteria[0].attempts,1)
  assert.equal(report.criteria[0].checks,2)
  assert.equal(report.checks,3)
  assert.equal(report.turns,4)
  assert.equal(fx.invoke('batch').status,0)
})

test('an explicit revision rechecks changed outputs and their dependents, without editing prior receipts', t => {
  const fx = planned(t)
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  const receipts = fx.outcomes()
  fx.put('clean.txt','drift')
  assert.match(fx.invoke('batch').stdout,/stale-work/)
  const version = output(fx.plan('batch','revise','restore-source'))
  assert.deepEqual(version.invalidated,['line','total'])
  assert.equal(fx.invoke('batch').status,0)
  assert.equal(fx.get('clean.txt'),'mixed case\n')
  assert.equal(fx.get('total.txt'),'10\n')
  assert.equal(fx.calls().length,8)
  assert.deepEqual(fx.outcomes().slice(0,2),receipts)
  assert.notEqual(fx.outcomes()[2].queue.proof,receipts[0].queue.proof)
})

test('a pending correction keeps its single remaining attempt after a revision', t => {
  const fx = planned(t)
  worker(fx,'fail')
  assert.match(fx.invoke('batch','ok',1).stdout,/retry-pending/)
  const next = structuredClone(request)
  next.criteria[0].requirement += ' Still count spaces.'
  fx.save(next)
  const version = output(fx.plan('batch','revise','count-internal-spaces'))
  assert.equal(version.resume.to,'retry')
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.outcomes()[0].queue.attempts,2)
  assert.equal(fx.calls().length,2)
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.calls().length,2)
})

function toolPlan(t,{grant=true,pinned=true,approved=true}={}) {
  const fx = planned(t)
  worker(fx,'tool-review')
  const name = 'find-failures'
  const definition = {
    steps:[{op:'include',any:['FAIL']},{op:'unique'}],
    examples:[{input:['FAIL 1','ok'],output:['FAIL 1']},{input:['all good'],output:[]}],
  }
  const parse = (args,value) => output(fx.tool(args,JSON.stringify(value)))
  const candidate = parse(['make',name,'--spec'],definition)
  if (approved) {
    const {receipt} = parse(['test',name],[
      {input:['FAIL 2','FAIL 2'],output:['FAIL 2']},{input:['ok','quit'],output:[]},
    ])
    parse(['approve',name,receipt])
  }
  const tool = {name,proof:pinned ? candidate.proof : '0'.repeat(64)}
  const role = {capabilities:['extract'],read:['raw.txt'],write:['clean.txt'],tool}
  fx.setup({checks:['extract'],roles:{summarizer:role},
    agents:{operator:grant ? [...fx.actions,'use-tool'] : fx.actions}})
  writeFileSync(join(fx.state,'.crew','skills','extract.test.mjs'),[
    "import assert from 'node:assert/strict'",
    "import {readFileSync} from 'node:fs'",
    "import test from 'node:test'",
    "test('unique-failures', () => assert.equal(readFileSync('clean.txt','utf8'),'FAIL 9\\n'))",
  ].join('\n'))
  fx.put('raw.txt','ok\nFAIL 9\nFAIL 9\n')
  fx.save({objective:'Extract distinct failures.',constraints:{maxTurns:4},criteria:[
    {id:'failures',requirement:'Keep each line starting with FAIL once.',check:'extract',inputs:['raw.txt'],output:'clean.txt'},
  ]})
  return {...fx,name,candidate}
}

test('a pinned tool can perform the planned edit without a model call and still needs a separate approval', t => {
  const fx = toolPlan(t)
  const plan = output(fx.plan())
  assert.equal(plan.steps[0].grants[0].tool.proof,fx.candidate.proof)
  assert.equal(fx.invoke('batch','ok',1).status,2)
  assert.deepEqual(fx.calls(),[])
  assert.ok(!existsSync(join(fx.work,'clean.txt')))
  const pending = fx.audit('batch').at(-1)
  assert.equal(pending.to,'review')
  assert.equal(fx.invoke('batch','ok',1).status,0)
  assert.equal(fx.get('clean.txt'),'FAIL 9\n')
  assert.equal(fx.calls().length,1)
  assert.equal(fx.calls()[0].actor,'reviewer')
  assert.equal(fx.calls()[0].proof,pending.proof)
  assert.equal(fx.invoke('batch').status,0)
  assert.equal(output(fx.tool(['show',fx.name])).runs,1)
  const report = output(fx.plan('batch','report'))
  assert.equal(report.toolRuns,1)
  assert.equal(report.modelTurns,1)
  assert.equal(report.tokens,24)
  assert.equal(report.criteria[0].tool.revision,1)
  assert.equal(report.criteria[0].tool.proof,fx.candidate.proof)
  assert.doesNotMatch(JSON.stringify(fx.audit('batch')),/FAIL 9|FAIL 1|FAIL 2/)
})

test('missing grants, untested or mismatched definitions and retirement prevent planned tool use', t => {
  for (const settings of [{grant:false},{approved:false},{pinned:false}]) {
    const fx = toolPlan(t,settings)
    const plan = output(fx.plan(),2)
    assert.equal(plan.steps[0].reason,settings.grant === false ? 'scope-denied' : 'tool-unavailable')
    assert.equal(fx.invoke('batch').status,2)
    assert.equal(fx.calls().length,0)
    assert.equal(output(fx.tool(['show',fx.name])).runs,0)
  }
  const fx = toolPlan(t)
  assert.equal(fx.invoke('batch','ok',1).status,2)
  assert.equal(fx.audit('batch').at(-1).to,'review')
  assert.equal(fx.tool(['disable',fx.name]).status,0)
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.calls().length,0)
  assert.ok(!existsSync(join(fx.work,'clean.txt')))
})

test('retiring a tool during a pause allows a reviewed replacement without delivering the old bytes', t => {
  const fx = toolPlan(t)
  assert.equal(fx.invoke('batch','ok',1).status,2)
  const before = fx.audit('batch').at(-1)
  assert.equal(before.to,'review')
  assert.equal(fx.tool(['disable',fx.name]).status,0)
  const next = output(fx.plan('batch','revise','withdraw-tool'),2)
  assert.equal(next.version,2)
  assert.equal(next.resume.to,'superseded')
  assert.equal(next.resume.event,before.id)
  assert.deepEqual(readdirSync(join(fx.history,'pending')),[])
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.outcomes()[0].queue.reason,'tool-unavailable')
  assert.ok(!existsSync(join(fx.work,'clean.txt')))
  assert.deepEqual(fx.calls(),[])
  fx.setup({checks:['extract'],roles:{replacement:{
    capabilities:['extract'],read:['raw.txt'],write:['clean.txt'],
  }}})
  assert.equal(output(fx.plan('batch','revise','replace-worker')).version,3)
  assert.equal(fx.invoke('batch').status,0)
  assert.deepEqual(fx.calls().map(c=>c.actor),['replacement','reviewer'])
  assert.notEqual(fx.calls().at(-1).proof,before.proof)
  assert.equal(fx.get('clean.txt'),'FAIL 9\n')
})

test('a failed deterministic transform without an alternate is blocked once and cannot teach a lesson', t => {
  const fx = toolPlan(t)
  fx.put('raw.txt','FAIL other\n')
  for (let i=0; i<2; i++) assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.outcomes()[0].queue.reason,'check-failed')
  assert.equal(fx.outcomes()[0].lesson,null)
  assert.equal(output(fx.tool(['show',fx.name])).runs,1)
  assert.ok(!existsSync(join(fx.work,'clean.txt')))
  assert.deepEqual(fx.calls(),[])
})

function extractionRoles(fx,newRoles,actions=fx.actions) {
  const base = {capabilities:['extract'],read:['raw.txt'],write:['clean.txt']}
  const tool = {name:fx.name,proof:fx.candidate.proof}
  const roles = Object.fromEntries(Object.entries(newRoles).map(([key,local]) => [key,local ? {...base,tool} : base]))
  fx.setup({checks:['extract'],roles,agents:{operator:[...actions,'use-tool']}})
}

test('a role alias cannot repeat the same deterministic failure or hide the genuine replacement', t => {
  for (const alternate of [false,true]) {
    const fx = toolPlan(t)
    extractionRoles(fx,{first:true,second:true,...(alternate ? {third:false} : {})})
    fx.put('raw.txt','XFAIL ignored\nFAIL 9\n')
    assert.equal(fx.invoke('batch').status,alternate ? 0 : 2)
    assert.equal(output(fx.tool(['show',fx.name])).runs,1)
    assert.deepEqual(fx.calls().map(c=>c.actor),alternate ? ['third','reviewer'] : [])
    assert.deepEqual(fx.audit('batch').filter(e=>e.to==='working').map(e=>e.worker),
      alternate ? ['first','third'] : ['first'])
    assert.equal(fx.invoke('batch').status,alternate ? 0 : 2)
    assert.equal(output(fx.tool(['show',fx.name])).runs,1)
  }
})

test('a verified tool correction cannot select a different implementation under the same role name', t => {
  const fx = toolPlan(t)
  extractionRoles(fx,{first:false,second:true})
  worker(fx,'fail')
  assert.match(fx.invoke('batch','ok',1).stdout,/retry-pending/)
  worker(fx,'tool-review')
  assert.equal(fx.invoke('batch').status,0)
  const [source] = fx.outcomes()
  assert.ok(source.lesson)
  assert.equal(source.queue.worker,'second')
  const job = JSON.parse(readFileSync(join(fx.history,'batch.request.json'),'utf8'))
  fx.put('raw.txt','ok\nFAIL 9\n')
  fx.save(job,'same')
  assert.equal(output(fx.plan('same')).steps[0].worker,'second')
  extractionRoles(fx,{first:false,second:false})
  fx.save(job,'changed')
  const [step] = output(fx.plan('changed')).steps
  assert.equal(step.worker,'first')
  assert.equal(step.memory.skipped['worker-changed'],1)
  assert.equal(fx.invoke('changed').status,0)
  const launch = fx.audit('changed').find(e=>e.to==='working')
  assert.equal(launch.worker,'first')
  assert.equal(launch.reuse,undefined)
  assert.equal(launch.preflight,undefined)
})

test('withdrawing substitution while a deterministic retry is pending records a permanent blocker', t => {
  const fx = toolPlan(t)
  extractionRoles(fx,{first:true,second:false})
  fx.put('raw.txt','XFAIL ignored\nFAIL 9\n')
  assert.match(fx.invoke('batch','ok',1).stdout,/retry-pending/)
  extractionRoles(fx,{first:true,second:false},fx.actions.filter(a=>a!=='substitute'))
  assert.equal(output(fx.plan('batch','revise','withdraw-substitution')).resume.to,'retry')
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.audit('batch').at(-1).reason,'retry-denied')
  assert.equal(fx.outcomes()[0].queue.attempts,1)
  assert.equal(fx.invoke('batch').status,2)
  assert.deepEqual(fx.calls(),[])
  assert.equal(output(fx.tool(['show',fx.name])).runs,1)
})
