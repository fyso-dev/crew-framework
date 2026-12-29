import test from 'node:test'
import * as recovery from '../test-support/recovery.js'
const { assert, execFileSync, spawn, spawnSync, createHash, EventEmitter, once, appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync, tmpdir, delimiter, join, delay, runInNewContext, fileURLToPath, captureCandidate, continueRun, events, watchRun, cli, readReviews, withProtectedFileLock, restoreProtectedFile, restoreProtectedDirectory, fake, fixture } = recovery

for (const mutation of ['none', 'worktree', 'index']) {
  test('review recovery at the worker limit with ' + mutation + ' mutation', async t => {
    const { crew, readState, reviews, counts, interrupt, steeringFiles } = fixture(t)
    const cwd = await interrupt()
    assert.equal(readState().checkpoint.stage, 'reviewing')
    assert.equal(readState().checkpoint.attempt, 3)
    assert.equal(Object.hasOwn(readState().checkpoint, 'steering'), false)
    assert.equal(readState().checkpoint.steeringHashes.length, 3)
    assert.ok(readState().checkpoint.steeringHashes.every(hash => /^[a-f0-9]{64}$/.test(hash)))
    assert.deepEqual(counts(), [3, 3])
    assert.match(crew('status').stdout, /interrupted +reviewing · intento 3 · codex · gpt-6\.2-sol/)
    assert.match(crew('watch', 'recovery').stdout, /interrupted +reviewing · intento 3 · codex · gpt-6\.2-sol/)
    if (mutation === 'worktree') writeFileSync(join(cwd, 'app.txt'), 'stale worktree')
    if (mutation === 'index') execFileSync('git', ['add', 'app.txt'], { cwd })

    assert.equal(crew('steer', 'recovery', 'Save this for the next worker.').status, 0)
    if (mutation === 'none') writeFileSync(steeringFiles().at(-1), '{invalid JSON')
    const resumed = crew('resume', 'recovery')
    assert.deepEqual(counts(), [3, 3])
    if (mutation !== 'none') {
      assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
      assert.match(resumed.stderr, /Candidate changed during verification/)
      assert.equal(readState().phase, 'interrupted')
      assert.equal(reviews().length, 3)
      return
    }
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.equal(Object.hasOwn(readState().checkpoint, 'steeringHashes'), false)
    assert.equal(readState().workerAttempts, 3)
    assert.equal(reviews().length, 4)
    assert.equal(reviews()[3].content, 'worker 3')
    assert.doesNotMatch(reviews()[0].prompt, /Apply this format on the next attempt/)
    assert.match(reviews()[1].prompt, /Apply this format on the next attempt/)
    const watch = crew('watch', 'recovery').stdout
    const guidance = watch.split('\n').filter(line => /Keep the confirmed format|Apply this format|Save this for the next worker/.test(line))
    assert.equal(guidance.length, 4)
    assert.ok(guidance.every(line => /  steered  /.test(line)))
    assert.deepEqual(reviews()[3], reviews()[2])
    assert.deepEqual(JSON.parse(reviews()[3].prompt.split('\n').at(-2)), [
      'Keep the confirmed format.', 'Keep the confirmed format.', 'Apply this format on the next attempt.',
    ])
    assert.doesNotMatch(reviews()[3].prompt, /Save this for the next worker|Revise the draft\./)
    assert.match(crew('status').stdout, /review +reviewing · intento 3 · codex · gpt-6\.2-sol · Listo/)
    const usage = crew('usage', 'recovery').stdout
    assert.equal(usage.match(/review 3/g)?.length, 2)
    assert.match(usage, /REGISTRADO\s+50\s+10\s+5\s+—/)
  })
}

