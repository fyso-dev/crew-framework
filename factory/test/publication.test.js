import { assert, createHash, dirname, existsSync, fixture, join, mkdirSync, once, readFileSync, renameSync, rmSync, spawn, spawnSync, task, delivery, delay, test, writeFileSync, resolveTask } from '../test-support/publication.js'

test('delivery is opt-in and validates the trusted workflow target', () => {
  const { workflow, ...local } = task
  assert.throws(() => resolveTask({ ...local, delivery }), /requires a workflow/)
  assert.throws(() => resolveTask({ ...task, delivery: { ...delivery, base: 'crew/flow' } }), /base must differ/)
  assert.throws(() => resolveTask({ ...task, delivery: null }), /Invalid delivery/)
  assert.deepEqual(resolveTask({ ...task, delivery }).delivery, delivery)
  assert.equal(resolveTask(task).delivery, undefined)
})

for (const scenario of ['original', 'missing', 'edited checks', 'edited delivery', 'different base', 'local only', 'recorded plan']) {
  test('startup recovery with ' + scenario + ' delivery evidence', t => {
    const f = fixture(t)
    f.interruptStartup(f.json('task.json', scenario === 'local only' ? task : { ...task, delivery }))
    const file = f.stateFile(task.id)
    const evidence = join(dirname(file), 'initial-plan.json')
    const state = f.state()
    if (scenario === 'missing') rmSync(evidence, { force: true })
    if (scenario === 'edited checks') state.task.checks.push([process.execPath, '-e', ''])
    if (scenario === 'edited delivery') state.task.delivery.title = 'Edited title'
    if (scenario === 'different base') {
      f.git('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Different base')
      state.workspace.base = f.git('rev-parse', 'HEAD')
    }
    if (scenario === 'local only') state.task.delivery = delivery
    const history = f.historyFile(task.id)
    const recordedPlan = {
      time: new Date().toISOString(), type: 'plan', id: task.id,
      title: task.title, files: task.files, checks: task.checks, workflow: resolveTask(task).workflow,
    }
    if (scenario === 'recorded plan') writeFileSync(history, JSON.stringify(recordedPlan) + '\n')
    if (scenario !== 'original') writeFileSync(file, JSON.stringify(state))
    const result = f.crew('resume', task.id)
    if (scenario === 'original') {
      assert.equal(result.status, 0, result.stdout + result.stderr)
      assert.equal(f.state().delivery.pr.number, 1)
      f.mark('view-only')
      const refresh = f.crew('publish', task.id)
      assert.equal(refresh.status, 0, refresh.stdout + refresh.stderr)
      assert.equal(f.read('pushes'), 'push\n')
    } else {
      assert.equal(result.status, 1, result.stdout + result.stderr)
      if (['missing', 'local only'].includes(scenario)) {
        assert.match(result.stderr, /workflow original/)
      } else {
        assert.match(result.stdout, /original task delivery authorization/)
      }
      assert.equal(f.exists('github-calls'), false)
      assert.equal(f.exists('pushes'), false)
    }
    const plans = readFileSync(history, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(event => event.type === 'plan')
    assert.equal(plans.length, 1)
    assert.deepEqual(plans[0].delivery, scenario === 'original' ? delivery : undefined)
    if (scenario === 'recorded plan') assert.deepEqual(plans[0], recordedPlan)
  })
}

test('startup recovery rejects supervised workflow mode drift before launching the planner', t => {
  const f = fixture(t)
  const workflow = { ...task.workflow, mode: 'supervised' }
  f.interruptStartup(f.json('task.json', { ...task, delivery, workflow }))
  const state = f.state()
  state.task.workflow.mode = 'auto'
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))

  const result = f.crew('resume', task.id)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /workflow original/)
  assert.equal(f.state().workspaceReady, false)
  assert.equal(f.exists('github-calls'), false)
  assert.equal(f.exists('pushes'), false)
})

