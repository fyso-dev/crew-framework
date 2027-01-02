import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { example, flowFixture, stage } from '../test-support/flow.js'
import * as publication from '../test-support/publication.js'
import { ProviderError } from '../src/provider-error.js'

const flow = () => ({
  name: 'simple',
  stages: [
    { id: 'plan', type: 'plan' },
    { id: 'codigo', type: 'work' },
    { id: 'controles', type: 'checks' },
    { id: 'revision', type: 'review' },
  ],
})

async function interrupted(t, held, workflow) {
  const f = flowFixture(t)
  f.script({ work: { codigo: ['implemented'] } })
  f.mark('hold-' + held)
  const run = f.start('run', f.contract(flow(), { workflow }))
  const agent = held === 'check' ? () => f.checksRun() : () => f.route().includes(held)
  await f.until(agent, run)
  const paused = f.crew('pause', 'flow')
  assert.equal(paused.status, 0, paused.stderr)
  await run.exited
  assert.equal(f.state().phase, 'paused', run.output)
  f.unmark('hold-' + held)
  return f
}

// Checks and review launch no worker, so they resume even with no launches left.
for (const [held, maxAttempts, route, checksRun] of [
  ['plan', 1, ['plan', 'plan', 'codigo', 'revision'], 1],
  ['codigo', 2, ['plan', 'codigo', 'codigo', 'revision'], 1],
  ['check', 1, ['plan', 'codigo', 'revision'], 2],
  ['revision', 1, ['plan', 'codigo', 'revision', 'revision'], 1],
]) {
  test('a run interrupted during ' + held + ' resumes in that stage without skipping checks or review', async t => {
    const f = await interrupted(t, held, { maxAttempts })
    // The saved file list is not evidence: the reviewer and the result use the worktree's.
    if (held === 'revision') f.tamper(state => { state.flow.checked.files = ['docs.txt'] })
    const resumed = f.crew('resume', 'flow')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(f.state().phase, 'review')
    assert.deepEqual(f.route(), route)
    assert.equal(f.checksRun(), checksRun)
    assert.deepEqual(f.state().outcome.files, ['app.txt'])
    assert.deepEqual(JSON.parse(f.agents().at(-1).prompt.split('\n').at(-1)).changedFiles, ['app.txt'])
  })
}

test('an interrupted work stage without launches left pauses, and only a later correction goes on to checks', async t => {
  const f = flowFixture(t)
  const route = flow()
  route.stages.splice(2, 0, { id: 'docs', type: 'work', instruction: 'Document it.' })
  route.stages[1].instruction = 'Implement it.'
  f.script({ work: { codigo: ['half done'] } })
  const started = f.crew('run', f.contract(route, { workflow: { mode: 'supervised', maxAttempts: 2 } }))
  assert.equal(started.status, 0, started.stdout + started.stderr)
  f.mark('hold-codigo')
  const approved = f.start('approve', 'flow')
  await f.until(() => f.route().includes('codigo') && readFileSync(f.file('app.txt'), 'utf8') === 'half done', approved)
  assert.equal(f.crew('pause', 'flow').status, 0)
  await approved.exited
  f.unmark('hold-codigo')

  // One of two launches is used, and codigo and docs still need two.
  const numbers = /"codigo" necesita 2 lanzamientos[^]*queda 1 de 2/
  const first = f.crew('resume', 'flow')
  assert.equal(first.status, 1, first.stdout + first.stderr)
  assert.equal(f.state().outcome.reason, 'flow-attempts-exhausted')
  assert.match(f.state().outcome.message, numbers)
  // What the interrupted worker left behind is not a person's correction.
  const unchanged = f.crew('resume', 'flow')
  assert.equal(unchanged.status, 1)
  assert.match(unchanged.stderr, /no cambió/)
  assert.match(unchanged.stderr, numbers)
  assert.deepEqual(f.route(), ['plan', 'codigo'])
  assert.equal(f.checksRun(), 0)

  writeFileSync(f.file('app.txt'), 'finished by a person')
  const resumed = f.crew('resume', 'flow')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.equal(f.state().phase, 'review')
  assert.deepEqual(f.route(), ['plan', 'codigo', 'revision'])
  assert.equal(f.checksRun(), 1)
  assert.equal(f.agents().at(-1).app, 'finished by a person')
})

// The content alone is not enough: a rewritten file has to pass the checks again.
for (const [name, content] of [['edited', 'edited after the checks'], ['restored', 'implemented']]) {
  test('a candidate ' + name + ' during an interrupted review goes back to checks with no worker', async t => {
    const f = await interrupted(t, 'revision')
    writeFileSync(f.file('protected.txt'), 'edited by a person')
    assert.match(f.crew('resume', 'flow').stderr, /Out of scope: protected\.txt/)
    writeFileSync(f.file('protected.txt'), 'baseline')
    if (name === 'restored') writeFileSync(f.file('app.txt'), 'something else')
    writeFileSync(f.file('app.txt'), content)
    const resumed = f.crew('resume', 'flow')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(f.state().phase, 'review')
    assert.deepEqual(f.route(), ['plan', 'codigo', 'revision', 'revision'])
    assert.equal(f.checksRun(), 2)
    assert.equal(f.agents().at(-1).app, content)
  })
}

