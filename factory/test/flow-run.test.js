import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { example, flowFixture, stage } from '../test-support/flow.js'

const finished = events => events.filter(event => event.type === 'stage-finished')
  .map(event => [event.stageId, event.visit, event.result])

test('a supervised flow runs its stages in order and an approval at first never runs the conditional one', t => {
  const f = flowFixture(t)
  f.script({ work: { codigo: ['implemented'], docs: [['docs.txt', 'documented']] } })
  const started = f.crew('run', f.contract(example(), { workflow: { mode: 'supervised' } }))
  assert.equal(started.status, 0, started.stdout + started.stderr)
  assert.equal(f.state().phase, 'awaiting-approval')
  // The person approves the plan knowing what runs after it.
  assert.match(started.stdout, /Flujo codigo-y-docs[^]*hasta 4 lanzamientos[^]*codigo \(work\)[^]*con red[^]*Keep the public API\./)
  assert.match(started.stdout, /docs \(work\) · claude\/haiku[^]*Update only the affected documentation\.[^]*revision \(review\)[^]*Fix only the findings\./)
  assert.deepEqual(f.route(), ['plan'])
  assert.match(f.agents()[0].prompt, /Keep the public API\.[^]*Update only the affected documentation\./)

  const approved = f.crew('approve', 'flow')
  assert.equal(approved.status, 0, approved.stdout + approved.stderr)
  assert.equal(f.state().phase, 'review')
  assert.deepEqual(f.route(), ['plan', 'codigo', 'docs', 'revision'])
  const [, code, docs, review] = f.agents()
  assert.match(code.prompt, /Split the work between the stages\.[^]*/)
  assert.match(code.prompt, /Keep the public API\./)
  assert.deepEqual([docs.provider, docs.args.at(docs.args.indexOf('--model') + 1)], ['claude', 'haiku'])
  assert.match(review.prompt, /complete candidate against the base/)
  assert.deepEqual(finished(f.events()), [['plan', 1, 'ok'], ['codigo', 1, 'ok'], ['docs', 1, 'ok'],
    ['controles', 1, 'ok'], ['revision', 1, 'ok']])
  assert.match(f.crew('status').stdout, /codigo-y-docs.*revision/)
  assert.match(f.crew('watch', 'flow').stdout, /stage-started.*codigo-y-docs.*docs/)
})

test('a flow runs the setup once, after the approval, for all its work stages', t => {
  const f = flowFixture(t)
  f.script({ work: { codigo: ['implemented'], docs: [['docs.txt', 'documented']] } })
  const setup = [[process.execPath, '-e', "require('node:fs').appendFileSync(process.env.FLOW_TEST + '/setups', 'x')"]]
  const ran = () => existsSync(join(f.temp, 'setups')) ? readFileSync(join(f.temp, 'setups'), 'utf8') : ''
  const started = f.crew('run', f.contract(example(), { workflow: { mode: 'supervised' }, setup }))
  assert.equal(started.status, 0, started.stdout + started.stderr)
  assert.equal(ran(), '')
  const approved = f.crew('approve', 'flow')
  assert.equal(approved.status, 0, approved.stdout + approved.stderr)
  assert.equal(f.state().phase, 'review')
  assert.equal(ran(), 'x')
})

test('rejections return to their target, feed only the first work and repeat checks and review', t => {
  const f = flowFixture(t)
  const flow = example()
  flow.stages.shift()
  delete stage(flow, 'docs').worker
  f.script({
    // The second docs visit changes nothing and the flow still goes on.
    work: { codigo: ['broken', 'implemented draft'], docs: [['docs.txt', 'documented'], null], arreglo: ['implemented'] },
    review: ['changes-requested', 'approved'],
  })
  const result = f.crew('run', f.contract(flow, { workflow: { maxAttempts: 5 }, persistCodexSessions: true }))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(f.state().phase, 'review')
  assert.deepEqual(f.route(), ['codigo', 'docs', 'codigo', 'docs', 'revision', 'arreglo', 'revision'])
  assert.equal(f.checksRun(), 3)
  const [, , second, docs, , fix, review] = f.agents()
  assert.match(second.prompt, /exited with code 1/)
  // A session belongs to its stage: the last launch was another stage's.
  assert.ok(!second.args.includes('resume'))
  assert.doesNotMatch(docs.prompt, /exited with code/)
  assert.match(fix.prompt, /Finding number 1/)
  assert.equal(review.app, 'implemented')
  // Without a pull request a later review is as complete and as unaware as the first one.
  assert.match(review.prompt, /Request changes when a behavior that matters lacks a test/)
  assert.doesNotMatch(review.prompt, /Finding number|complete review|Request changes only for/)
  assert.deepEqual(finished(f.events()).filter(([id]) => ['controles', 'revision'].includes(id)),
    [['controles', 1, 'rejected'], ['controles', 2, 'ok'], ['revision', 1, 'rejected'], ['controles', 3, 'ok'], ['revision', 2, 'ok']])
  assert.deepEqual(f.state().flow.rejections, { controles: 1, revision: 1 })
})