for (const mutation of ['none', 'worktree', 'index']) {
  test('automatic review recovery at the worker limit with ' + mutation + ' mutation', async t => {
    const { crew, readState, reviews, counts, interrupt } = fixture(t, 'reviewing', 3, { mode: 'auto', emptySteering: true })
    const cwd = await interrupt()
    assert.equal(readState().checkpoint.stage, 'reviewing')
    assert.equal(readState().checkpoint.attempt, 3)
    assert.equal(Object.hasOwn(readState().checkpoint, 'steering'), false)
    assert.equal(readState().checkpoint.steeringHashes.length, 0)
    assert.deepEqual(counts(), [3, 3])
    assert.match(crew('status').stdout, /interrupted +reviewing · intento 3 · codex · gpt-6\.2-sol/)
    assert.match(crew('watch', 'recovery').stdout, /interrupted +reviewing · intento 3 · codex · gpt-6\.2-sol/)
    if (mutation === 'worktree') writeFileSync(join(cwd, 'app.txt'), 'stale worktree')
    if (mutation === 'index') execFileSync('git', ['add', 'app.txt'], { cwd })

    const resumed = crew('resume', 'recovery')
    assert.deepEqual(counts(), [3, 3])
    if (mutation !== 'none') {
      assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
      assert.match(resumed.stderr, /Candidate changed during verification/)
      assert.equal(readState().phase, 'interrupted')
      assert.equal(reviews().length, 3)
      return
    }
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.equal(readState().workerAttempts, 3)
    assert.equal(reviews().length, 4)
    assert.equal(reviews()[3].content, 'worker 3')
    assert.deepEqual(reviews()[3], reviews()[2])
    assert.match(crew('status').stdout, /review +reviewing · intento 3 · codex · gpt-6\.2-sol · Listo/)
    const usage = crew('usage', 'recovery').stdout
    assert.equal(usage.match(/review 3/g)?.length, 2)
    assert.match(usage, /REGISTRADO\s+50\s+10\s+5\s+—/)
  })
}

test('review evidence rejects changed content with a matching edited checkpoint', async t => {
  const { crew, readState, reviews, counts, interrupt, statePath } = fixture(t)
  const cwd = await interrupt()
  const state = readState()
  assert.equal(state.checkpoint.stage, 'reviewing')
  assert.deepEqual(counts(), [3, 3])
  writeFileSync(join(cwd, 'app.txt'), 'unchecked content')
  const actual = captureCandidate(state.workspace)
  assert.notDeepEqual(actual.candidate, state.checkpoint.evidence.candidate)
  Object.assign(state.checkpoint.evidence, actual)
  writeFileSync(statePath, JSON.stringify(state))

  const resumed = crew('resume', 'recovery')
  assert.equal(reviews().length, 3)
  assert.deepEqual(counts(), [3, 3])
  assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
  assert.match(resumed.stderr, /controles registrados/)
})

test('review evidence restores checked paths omitted from the checkpoint', async t => {
  const { crew, readState, reviews, counts, interrupt, statePath } = fixture(t)
  await interrupt()
  const state = readState()
  assert.equal(state.checkpoint.stage, 'reviewing')
  assert.deepEqual(state.checkpoint.evidence.files, ['app.txt'])
  state.checkpoint.evidence.files = []
  writeFileSync(statePath, JSON.stringify(state))

  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [3, 3])
  assert.equal(reviews().length, 4)
  assert.deepEqual(JSON.parse(reviews()[3].prompt.split('\n').at(-1)).changedFiles, ['app.txt'])
})

for (const maxAttempts of [3, 4]) {
  test('legacy review recovery requires a fresh verified attempt with budget ' + maxAttempts, async t => {
    const { crew, readState, reviews, counts, interrupt, statePath } = fixture(t, 'reviewing', maxAttempts)
    await interrupt()
    const journal = join(statePath, '..', '..', 'recovery.jsonl')
    const history = readFileSync(journal, 'utf8').trimEnd().split('\n').map(JSON.parse)
    const launch = history.findLast(event => event.type === 'attempt' && event.stage === 'executing')
    assert.ok(launch.steering)
    delete launch.steering
    writeFileSync(journal, history.map(event => JSON.stringify(event)).join('\n') + '\n')

    const resumed = crew('resume', 'recovery')
    if (maxAttempts === 3) {
      assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
      assert.match(resumed.stderr, /indicaciones del operador.*workflow\.maxAttempts/)
      assert.deepEqual(counts(), [3, 3])
      assert.equal(reviews().length, 3)
    } else {
      assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
      assert.equal(readState().phase, 'review')
      assert.deepEqual(counts(), [4, 4])
      assert.equal(reviews().length, 4)
      assert.equal(reviews()[3].content, 'worker 4')
    }
  })
}