for (const target of ['codigo', 'controles', 'revision', 'arreglo']) {
  test('a kill after saving the transition to ' + target + ' neither skips nor repeats a stage', t => {
    const f = flowFixture(t)
    const route = example()
    delete stage(route, 'docs').worker
    f.script({ work: { codigo: ['implemented'], arreglo: ['implemented again'] }, review: ['changes-requested', 'approved'] })
    const killed = f.killedAt(target, 'run', f.contract(route, { workflow: { maxAttempts: 3 } }))
    assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr)
    const resumed = f.crew('resume', 'flow')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(f.state().phase, 'review')
    assert.deepEqual(f.route(), ['plan', 'codigo', 'docs', 'revision', 'arreglo', 'revision'])
    assert.equal(f.checksRun(), 2)
    assert.match(f.agents()[4].prompt, /Finding number 1/)
  })
}

test('after a rejection only a corrected candidate goes on, through checks and review with no worker', t => {
  const f = flowFixture(t)
  f.script({ work: { codigo: ['implemented'] }, review: ['changes-requested', 'approved'] })
  const contract = f.contract(flow())
  const run = f.crew('run', contract)
  assert.equal(run.status, 1, run.stdout + run.stderr)
  assert.equal(f.state().outcome.reason, 'flow-rejected')
  const refused = message => {
    const resumed = f.crew('resume', 'flow')
    assert.equal(resumed.status, 1, resumed.stdout)
    assert.match(resumed.stderr, message)
    assert.equal(f.state().phase, 'paused')
  }
  refused(/no cambió/)
  // Staging the rejected content is not a correction.
  f.git('-C', f.state().workspace.cwd, 'add', 'app.txt')
  refused(/no cambió/)

  writeFileSync(f.file('protected.txt'), 'edited by a person')
  refused(/Out of scope: protected\.txt/)
  writeFileSync(f.file('protected.txt'), 'baseline')

  writeFileSync(f.file('app.txt'), 'corrected by a person')
  const statePath = f.runs + '/flow/state.json'
  const saved = readFileSync(statePath, 'utf8')
  const tampered = JSON.parse(saved)
  tampered.task.workflow.flow.stages.splice(2, 1)
  writeFileSync(statePath, JSON.stringify(tampered))
  assert.match(f.crew('resume', 'flow').stderr, /contrato original/)
  writeFileSync(statePath, saved)

  // The policy file changes while the run is open. The run keeps its own route.
  f.contract(example())
  const resumed = f.crew('resume', 'flow')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.equal(f.state().phase, 'review')
  assert.deepEqual(f.route(), ['plan', 'codigo', 'revision', 'revision'])
  assert.equal(f.checksRun(), 2)
  assert.equal(f.agents().at(-1).app, 'corrected by a person')
  assert.deepEqual(f.state().flow.rejections, { revision: 1 })
})

publication.test('delivery publishes exactly the approved tree after two check rounds or a manual fix, and CI repair is refused', t => {
  const f = publication.fixture(t)
  const marker = f.json('marker', 'fail')
  // Fails only the first time, so the second round of checks approves the delivery.
  const once = [process.execPath, '-e', `const fs = require('fs'); const file = ${JSON.stringify(marker)}
if (fs.readFileSync(file, 'utf8').includes('fail')) { fs.writeFileSync(file, 'pass'); process.exit(1) }`]
  const route = flow()
  stage(route, 'controles').onRejected = 'codigo'
  const run = f.crew('run', f.json('task.json', {
    ...publication.task, checks: [...publication.task.checks, once], delivery: publication.delivery,
    workflow: { ...publication.task.workflow, maxAttempts: 2, flow: route },
  }))
  // The second worker changes nothing, so a person asks for the second round.
  assert.equal(run.status, 1, run.stdout + run.stderr)
  assert.equal(f.state().outcome.reason, 'worker-no-changes')
  const again = f.crew('resume', 'flow')
  assert.equal(again.status, 0, again.stdout + again.stderr)
  const { outcome, delivery, phase } = f.state()
  assert.equal(phase, 'review')
  assert.equal(f.git('-C', f.remote, 'rev-parse', delivery.pr.sha + '^{tree}'), outcome.candidate.tree)
  assert.equal(f.git('-C', f.remote, 'rev-parse', 'refs/heads/crew/flow'), delivery.pr.sha)

  const before = readFileSync(f.historyFile('flow'), 'utf8')
  const repair = f.crew('repair', 'flow')
  assert.equal(repair.status, 1)
  assert.match(repair.stderr, /workflow\.flow/)
  assert.equal(readFileSync(f.historyFile('flow'), 'utf8'), before)

  // A rejection with nowhere to return pauses. A person corrects the worktree, and
  // their content is what gets checked, reviewed and published, with no worker.
  const manual = publication.fixture(t)
  const corrected = [process.execPath, '-e', "if (require('fs').readFileSync('app.txt','utf8') !== 'corrected') process.exit(1)"]
  const paused = manual.crew('run', manual.json('task.json', {
    ...publication.task, checks: [corrected], delivery: publication.delivery,
    workflow: { ...publication.task.workflow, maxAttempts: 2, flow: flow() },
  }))
  assert.equal(manual.state().outcome.reason, 'flow-rejected', paused.stdout + paused.stderr)
  assert.equal(manual.state().delivery, undefined)
  writeFileSync(join(manual.state().workspace.cwd, 'app.txt'), 'corrected')
  const resumed = manual.crew('resume', 'flow')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  const published = manual.state()
  assert.equal(published.phase, 'review')
  assert.equal(published.workerAttempts, 1)
  assert.equal(manual.git('-C', manual.remote, 'rev-parse', published.delivery.pr.sha + '^{tree}'), published.outcome.candidate.tree)
  assert.equal(manual.git('-C', manual.remote, 'show', 'refs/heads/crew/flow:app.txt'), 'corrected')
})