test('work stages that change nothing after a failed check pause without repeating it', t => {
  const f = flowFixture(t)
  const flow = example()
  flow.stages.shift()
  delete stage(flow, 'docs').worker
  f.script({
    work: { codigo: ['broken'], docs: [null] },
    say: { codigo: ['first', 'The check cannot run here.'], docs: ['Nothing to document.'] },
  })
  const result = f.crew('run', f.contract(flow))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const paused = f.state()
  assert.equal(paused.outcome.reason, 'worker-no-changes')
  assert.match(paused.outcome.message, /The check cannot run here\./)
  assert.doesNotMatch(paused.outcome.message, /Nothing to document/)
  assert.deepEqual(paused.outcome.failures, ['not ok 1 - app.txt works'])
  assert.equal(paused.flow.failedCheck, undefined)
  assert.equal(f.checksRun(), 1)
  assert.deepEqual(f.launches(), ['codigo', 'docs', 'codigo', 'docs'])

  // Resuming repeats the checks with no worker, even with no launches left.
  assert.equal(f.crew('resume', 'flow').status, 1)
  assert.equal(f.state().outcome.reason, 'check-repeated')
  assert.equal(f.checksRun(), 2)
  assert.equal(f.launches().length, 4)
})

test('work stages that all declare that nothing is needed wait for a person, and a resume launches a worker again', t => {
  const f = flowFixture(t)
  const flow = example()
  flow.stages.shift()
  delete stage(flow, 'docs').worker
  f.script({ say: { codigo: ['Already there.\nCREW_NO_CHANGE_NEEDED'], docs: ['Already documented.\nCREW_NO_CHANGE_NEEDED'] } })
  const result = f.crew('run', f.contract(flow))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(f.state().outcome.reason, 'no-change-needed', f.state().outcome.message)
  assert.equal(f.state().outcome.evidence, 'codigo: Already there. · docs: Already documented.')
  assert.equal(f.checksRun(), 0)

  assert.equal(f.crew('steer', 'flow', 'Look again.').status, 0)
  assert.equal(f.crew('resume', 'flow').status, 1)
  assert.equal(f.state().outcome.reason, 'no-change-needed')
  assert.deepEqual(f.launches(), ['codigo', 'docs', 'codigo', 'docs'])
})

test('one work stage that declares nothing is not enough to wait for a person', t => {
  const f = flowFixture(t)
  const flow = example()
  flow.stages.shift()
  delete stage(flow, 'docs').worker
  f.script({ say: { codigo: ['Already there.\nCREW_NO_CHANGE_NEEDED'], docs: ['I could not open the docs.'] } })
  const result = f.crew('run', f.contract(flow))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(f.state().phase, 'failed')
  assert.match(f.state().outcome.message, /^No changes to review.*"codigo": «Already there.*"docs": «I could not open the docs\.»/)
})

test('a change outside the scope in the first work stage stops the flow before the next one', t => {
  const f = flowFixture(t)
  const flow = example()
  flow.stages.shift()
  f.script({ work: { codigo: [['protected.txt', 'changed']] } })
  const result = f.crew('run', f.contract(flow))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(f.state().outcome.reason, 'scope')
  assert.deepEqual(f.launches(), ['codigo'])
})

const exhausted = [
  // The second fix restores the first candidate, and the limits still hold.
  { reason: 'flow-returns-exhausted', change: flow => { stage(flow, 'revision').maxReturns = 2 }, maxAttempts: 12,
    work: { codigo: ['implemented'], arreglo: ['implemented again', 'implemented'] }, review: ['changes-requested'],
    launches: ['codigo', 'docs', 'arreglo', 'arreglo'] },
  { reason: 'flow-rejected', change: flow => { delete stage(flow, 'revision').onRejected; flow.stages.pop() },
    work: { codigo: ['implemented'] }, review: ['changes-requested'], launches: ['codigo', 'docs'] },
  // Returning would launch codigo and docs, and only one launch is left.
  { reason: 'check-exhausted', maxAttempts: 3, work: { codigo: ['broken'] }, launches: ['codigo', 'docs'] },
  { reason: 'review-exhausted', maxAttempts: 2, work: { codigo: ['implemented'] }, review: ['changes-requested'],
    launches: ['codigo', 'docs'] },
  // The second fix restores the first candidate.
  { reason: 'check-repeated', maxAttempts: 8, work: { codigo: ['broken', 'broken too', 'broken'] },
    launches: ['codigo', 'docs', 'codigo', 'docs', 'codigo', 'docs'] },
]

for (const { reason, change, maxAttempts = 4, work, review, launches } of exhausted) {
  test('a rejection pauses with ' + reason + ' and launches no other worker', t => {
    const f = flowFixture(t)
    const flow = example()
    flow.stages.shift()
    delete stage(flow, 'docs').worker
    change?.(flow)
    f.script({ work, review })
    const result = f.crew('run', f.contract(flow, { workflow: { maxAttempts } }))
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.equal(f.state().phase, 'paused')
    assert.equal(f.state().outcome.reason, reason)
    assert.deepEqual(f.state().outcome.failures, reason.startsWith('check-') ? ['not ok 1 - app.txt works'] : undefined)
    assert.deepEqual(f.launches(), launches)
  })
}