for (const stage of ['executing', 'verifying']) {
  test('resume pauses after restored out-of-scope writes during ' + stage, async t => {
    const { crew, readState, reviews, counts, interrupt, statePath } = fixture(t, stage)
    const cwd = await interrupt()
    assert.equal(readState().checkpoint.stage, stage)
    assert.equal(readFileSync(join(cwd, 'protected.txt'), 'utf8'), 'baseline')
    assert.deepEqual(counts(), [1, stage === 'executing' ? 0 : 1])
    if (stage === 'verifying') {
      const legacy = readState()
      delete legacy.checkpoint.scopeAncestors
      writeFileSync(statePath, JSON.stringify(legacy))
    }
    const before = counts()
    const refused = crew('resume', 'recovery')
    assert.equal(refused.status, 1, refused.stdout + refused.stderr)
    assert.equal(readState().phase, 'paused')
    assert.equal(readState().outcome.reason, 'scope')
    assert.deepEqual(counts(), before)
    assert.equal(reviews().length, 0)

    writeFileSync(join(cwd, 'app.txt'), 'operator correction')
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.deepEqual(counts(), [2, before[1] + 1])
    assert.equal(reviews().length, 1)
  })
}

for (const stage of ['executing', 'verifying', 'verifying-clean']) {
  test('resume checks protected metadata after operator pause during ' + stage, async t => {
    const { crew, readState, reviews, counts, interrupt } = fixture(t, stage, 2)
    await interrupt({ pause: true })
    const paused = readState()
    const clean = stage === 'verifying-clean'
    const before = [1, stage === 'executing' ? 0 : 1]
    assert.equal(paused.phase, 'paused')
    assert.equal(paused.outcome.reason, 'operator')
    assert.equal(paused.checkpoint.stage, clean ? 'verifying' : stage)
    assert.ok(paused.checkpoint.scopeBaseline)
    assert.equal(paused.workerAttempts, 1)
    assert.deepEqual(counts(), before)
    assert.equal(reviews().length, 0)

    if (!clean) {
      const refused = crew('resume', 'recovery')
      assert.equal(refused.status, 1, refused.stdout + refused.stderr)
      const stopped = readState()
      assert.equal(stopped.phase, 'paused')
      assert.equal(stopped.outcome.reason, 'scope')
      assert.equal(stopped.checkpoint.scopeBaseline, undefined)
      assert.equal(stopped.checkpoint.scopeAncestors, undefined)
      assert.equal(stopped.workerAttempts, paused.workerAttempts)
      assert.deepEqual(counts(), before)
      assert.equal(reviews().length, 0)
    }

    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.equal(readState().workerAttempts, 2)
    assert.deepEqual(counts(), [2, before[1] + (clean ? 2 : 1)])
    assert.equal(reviews().length, 1)
  })
}