// The connection error of a real review, as `codex exec --json` reports it.
const offline = 'workspace routing discovery timed out'

function failingProvider(t, failures) {
  const f = flowFixture(t)
  f.env.CREW_PROVIDER_RETRY_MS = '10'
  f.script({ work: { work: ['implemented'], codigo: ['implemented'] }, failures })
  return f
}

const reviewFlow = () => ({
  name: 'revisado',
  stages: [{ id: 'codigo', type: 'work' }, { id: 'controles', type: 'checks' }, { id: 'revision', type: 'review' }],
})

test('a provider error in a read-only turn is repeated without another worker or round of checks', t => {
  const f = failingProvider(t, { plan: [offline, null], review: [offline, null] })
  const run = f.crew('run', f.contract())
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(f.state().phase, 'review')
  assert.deepEqual(f.route(), ['plan', 'plan', 'work', 'review', 'review'])
  assert.equal(f.checksRun(), 1)
  assert.equal(f.state().workerAttempts, 1)
})

test('a refused provider request is not repeated and pauses with a redacted reason', t => {
  const f = failingProvider(t, {
    review: ['unexpected status 401 Unauthorized: connection failed for token=abcdef123456'],
  })
  assert.equal(f.crew('run', f.contract()).status, 1)
  const { phase, outcome } = f.state()
  assert.deepEqual([phase, outcome.reason], ['paused', 'provider-error'])
  assert.match(outcome.message, /401 Unauthorized.*token=\[oculto\]/)
  assert.doesNotMatch(JSON.stringify(f.events()), /abcdef123456/)
  assert.deepEqual(f.route(), ['plan', 'work', 'review'])
  // Codex words a content filter stop as a lost stream.
  const filtered = 'stream disconnected before completion: Incomplete response returned, reason: content_filter'
  assert.equal(new ProviderError('Codex', filtered).transient, false)
})

for (const { name, flow, review, changed } of [
  { name: 'on the same candidate', review: 'review', changed: false },
  { name: 'after checking a changed candidate again', review: 'review', changed: true },
  { name: 'at its flow stage', flow: reviewFlow(), review: 'revision', changed: false },
]) {
  test('a review that the provider keeps failing pauses, and resume completes it ' + name, t => {
    const f = failingProvider(t, { [review]: [offline, offline, offline, null] })
    // The last attempt is spent, so resuming can only repeat the review.
    const run = f.crew('run', f.contract(flow, flow ? {} : { workflow: { maxAttempts: 1 } }))
    assert.equal(run.status, 1, run.stdout + run.stderr)
    const paused = f.state()
    assert.deepEqual([paused.phase, paused.outcome.reason], ['paused', 'provider-error'])
    assert.match(paused.outcome.message, /discovery timed out \(3 intentos\)\. Usa crew resume flow/)
    const reviews = () => f.agents().filter(agent => agent.stage === review)
    assert.equal(reviews().length, 3)
    if (changed) writeFileSync(f.file('app.txt'), 'corrected by a person')

    const resumed = f.crew('resume', 'flow')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(f.state().phase, 'review')
    assert.equal(f.state().workerAttempts, 1)
    assert.equal(f.checksRun(), changed ? 2 : 1)
    assert.equal(reviews().length, 4)
    assert.equal(reviews()[3].app, changed ? 'corrected by a person' : 'implemented')
  })
}