for (const [mode, legacy] of [['supervised', false], ['auto', false], ['supervised', true]]) {
  test('startup recovery preserves the ' + (legacy ? 'legacy' : 'original') + ' local workflow mode ' + mode, t => {
    const f = fixture(t)
    f.interruptStartup(f.json('task.json', { ...task, workflow: { ...task.workflow, mode } }))
    if (legacy) rmSync(join(dirname(f.stateFile(task.id)), 'initial-plan.json'), { force: true })
    const result = f.crew('resume', task.id)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(f.state().phase, mode === 'supervised' ? 'awaiting-approval' : 'review')
    assert.equal(f.exists('github-calls'), false)
  })
}

test('startup recovery blocks a legacy supervised run with its workflow removed', t => {
  const f = fixture(t)
  f.interruptStartup(f.json('task.json', { ...task, workflow: { ...task.workflow, mode: 'supervised' } }))
  const file = f.stateFile(task.id)
  rmSync(join(dirname(file), 'initial-plan.json'))
  const state = f.state()
  delete state.task.workflow
  writeFileSync(file, JSON.stringify(state))

  for (let attempt = 0; attempt < 2; attempt++) {
    const result = f.crew('resume', task.id)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /workflow original/)
  }
  assert.equal(f.state().workspaceReady, false)
  assert.equal(f.exists('trace'), false)
})

test('startup recovery rejects supervised-to-auto drift in a local workflow', t => {
  const f = fixture(t)
  f.interruptStartup(f.json('task.json', { ...task, workflow: { ...task.workflow, mode: 'supervised' } }))
  const state = f.state()
  state.task.workflow.mode = 'auto'
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))

  const result = f.crew('resume', task.id)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /workflow original/)
  assert.equal(f.state().workspaceReady, false)
})

test('approving a supervised delivery automatically publishes its reviewed candidate', t => {
  const f = fixture(t)
  const contract = f.json('task.json', { ...task, delivery, workflow: { ...task.workflow, mode: 'supervised' } })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(f.state().phase, 'awaiting-approval')
  assert.equal(f.exists('github-calls'), false)
  const approved = f.crew('approve', task.id)
  assert.equal(approved.status, 0, approved.stdout + approved.stderr)
  assert.equal(f.state().lastReview.verdict, 'approved')
  assert.equal(f.state().delivery.pr.number, 1)
  assert.equal(f.read('pushes'), 'push\n')
})

for (const command of ['status', 'watch']) {
  test(command + ' refreshes changed CI for the recorded PR independently', t => {
    const f = fixture(t)
    const run = f.crew('run', f.json('task.json', { ...task, delivery }))
    assert.equal(run.status, 0, run.stdout + run.stderr)
    const state = f.state()
    assert.equal(state.publication.ci, 'pending')
    state.publicationCheckedAt = 0
    writeFileSync(f.stateFile(task.id), JSON.stringify(state))
    f.mark('passed')
    f.mark('view-only')
    const result = command === 'watch' ? f.crew(command, task.id) : f.crew(command)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /ready.*CI: passed/)
    assert.equal(f.state().publication.ci, 'passed')
    assert.equal(f.read('pushes'), 'push\n')
  })
}

test('automatic publication follows review, watch waits for CI, and publish only refreshes the recorded PR', async t => {
  const f = fixture(t)
  const result = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const state = f.state()
  assert.equal(state.outcome.type, 'review')
  assert.equal(state.lastReview.verdict, 'approved')
  assert.deepEqual(state.outcome.candidate, state.lastReview.candidate)
  assert.equal(state.publication.status, 'pending')
  assert.match(f.crew('status').stdout, /pending.*CI: pending.*https:\/\/github.com\/owner\/repo\/pull\/1/)
  const child = f.start('watch', task.id)
  t.after(() => child.kill())
  const closed = once(child, 'close', { signal: AbortSignal.timeout(45_000) })
  closed.catch(() => {})
  let output = ''
  child.stdout.setEncoding('utf8').on('data', data => { output += data })
  for (let i = 0; i < 100 && !output.includes('CI: pending'); i++) await delay(50)
  assert.match(output, /review.*Listo para revisar/)
  assert.match(output, /CI: pending/)
  assert.equal(child.exitCode, null)
  f.mark('passed')
  f.mark('view-only')
  const agents = f.read('trace')
  const published = f.crew('publish', task.id)
  assert.equal(published.status, 0, published.stderr)
  assert.match(published.stdout, /ready.*CI: passed/)
  assert.deepEqual(await closed, [0, null])
  assert.match(output, /ready.*CI: passed/)
  assert.equal(f.read('pushes'), 'push\n')
  assert.equal(f.read('trace'), agents)
  assert.deepEqual(f.state().outcome, state.outcome)
  const summary = f.crew('usage', task.id, '--summary')
  assert.equal(summary.status, 0, summary.stdout + summary.stderr)
  assert.match(summary.stdout, /^PROVEEDOR +MODELO\b/m)
  const detail = f.crew('usage', task.id)
  assert.equal(detail.status, 0, detail.stdout + detail.stderr)
  assert.match(detail.stdout, /^REGISTRADO\b/m)
})