for (const stage of ['executing', 'verifying']) {
  test('resume detects a restored protected directory during ' + stage, async t => {
    const { crew, readState, reviews, counts, interrupt } = fixture(t, stage + '-directory')
    const cwd = await interrupt()
    const checkpoint = readState().checkpoint
    assert.equal(checkpoint.stage, stage)
    assert.deepEqual(checkpoint.scopeAncestors.map(([path]) => path), ['', 'shared'])
    if (stage === 'verifying') {
      assert.equal(checkpoint.scopeAncestors[1][1].mtime, '4102444801000000000')
    }
    const checks = stage === 'executing' ? 0 : 1
    assert.deepEqual(counts(), [1, checks])

    const refused = crew('resume', 'recovery')
    assert.equal(refused.status, 1, refused.stdout + refused.stderr)
    const paused = readState()
    assert.equal(paused.phase, 'paused')
    assert.equal(paused.outcome.reason, 'scope')
    assert.equal(paused.workerAttempts, 1)
    assert.equal(paused.checkpoint.scopeBaseline, undefined)
    assert.equal(paused.checkpoint.scopeAncestors, undefined)
    assert.deepEqual(counts(), [1, checks])
    assert.equal(reviews().length, 0)

    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.deepEqual(counts(), [2, checks + 1])
    assert.equal(readFileSync(join(cwd, 'shared', 'new.txt'), 'utf8'), 'allowed')
    assert.equal(readFileSync(join(cwd, 'shared', 'build.tmp'), 'utf8'), 'ignored')
    assert.equal(reviews().length, 1)
  })
}

test('a fresh resume accepts steering saved while it observes a paused run', async t => {
  const { interrupt, resumeWithConcurrentSteering, readState, counts, attempts, workers, statePath } = fixture(t, 'verifying-clean')
  const instruction = 'Apply the operator instruction.'
  await interrupt({ pause: true })
  assert.deepEqual(counts(), [1, 1])

  const resumed = resumeWithConcurrentSteering(instruction)
  assert.deepEqual(await once(resumed, 'close'), [0, null], resumed.diagnostics)
  assert.equal(readState().phase, 'review')
  assert.deepEqual(counts(), [2, 3])
  assert.ok(workers()[1].prompt.includes(instruction))
  const dispatches = attempts()
  assert.deepEqual(dispatches.map(row => row.attempt), [1, 2])
  const runRoot = join(statePath, '..')
  const steeringNames = readdirSync(runRoot).filter(name => /^steer-.*\.json$/.test(name))
  assert.equal(steeringNames.length, 1)
  const steeringHashes = steeringNames.map(name => createHash('sha256')
    .update(JSON.stringify([name, instruction])).digest('hex'))
  const steering = { steeringNames, steeringHashes }
  assert.deepEqual(dispatches[1].steering, steering)
  const receipts = readdirSync(runRoot).filter(name => /^worker-.*\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(runRoot, name), 'utf8')))
    .filter(receipt => receipt.attempt === 2)
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].status, 'dispatched')
  assert.deepEqual(receipts[0].steering, steering)
  assert.ok(!JSON.stringify(receipts[0]).includes(instruction))
})

for (const type of ['review', 'failed']) {
  test('legacy watch stops at ' + type + ' before a later phase event', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'crew-legacy-watch-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const log = continueRun(directory, 'legacy', { display: false })
    log({ type, files: [] })
    log({ type: 'attempt', attempt: 2 })
    log({ type: 'paused', message: 'Trailing phase' })
    const lines = []
    t.mock.method(console, 'log', line => lines.push(line))
    await watchRun(directory, 'legacy')
    assert.equal(lines.length, 1)
    assert.ok(lines[0].includes(type))
  })
}

for (const tail of ['complete', 'invalid']) {
  test('recovery seals an unterminated ' + tail + ' attempt record', async t => {
    const { crew, interrupt, statePath, readState, counts } = fixture(t, 'dispatched', 1)
    await interrupt()
    const directory = join(statePath, '..', '..')
    const record = JSON.stringify({
      time: new Date().toISOString(), id: 'recovery', type: 'attempt', stage: 'executing',
      attempt: 1, provider: 'codex', model: 'gpt-6-luna',
    })
    appendFileSync(join(directory, 'recovery.jsonl'), tail === 'complete' ? record : record.slice(0, -1))
    const attempts = () => events(directory, 'recovery').filter(row => row.type === 'attempt')
    assert.deepEqual(attempts(), [])
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.match(resumed.stderr, /workflow\.maxAttempts/)
    assert.equal(readState().workerAttempts, 1)
    assert.deepEqual(counts(), [1, 0])
    assert.deepEqual(attempts().map(row => row.attempt), [1])
  })
}

