import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import test from 'node:test'
import { planned, request, roles } from './fixtures/queue-plan.mjs'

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
