import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { hash } from '../tools/queue-check.mjs'
import { proofFor, validTransition } from '../tools/queue-evidence.mjs'
import { planned, request, worker } from './fixtures/queue-plan.mjs'

const batch = {'clean.txt':hash('mixed case\n'),'total.txt':hash('10\n')}
const read = (result,exit=0) => {
  assert.equal(result.status, exit, result.stdout+result.stderr)
  return JSON.parse(result.stdout)
}

test('operator references prevent a false delivery even when the check and reviewer accept format alone', t => {
  // First reproduce the blind spot without an independent reference.
  const control = planned(t)
  worker(control,'format-only')
  assert.equal(control.invoke('batch').status,0)
  assert.equal(control.get('clean.txt'),'MIXED CASE\n')
  assert.equal(read(control.plan('batch','report')).criteria[0].reference,null)

  const fx = planned(t)
  fx.setup({references:{batch}})
  fx.put('clean.txt','preserve me\n')
  worker(fx,'format-only')
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.get('clean.txt'),'preserve me\n')
  assert.ok(!existsSync(join(fx.work,'total.txt')))
  const report = read(fx.plan('batch','report'),2)
  assert.equal(report.accepted,0)
  assert.equal(report.criteria[0].reference,'mismatch')
  assert.equal(report.criteria[0].reason,'reference-mismatch')
  assert.equal(report.criteria[0].check.exit,0)
  assert.equal(report.criteria[0].check.reference,hash('MIXED CASE\n'))
  assert.equal(report.criteria[0].approval,null)
  assert.equal(report.criteria[1].state,'waiting')
  assert.equal(report.retries,1)
  assert.equal(report.reviews,0)
  assert.equal(fx.outcomes()[0].lesson,null)
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.calls().length,2)
})

test('a reference mismatch allows one diagnosed correction followed by new proof and separate review', t => {
  const fx = planned(t)
  fx.setup({references:{batch}})
  worker(fx,'review-changes')
  assert.equal(fx.invoke('batch','ok',1).status,2)
  assert.ok(!existsSync(join(fx.work,'clean.txt')))
  assert.equal(fx.invoke('batch').status,0)
  const report = read(fx.plan('batch','report'))
  assert.equal(fx.get('clean.txt'),'mixed case\n')
  assert.equal(fx.get('total.txt'),'10\n')
  assert.deepEqual(report.criteria.map(c => c.reference),['matched','matched'])
  assert.equal(fx.calls()[1].diagnosis.reason,'reference-mismatch')
  assert.equal(report.attempts,3)
  assert.equal(report.reviews,2)
  const events = fx.audit('batch')
  const retry = events.find(e => e.to === 'retry')
  const done = events.find(e => e.to === 'done')
  assert.notEqual(retry.attempt,done.attempt)
  assert.notEqual(retry.check.run,done.check.run)
  assert.notEqual(retry.revision,done.revision)
  assert.equal(done.check.reference,batch['clean.txt'])
  // The normal check never failed, so repeating it before a future edit
  // has not demonstrated any value.
  assert.equal(fx.outcomes()[0].lesson,null)
  const index = events.findIndex(e => e.to === 'review')
  const review = events[index]
  const step = events[0].steps[0]
  assert.ok(validTransition(review,events[index-1],step,events[0]))
  for (const reference of [undefined,hash('unrelated')]) {
    const check = {...review.check,reference}
    const proof = proofFor(review.fingerprint,review.task,review.attempt,review.revision,check)
    assert.equal(validTransition({...review,check,proof},events[index-1],step,events[0]),false)
  }
  fx.put('clean.txt','stale')
  assert.equal(read(fx.plan('batch','report'),2).criteria[0].reference,'pending')
})

test('changing a pinned reference requires an explicit revision and invalidates dependent approvals', t => {
  const fx = planned(t)
  fx.setup({references:{batch}})
  worker(fx)
  assert.equal(fx.invoke('batch').status,0)
  fx.setup({references:{batch:{...batch,'clean.txt':hash('different\n')}}})
  assert.match(fx.invoke('batch').stdout,/revision-required/)
  assert.equal(read(fx.plan('batch','report'),2).reason,'revision-required')
  const next = read(fx.plan('batch','revise','replace-reference'))
  assert.deepEqual(next.invalidated,['line','total'])
  assert.equal(fx.invoke('batch').status,2)
  assert.equal(fx.get('clean.txt'),'mixed case\n')
  assert.equal(read(fx.plan('batch','report'),2).accepted,0)
})

test('reference policy rejects missing, partial and untrusted definitions before dispatch', t => {
  const fx = planned(t)
  for (const references of [null,[],{}, {other:batch},{batch:{}},{batch:{'clean.txt':hash('line')}},
    {batch:{...batch,'total.txt':null}},{batch:{...batch,'extra.txt':hash('extra')}}]) {
    fx.setup({references})
    assert.equal(read(fx.plan(),2).reason,'invalid-plan')
  }
  fx.setup({references:{batch}})
  fx.save({...request,criteria:request.criteria.map(c => ({...c,reference:hash('fake')}))})
  assert.equal(read(fx.plan(),2).reason,'invalid-plan')
  fx.seed('manual')
  assert.match(fx.invoke('manual').stdout,/invalid-queue/)
  assert.deepEqual(fx.audit('batch'),[])
  assert.deepEqual(fx.calls(),[])
})
