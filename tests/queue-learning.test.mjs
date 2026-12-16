import assert from 'node:assert/strict'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { planned, request, worker } from './fixtures/queue-plan.mjs'

const next = {...request,criteria:[{...request.criteria[1],inputs:['other.txt'],output:'other-clean.txt'}]}
const output = (result,exit=0) => {
  assert.equal(result.status,exit,result.stdout+result.stderr)
  return JSON.parse(result.stdout)
}

function learned(t) {
  const fx = planned(t)
  worker(fx,'repair')
  assert.equal(fx.invoke('batch').status,0)
  const [source] = fx.outcomes()
  assert.equal(source.queue.worker,'cleanup')
  assert.equal(source.queue.strategy,'preflight-check')
  fx.save(next,'next')
  worker(fx)
  return {fx,source}
}

for (const [mode,preferred,diagnostic] of [
  ['off',false,false], ['worker',true,false], ['diagnostic',false,true], ['both',true,true],
]) {
  test('planned reuse mode '+mode+' controls only the initial decision', t => {
    const {fx,source} = learned(t)
    fx.setup({reuse:{mode}})
    fx.put('other-clean.txt','WRONG\n')
    const [step] = output(fx.plan('next')).steps
    assert.equal(step.worker,preferred ? 'cleanup' : 'backup')
    assert.equal(step.memory.selected,mode === 'off' ? null : source.id)
    assert.equal(fx.invoke('next','ok',1).status,2)
    const first = fx.audit('next')[1]
    assert.equal(first.worker,step.worker)
    assert.equal(first.reuse,mode === 'off' ? undefined : source.id)
    assert.equal(Boolean(first.preflight),diagnostic)
    assert.equal(Boolean(fx.calls().at(-1).diagnosis),diagnostic)
    assert.equal(fx.get('other-clean.txt'),'WRONG\n')
    assert.equal(fx.invoke('next').status,0)
    const report = output(fx.plan('next','report'))
    const [line] = report.criteria
    assert.equal(line.learning.mode,mode)
    assert.equal(line.learning.draft,true)
    assert.equal(line.learning.preferred,preferred)
    assert.equal(line.learning.diagnostic,diagnostic)
    assert.equal(line.checks,diagnostic ? 2 : 1)
    assert.equal(line.attempts,1)
    assert.equal(line.reviews,1)
    assert.equal(line.approval.decision,'approve')
    assert.notEqual(line.check.run,first.preflight?.run)
    assert.equal(fx.get('other-clean.txt'),'série b\n')
    assert.deepEqual(fx.outcomes().at(-1).reuses,mode === 'off' ? [] : [source.id])
  })
}

test('a draft-only lesson skips missing destinations at dispatch and stays available after a failed creation', t => {
  const {fx,source} = learned(t)
  fx.setup({reuse:{draftOnly:['normalize']}})
  fx.put('other-clean.txt','SÉRIE B\n')
  assert.equal(output(fx.plan('next')).steps[0].memory.selected,source.id)
  unlinkSync(join(fx.work,'other-clean.txt'))
  worker(fx,'block')
  assert.equal(fx.invoke('next').status,2)
  const [line] = output(fx.plan('next','report'),2).criteria
  assert.equal(line.learning.source,source.id)
  assert.equal(line.learning.reason,'missing-draft')
  assert.equal(line.learning.draft,false)
  assert.equal(line.worker,'backup')
  assert.equal(line.preflights,0)
  assert.equal(line.lesson,null)
  assert.equal(fx.outcomes().at(-1).queue.retired,undefined)
  assert.deepEqual(fx.outcomes().at(-1).reuses,[])
  assert.deepEqual(fx.outcomes()[0],source)

  fx.save(next,'third')
  assert.equal(output(fx.plan('third')).steps[0].memory.selected,source.id)
  fx.put('other-clean.txt','SÉRIE B\n')
  worker(fx)
  assert.equal(fx.invoke('third').status,0)
  const [again] = output(fx.plan('third','report')).criteria
  assert.equal(again.learning.draft,true)
  assert.equal(again.lesson,source.id)
  assert.equal(again.preflights,1)
  assert.equal(again.worker,'cleanup')
})

test('a changed requirement cannot consume a past lesson through either lookup path', t => {
  const {fx} = learned(t)
  fx.save({...next,criteria:[{...next.criteria[0],requirement:'A different normalization rule.'}]},'changed')
  const [step] = output(fx.plan('changed')).steps
  assert.equal(step.memory.skipped['different-requirement'],1)
  assert.equal(step.memory.selected,null)
  assert.equal(fx.invoke('changed').status,0)
  const first = fx.audit('changed')[1]
  assert.equal(first.worker,'backup')
  assert.equal(first.learning.reason,'no-match')
  assert.equal(first.reuse,undefined)
  assert.equal(first.preflight,undefined)
})

test('the external project owns reuse settings and policy changes cannot silently replace a pending plan', t => {
  const fx = planned(t)
  for (const reuse of [null,[],{mode:'automatic'},{draftOnly:'normalize'},{draftOnly:['missing']},
    {draftOnly:['normalize','normalize']},{run:'not allowed'}]) {
    fx.setup({reuse})
    assert.equal(output(fx.plan(),2).reason,'invalid-plan')
  }
  fx.setup()
  fx.save({...request,reuse:{mode:'worker'}})
  assert.equal(output(fx.plan(),2).reason,'invalid-plan')
  fx.save()
  fx.setup({reuse:{mode:'both'}})
  const first = output(fx.plan())
  fx.setup({reuse:{mode:'off'}})
  assert.match(fx.invoke('batch').stdout,/revision-required/)
  assert.equal(fx.calls().length,0)
  const second = output(fx.plan('batch','revise','disable-reuse'))
  assert.equal(second.parent,first.id)
  assert.equal(second.steps[0].reuse.mode,'off')
  assert.deepEqual(second.invalidated,['line','total'])
})

test('equally skilled workers need the same diagnosis after a role change', t => {
  const {fx,source} = learned(t)
  worker(fx,'equal')
  fx.setup({reuse:{mode:'worker'}})
  fx.put('other-clean.txt','unfinished')
  assert.equal(fx.invoke('next').status,0)
  const starts = fx.audit('next').filter(e => e.to === 'working')
  assert.deepEqual(starts.map(e => e.worker),['cleanup','backup'])
  assert.equal(starts[0].reuse,source.id)
  assert.equal(starts[0].diagnosis,undefined)
  assert.equal(starts[1].diagnosis.code,'newline-required')
  assert.equal(fx.get('other-clean.txt'),'série b\n')
  assert.equal(fx.outcomes().at(-1).queue.retired,source.id)
})
