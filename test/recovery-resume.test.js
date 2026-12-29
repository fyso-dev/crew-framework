import test from 'node:test'
import * as recovery from '../test-support/recovery.js'
const { assert, execFileSync, spawn, spawnSync, createHash, EventEmitter, once, appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync, tmpdir, delimiter, join, delay, runInNewContext, fileURLToPath, captureCandidate, continueRun, events, watchRun, cli, readReviews, withProtectedFileLock, restoreProtectedFile, restoreProtectedDirectory, fake, fixture } = recovery

test('resume pauses after the interrupted worktree root is renamed and restored', async t => {
  const { crew, readState, counts, interrupt } = fixture(t, 'verifying-clean')
  const cwd = await interrupt()
  await delay(1001 - Date.now() % 1000)
  const moved = cwd + '-moved'
  renameSync(cwd, moved)
  renameSync(moved, cwd)

  const refused = crew('resume', 'recovery')
  assert.equal(refused.status, 1, refused.stdout + refused.stderr)
  const paused = readState()
  assert.equal(paused.phase, 'paused')
  assert.equal(paused.outcome.reason, 'scope')
  assert.equal(paused.workerAttempts, 1)
  assert.deepEqual(counts(), [1, 1])

  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.equal(readState().phase, 'review')
  assert.deepEqual(counts(), [2, 3])
})

test('concurrent resumes dispatch the reserved first and final attempt exactly once', async t => {
  const { interruptBeforeDispatch, concurrentResumes, readState, counts, attempts } = fixture(t, 'prepared', 1)
  await interruptBeforeDispatch()
  assert.deepEqual(counts(), [0, 0])
  assert.deepEqual((await concurrentResumes()).sort(), [0, 1])
  assert.deepEqual(counts(), [1, 1])
  assert.equal(readState().workerAttempts, 1)
  assert.deepEqual(attempts().map(row => row.attempt), [1])
})

for (const [name, overlap] of [
  ['an overlapping standalone resume cannot launch again after the owner pauses', {}],
  ['a resume that first reads already paused rejects overlap through owner release', { alreadyPaused: true }],
  ['a resume rejects an already paused owner that releases before the socket probe', { alreadyPaused: true, releaseBeforeProbe: true }],
  ['a resume rejects an already paused owner that releases before the claim listing', { alreadyPaused: true, releaseBeforeListing: true }],
  ['a resume rejects overlap when an unadmitted owner pauses during observation', { alreadyPaused: true, admittingOwner: true }],
]) {
  test(name, async t => {
    const { crew, interrupt, overlappingResume, readState, counts, attempts } = fixture(t, 'verifying-clean')
    await interrupt({ pause: true })
    assert.deepEqual(counts(), [1, 1])

    await overlappingResume(overlap)
    assert.equal(readState().phase, 'paused')
    assert.deepEqual(counts(), [2, 1])
    assert.deepEqual(attempts().map(row => row.attempt), [1, 2])

    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.deepEqual(counts(), [3, 3])
    assert.deepEqual(attempts().map(row => row.attempt), [1, 2, 3])
  })
}

for (const [name, overlap] of [
  ['with status first false', { statusFirst: false }],
  ['with status first true', { statusFirst: true }],
  ['before owner admission with a lower status claim UUID', { passiveClaimOrder: 'lower' }],
  ['before owner admission with a higher status claim UUID', { passiveClaimOrder: 'higher' }],
]) {
  test('a standalone resume survives overlapping passive status recovery of the same attempt ' + name, async t => {
    const { interrupt, overlappingResume, readState, counts, attempts } = fixture(t, 'verifying-clean')
    await interrupt()
    assert.deepEqual(counts(), [1, 1])

    await overlappingResume({ passiveRecovery: true, ...overlap })
    assert.equal(readState().phase, 'review')
    assert.deepEqual(counts(), [2, 3])
    assert.deepEqual(attempts().map(row => row.attempt), [1, 2])
  })
}

for (const passiveRecovery of [false, true]) {
  test('an overlapping standalone resume rejects a killed owner with passive recovery ' + passiveRecovery, async t => {
    const { crew, interrupt, overlappingResume, readState, counts, attempts } = fixture(t, 'verifying-clean')
    await interrupt({ pause: true })
    assert.deepEqual(counts(), [1, 1])

    await overlappingResume({ crash: true, passiveRecovery })
    assert.equal(readState().phase, passiveRecovery ? 'interrupted' : 'active')
    assert.deepEqual(counts(), [2, 1])

    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.deepEqual(counts(), [3, 3])
    assert.deepEqual(attempts().map(row => row.attempt), [1, 2, 3])
  })
}