test('publish recovers an interrupted delivery without a second push or new agent work', t => {
  const f = fixture(t)
  f.mark('fail-post')
  const run = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(run.status, 1, run.stdout + run.stderr)
  const state = f.state()
  assert.equal(state.phase, 'review')
  assert.equal(state.publication.stage, 'failed')
  assert.ok(state.delivery.sha)
  assert.equal(existsSync(f.pr), false)
  // Recreate the durable state left by an exit between push and PR creation.
  state.publication = { ...state.publication, stage: 'publishing', status: 'pending' }
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))
  assert.match(f.crew('status').stdout, /Publicación interrumpida/)
  const agents = f.read('trace')
  f.unmark('fail-post')
  const result = f.crew('publish', task.id)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(f.state().delivery.pr.sha, state.delivery.sha)
  assert.deepEqual(f.state().outcome, state.outcome)
  assert.equal(f.read('pushes'), 'push\n')
  assert.equal(f.read('trace'), agents)
})

for (const [output, reason] of [
  ['', /Delivery check failed/],
  ['npm error code E401', /El control 1 .*E401.*crew publish flow/],
]) test('a failed publication check leaves the approved review intact and prevents remote writes: ' + reason, t => {
  const f = fixture(t)
  const marker = f.json('check-count', 0)
  const check = [process.execPath, '-e', `
    const fs = require('node:fs')
    const count = JSON.parse(fs.readFileSync(process.argv[1]))
    fs.writeFileSync(process.argv[1], JSON.stringify(count + 1))
    if (count) console.error(process.argv[2])
    process.exit(count ? 1 : 0)
  `, marker, output]
  const run = f.crew('run', f.json('task.json', { ...task, delivery, checks: [check] }))
  assert.equal(run.status, 1, run.stdout + run.stderr)
  const state = f.state()
  assert.equal(state.outcome.type, 'review')
  assert.equal(state.lastReview.verdict, 'approved')
  assert.equal(state.publication.status, 'blocked')
  assert.match(state.publication.reason, reason)
  assert.equal(state.delivery, undefined)
  assert.equal(existsSync(f.pr), false)
  assert.throws(() => f.read('pushes'), { code: 'ENOENT' })
})

test('checks repeated after an environment failure still authorize publication', t => {
  const f = fixture(t)
  const fixed = f.json('fixed.json', false)
  const environment = [process.execPath, '-e', `
    if (!JSON.parse(require('fs').readFileSync(process.argv[1]))) {
      console.error('npm error code ECONNRESET')
      process.exit(1)
    }
  `, fixed]
  // The only attempt is already used, so resume cannot depend on the worker budget.
  const run = f.crew('run', f.json('task.json', {
    ...task, delivery, checks: [...task.checks, environment], workflow: { ...task.workflow, maxAttempts: 1 },
  }))
  assert.equal(run.status, 1, run.stdout + run.stderr)
  assert.equal(f.state().outcome.reason, 'check-environment')
  f.json('fixed.json', true)
  const resumed = f.crew('resume', task.id)
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.equal(existsSync(f.pr), true)
  assert.equal(f.read('trace'), 'agent\n'.repeat(3))
})