for (const [stage, feedback] of [
  ['check-retry', /Check 1 in the task brief.*exited with code 7/],
  ['review-retry', /Revise the draft\./],
]) {
  test('an unstarted final attempt retains feedback from ' + stage, async t => {
    const { crew, interruptBeforeDispatch, readState, statePath, counts, workers, attempts } = fixture(t, stage, 2)
    await interruptBeforeDispatch()
    assert.deepEqual(counts(), [1, 1])
    assert.equal(readState().workerAttempts, 1)
    assert.deepEqual(attempts().map(row => row.attempt), [1])
    const usageBefore = crew('usage', 'recovery')
    assert.equal(usageBefore.status, 0, usageBefore.stderr)
    assert.match(usageBefore.stdout, stage === 'check-retry'
      ? /impl\. 1\s+codex\/gpt-6-luna\s+—\s+—\s+—\s+—\s+check\n/
      : /review 1\s+codex\/gpt-6\.2-sol\s+10\s+2\s+1\s+—\s+changes-requested\n/)
    const status = crew('status')
    assert.equal(status.status, 0, status.stderr)
    const usageAfter = crew('usage', 'recovery')
    assert.equal(usageAfter.status, 0, usageAfter.stderr)
    assert.equal(usageAfter.stdout, usageBefore.stdout)
    assert.deepEqual(events(join(statePath, '..', '..'), 'recovery').slice(-2).map(row => [row.type, row.attempt]),
      [['worker-preparing', 2], ['interrupted', 2]])
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.deepEqual(counts(), [2, 2])
    assert.match(workers()[1].prompt, feedback)
    assert.deepEqual(attempts().map(row => row.attempt), [1, 2])
  })
}

test('editing a paused check retry during Claude auth requires another resume', async t => {
  const { pauseDuringAuth, crew, counts, readState } = fixture(t, 'paused-check-retry', 2)
  const cwd = await pauseDuringAuth()
  assert.equal(readState().phase, 'paused')
  assert.equal(readState().pendingCheckRepair.feedback.exitCode, 7)
  writeFileSync(join(cwd, 'app.txt'), 'edited while paused')

  const changed = crew('resume', 'recovery')
  assert.equal(changed.status, 1, changed.stdout + changed.stderr)
  assert.equal(readState().phase, 'paused')
  assert.equal(readState().outcome.reason, 'candidate-changed')
  assert.equal(readState().pendingCheckRepair, undefined)
  assert.deepEqual(counts(), [1, 1])

  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [2, 2])
})

test('an overlapping resume cannot bypass a candidate-changed pause in the same attempt', async t => {
  const { pauseDuringAuth, crew, overlappingResume, counts, readState } = fixture(t, 'paused-check-retry', 2)
  const cwd = await pauseDuringAuth()
  assert.equal(readState().phase, 'paused')
  assert.equal(readState().pendingCheckRepair.feedback.exitCode, 7)
  writeFileSync(join(cwd, 'app.txt'), 'edited while paused')

  await overlappingResume({ changedCandidate: true })
  assert.equal(readState().phase, 'paused')
  assert.equal(readState().outcome.reason, 'candidate-changed')
  assert.deepEqual(counts(), [1, 1])

  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [2, 2])
})

for (const removeOwnerClaim of [false, true]) {
  const suffix = removeOwnerClaim ? ' after the claim disappears' : ''
  test('resume rejects a late admitted owner killed before advancing the attempt' + suffix, async t => {
    const { crew, interrupt, overlappingResume, readState, counts, attempts } = fixture(t, 'verifying-clean')
    await interrupt()
    assert.deepEqual(counts(), [1, 1])

    await overlappingResume({ lateOwner: true, removeOwnerClaim })
    assert.equal(readState().phase, 'interrupted')
    assert.deepEqual(counts(), [1, 1])
    assert.deepEqual(attempts().map(row => row.attempt), [1])

    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.deepEqual(counts(), [2, 3])
    assert.deepEqual(attempts().map(row => row.attempt), [1, 2])
  })
}