for (const failSecond of [false, true]) {
  test('publication requires both original checks to pass again' +
    (failSecond ? ' and keeps initial approval if the second fails' : ''), t => {
    const f = fixture(t)
    const trace = f.json('checks.json', [])
    const checks = ['first', 'second'].map(name => [process.execPath, '-e', `
      const fs = require('node:fs')
      const [file, name, fail] = process.argv.slice(1)
      const calls = JSON.parse(fs.readFileSync(file))
      const recheck = calls.includes(name)
      calls.push(name)
      fs.writeFileSync(file, JSON.stringify(calls))
      if (recheck && fail === 'true') process.exit(1)
    `, trace, name, String(failSecond && name === 'second')])
    const run = f.crew('run', f.json('task.json', { ...task, delivery, checks }))
    assert.equal(run.status, failSecond ? 1 : 0, run.stdout + run.stderr)
    assert.deepEqual(JSON.parse(f.read('checks.json')), ['first', 'second', 'first', 'second'])

    const state = f.state()
    assert.equal(state.outcome.type, 'review')
    assert.equal(state.lastReview.verdict, 'approved')
    const events = readFileSync(f.historyFile(task.id), 'utf8').trimEnd().split('\n').map(JSON.parse)
    const verdictIndex = events.findIndex(event => event.type === 'review-verdict')
    const verdict = events[verdictIndex]
    assert.equal(verdict?.verdict, 'approved')
    assert.deepEqual(verdict.candidate, state.outcome.candidate)
    assert.deepEqual(state.lastReview.candidate, verdict.candidate)
    const initialChecks = events.slice(0, verdictIndex).filter(event => event.type === 'checked')
    assert.deepEqual(initialChecks.map(event => event.command), checks)
    for (const event of initialChecks) assert.deepEqual(event.candidate, verdict.candidate)
    assert.equal(events.slice(0, verdictIndex).some(event => event.type === 'delivery-check-passed'), false)
    assert.deepEqual(events.filter(event => event.type === 'delivery-check-passed').map(event => event.check),
      failSecond ? [1] : [1, 2])

    if (failSecond) {
      assert.equal(state.publication.status, 'blocked')
      assert.match(state.publication.reason, /Delivery check failed/)
      assert.equal(state.delivery, undefined)
      assert.equal(f.exists('pushes'), false)
      assert.equal(existsSync(f.pr), false)
    } else {
      assert.equal(f.read('pushes'), 'push\n')
      assert.equal(state.delivery.pr.number, 1)
      assert.equal(existsSync(f.pr), true)
    }
  })
}

for (const legacy of [false, true]) {
  test('publication worktree rejects a moved checkout using the ' + (legacy ? 'journal' : 'receipt'), t => {
    const f = fixture(t)
    const marker = f.json('check-count', 0)
    const check = [process.execPath, '-e', `
      const fs = require('node:fs')
      const count = JSON.parse(fs.readFileSync(process.argv[1]))
      fs.writeFileSync(process.argv[1], JSON.stringify(count + 1))
      process.exit(count === 1 ? 1 : 0)
    `, marker]
    const run = f.crew('run', f.json('task.json', { ...task, delivery, checks: [check] }))
    assert.equal(run.status, 1, run.stdout + run.stderr)
    const state = f.state()
    assert.equal(state.lastReview.verdict, 'approved')
    assert.match(state.publication.reason, /Delivery check failed/)
    assert.equal(f.read('check-count'), '2')

    const file = f.stateFile(task.id)
    if (legacy) rmSync(join(dirname(file), 'initial-plan.json'))
    const moved = state.workspace.cwd + '-moved'
    f.git('worktree', 'move', state.workspace.cwd, moved)
    state.workspace.cwd = moved
    state.outcome.cwd = moved
    writeFileSync(file, JSON.stringify(state))

    const result = f.crew('publish', task.id)
    assert.equal(f.read('check-count'), '2')
    assert.equal(f.exists('pushes'), false)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout + result.stderr, /worktree original/)
  })
}
