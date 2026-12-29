import test from 'node:test'
import * as recovery from '../test-support/recovery.js'
const { assert, execFileSync, spawn, spawnSync, createHash, EventEmitter, once, appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync, tmpdir, delimiter, join, delay, runInNewContext, fileURLToPath, captureCandidate, continueRun, events, watchRun, cli, readReviews, withProtectedFileLock, restoreProtectedFile, restoreProtectedDirectory, fake, fixture } = recovery

test('a dispatched final attempt is consumed even before the supervisor acknowledges it', async t => {
  const { crew, interrupt, readState, counts, attempts } = fixture(t, 'dispatched', 1)
  await interrupt()
  assert.deepEqual(attempts(), [])
  assert.deepEqual(counts(), [1, 0])
  for (let retry = 0; retry < 2; retry++) {
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.match(resumed.stderr, /workflow\.maxAttempts/)
    assert.equal(readState().workerAttempts, 1)
    assert.deepEqual(counts(), [1, 0])
    assert.deepEqual(attempts().map(row => row.attempt), [1])
  }
})

test('recovery preserves invalid launch steering from a dispatched receipt', async t => {
  const { crew, interrupt, readState, statePath, attempts } = fixture(t, 'dispatched', 1)
  await interrupt()
  assert.deepEqual(attempts(), [])
  const receipt = join(statePath, '..', 'worker-' + readState().checkpoint.reservation + '.json')
  const record = JSON.parse(readFileSync(receipt, 'utf8'))
  assert.equal(record.status, 'dispatched')
  writeFileSync(receipt, JSON.stringify({ ...record, steering: null }))

  const status = crew('status')
  assert.equal(status.status, 0, status.stdout + status.stderr)
  const [attempt] = attempts()
  assert.equal(attempt?.steering, null)
})

test('guard interruption after writing the reservation and before spawn preserves the final attempt', async t => {
  const { crew, interruptBeforeDispatch, readState, counts, attempts } = fixture(t, 'guard-before-spawn', 1)
  await interruptBeforeDispatch()
  assert.deepEqual(counts(), [0, 0])
  const status = crew('status')
  assert.equal(status.status, 0, status.stderr)
  assert.equal(readState().workerAttempts ?? 0, 0)
  assert.deepEqual(attempts(), [])
  const usage = crew('usage', 'recovery')
  assert.equal(usage.status, 0, usage.stderr)
  assert.doesNotMatch(usage.stdout, /impl\. 1/)
  const summary = crew('usage', 'recovery', '--summary')
  assert.equal(summary.status, 0, summary.stderr)
  assert.doesNotMatch(summary.stdout, /luna/)

  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [1, 1])
  assert.equal(readState().workerAttempts, 1)
  assert.deepEqual(attempts().map(row => row.attempt), [1])
})

test('losing only the guard before authorization waits for explicit resume', async t => {
  const { crew, interruptBeforeDispatch, readState, counts, attempts } = fixture(t, 'guard-only', 1)
  await interruptBeforeDispatch()
  const state = readState()
  assert.equal(state.phase, 'paused')
  assert.equal(state.outcome.reason, 'worker-launch-interrupted')
  assert.match(state.outcome.message, /crew resume recovery/)
  assert.equal(state.attempt, 1)
  assert.equal(state.workerAttempts ?? 0, 0)
  assert.deepEqual(counts(), [0, 0])
  assert.deepEqual(attempts(), [])

  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [1, 1])
  assert.equal(readState().workerAttempts, 1)
  assert.deepEqual(attempts().map(row => row.attempt), [1])
})

test('launcher startup rejection preserves the attempt for explicit resume', t => {
  const { run, crew, readState, counts, attempts } = fixture(t, 'launcher-rejected', 1)
  assert.equal(run().status, 1)
  assert.equal(readState().phase, 'paused')
  assert.equal(readState().outcome.reason, 'worker-launch-interrupted')
  assert.equal(readState().workerAttempts ?? 0, 0)
  assert.deepEqual(counts(), [0, 0])
  assert.deepEqual(attempts(), [])

  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [1, 1])
  assert.deepEqual(attempts().map(row => row.attempt), [1])
})

test('the launcher requires connected parent IPC and only cleans up its own group', () => {
  const source = readFileSync(new URL('../src/process-guard.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '')
  function launch(parentArg, {
    connected = true, ppid = 42, send = true, pid = 43, ownGroup = pid, observedParent = ppid,
    mode = '--launch',
    parentCommand = '/node /crew/process-guard.js /tmp/crew-group-ABC123/socket',
    socketProof = '11111111-1111-4111-8111-111111111111',
    handoff = { supervisor: 20, guard: 42, proof: socketProof },
  } = {}) {
    const handlers = new Map()
    const signals = []
    const messages = []
    const process = {
      argv: ['/node', '/crew/process-guard.js', mode, parentArg],
      execPath: '/node', pid, connected, ppid,
      send: send ? message => messages.push(message) : undefined,
      disconnect() { this.connected = false },
      on: (event, handler) => handlers.set(event, handler),
      once: (event, handler) => handlers.set(event, handler),
      kill: (...args) => signals.push(args),
    }
    const execFileSync = (command, args) => {
      assert.equal(command, '/bin/ps')
      if (args.includes('pid=,ppid=,pgid=,command=')) {
        return `42 20 42 ${parentCommand}\n`
      }
      assert.deepEqual(Array.from(args), ['-o', 'pid=,ppid=,pgid=', '-p', String(pid)])
      return `${pid} ${observedParent} ${ownGroup}\n`
    }
    // Model the command and socket response an impostor could supply.
    const connection = new EventEmitter()
    connection.setEncoding = () => {}
    connection.setTimeout = () => {}
    connection.destroy = () => {}
    let legacyConnection = false
    const createConnection = socket => {
      legacyConnection = true
      assert.equal(socket, '/tmp/crew-group-ABC123/socket.identity')
      return connection
    }
    runInNewContext(source, {
      process, execFileSync, createConnection, setTimeout: () => {}, clearTimeout: () => {},
      Socket: class {
        constructor(options) {
          assert.equal(options.fd, 4)
          if (!handoff) throw Error('Missing supervisor descriptor')
          return connection
        }
      },
    })
    const answerIdentityChallenge = () => {
      handlers.get('message')?.({ proof: '11111111-1111-4111-8111-111111111111' })
      if (legacyConnection) connection.emit('data', socketProof)
      else if (handoff) connection.emit('data', JSON.stringify(handoff))
      connection.emit('end')
      connection.readableEnded = true
      connection.emit('close', false)
    }
    return { handlers, signals, process, messages, answerIdentityChallenge }
  }
  for (const [parentArg, options] of [
    [undefined], ['0'], ['1', { ppid: 1 }], ['-42'], [' 42'], ['42\n'], ['042'], ['0x2a'], ['42.0'],
    ['4.2e1'], ['43'], ['9007199254740992', { ppid: 9007199254740992 }],
    ['42', { connected: false }], ['42', { send: false }], ['42', { pid: 1 }],
    ['42', { observedParent: 1 }], ['42', { ownGroup: 20 }],
  ]) {
    const { handlers, signals, messages, process } = launch(parentArg, options)
    handlers.get('disconnect')?.()
    assert.deepEqual(signals, [], String(parentArg))
    assert.deepEqual(messages, [], String(parentArg))
    assert.equal(handlers.size, 0, String(parentArg))
    assert.equal(process.exitCode, 1)
  }
  for (const socketProof of [undefined, 'wrong proof', '11111111-1111-4111-8111-111111111111']) {
    const impostor = launch('42', { ownGroup: 42, socketProof })
    impostor.answerIdentityChallenge()
    impostor.handlers.get('disconnect')?.()
    assert.deepEqual(impostor.signals, [])
    assert.deepEqual(impostor.messages, [])
    assert.equal(impostor.process.exitCode, 1)
  }

  const retiredCleanup = launch('42', { mode: '--cleanup', ownGroup: 42 })
  retiredCleanup.handlers.get('disconnect')?.()
  assert.deepEqual(retiredCleanup.signals, [])
  assert.deepEqual(retiredCleanup.messages, [])
  assert.equal(retiredCleanup.process.exitCode, 1)

  const unrelated = launch('42', { parentCommand: '/node /tmp/unrelated.cjs' })
  unrelated.answerIdentityChallenge()
  assert.deepEqual(unrelated.messages, [])
  assert.deepEqual(unrelated.signals, [])

  for (const socketProof of ['', 'wrong proof']) {
    const spoofed = launch('42', { socketProof })
    spoofed.answerIdentityChallenge()
    assert.deepEqual(spoofed.messages, [])
    assert.deepEqual(spoofed.signals, [])
    assert.equal(spoofed.process.exitCode, 1)
  }
  for (const handoff of [null, { supervisor: 21, guard: 42 }, { supervisor: 20, guard: 41 }]) {
    const impostor = launch('42', {
      handoff: handoff && { proof: '11111111-1111-4111-8111-111111111111', ...handoff },
    })
    impostor.answerIdentityChallenge()
    impostor.handlers.get('disconnect')?.()
    assert.deepEqual(impostor.messages, [])
    assert.deepEqual(impostor.signals, [])
    assert.equal(impostor.process.exitCode, 1)
  }

  const { handlers, signals, process, messages, answerIdentityChallenge } = launch('42')
  answerIdentityChallenge()
  assert.ok(handlers.has('message'))
  assert.equal(messages.length, 1)
  assert.equal(messages[0].ready, true)
  process.ppid = 1
  process.argv[3] = '1'
  process.connected = false
  handlers.get('disconnect')()
  assert.deepEqual(signals, [[-43, 'SIGKILL']])
})

test('the guard only sweeps a leaderless launcher group with live members', () => {
  const source = readFileSync(new URL('../src/process-guard.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '').split('const mode = process.argv[2]')[0]
  for (const [table, expected] of [
    ['81 43 S', [[-43, 'SIGKILL']]],
    ['81 43 Z', []],
    ['81 81 S', []],
    ['43 43 S\n81 43 S', []],
    ['43 81 S\n82 43 S', []],
  ]) {
    const signals = []
    for (const firstRead of [null, Error('Transient ps failure'), 'invalid process table', '81 81 S']) {
      let reads = 0
      let completed = 0
      const retries = []
      runInNewContext(source + '\nsweepLauncherGroup(43, complete)', {
        execFileSync: () => {
          if (++reads === 1 && firstRead instanceof Error) throw firstRead
          return reads === 1 && firstRead ? firstRead : '42 42 S\n' + table
        },
        process: { pid: 42, kill: (...args) => signals.push(args) },
        setTimeout: (retry, delay) => {
          assert.ok(delay > 0)
          retries.push(retry)
        },
        complete: () => { completed++ },
      })
      if (firstRead) {
        assert.deepEqual(signals, [])
        assert.equal(completed, 0)
        assert.equal(retries.length, 1)
        retries.shift()()
      }
      assert.equal(retries.length, 0)
      assert.equal(reads, firstRead ? 2 : 1)
      assert.equal(completed, 1)
      assert.deepEqual(signals.splice(0), expected, table)
    }
  }
})

test('losing the guard after provider start but before spawn returns blocks another launch', async t => {
  const { crew, interruptBeforeDispatch, readState, counts, attempts } = fixture(t, 'guard-after-spawn', 1)
  await interruptBeforeDispatch()
  assert.deepEqual(counts(), [1, 0])
  assert.deepEqual(attempts(), [])
  assert.equal(readFileSync(join(readState().workspace.cwd, 'app.txt'), 'utf8'), 'baseline')
  for (let retry = 0; retry < 2; retry++) {
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.match(resumed.stderr, /despacho del worker quedó sin confirmar/)
    assert.equal(readState().phase, 'interrupted')
    assert.deepEqual(counts(), [1, 0])
    assert.deepEqual(attempts(), [])
    assert.equal(readState().workerAttempts ?? 0, 0)
  }
  const usage = crew('usage', 'recovery', '--summary')
  assert.equal(usage.status, 0, usage.stderr)
  assert.doesNotMatch(usage.stdout, /luna/)
})

for (const stage of ['launcher-only', 'guard-supervisor']) {
  test(stage + ' interruption cleans the provider group and preserves the consumed attempt', async t => {
    const { crew, interruptBeforeDispatch, readState, counts, attempts, liveProvider, releaseLauncher, sweep } =
      fixture(t, stage, 1)
    await interruptBeforeDispatch()
    if (stage === 'guard-supervisor') {
      try {
        assert.equal(liveProvider(true), true)
        const blocked = crew('resume', 'recovery')
        assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
        assert.match(blocked.stderr, /proceso anterior sigue activo/)
        assert.deepEqual(counts(), [1, 0])
      } finally {
        releaseLauncher()
      }
    }
    const deadline = Date.now() + 2000
    while (liveProvider() && Date.now() < deadline) await delay(25)
    assert.equal(liveProvider(), false)
    if (stage === 'launcher-only') assert.equal(sweep(), 'failed,retried')
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.match(resumed.stderr, /workflow\.maxAttempts/)
    assert.equal(readState().workerAttempts, 1)
    assert.deepEqual(attempts().map(row => row.attempt), [1])
    assert.deepEqual(counts(), [1, 0])
  })
}

test('guard loss after dispatch interrupts the run and allows the remaining attempt', async t => {
  const { crew, interruptBeforeDispatch, readState, counts, attempts, liveProvider } =
    fixture(t, 'guard-only-after-dispatch', 2)
  await interruptBeforeDispatch()
  assert.equal(readState().phase, 'interrupted')
  assert.equal(readState().workerAttempts, 1)
  assert.equal(liveProvider(), false)
  assert.deepEqual(counts(), [1, 0])
  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [2, 1])
  assert.deepEqual(attempts().map(row => row.attempt), [1, 2])
})

test('a confirmed provider spawn failure leaves the final attempt available', t => {
  const { run, crew, restoreCodex, counts, attempts, readState } = fixture(t, 'spawn-failure', 1)
  const result = run()
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /ENOENT/)
  assert.deepEqual(counts(), [0, 0])
  assert.deepEqual(attempts(), [])
  assert.equal(readState().phase, 'paused')

  restoreCodex()
  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [1, 1])
  assert.deepEqual(attempts().map(row => row.attempt), [1])
})

test('interrupting Claude auth leaves the final implementation attempt available', async t => {
  const { crew, interrupt, readState, counts, attempts } = fixture(t, 'claude-auth', 1)
  await interrupt()
  assert.equal(readState().checkpoint.stage, 'executing')
  assert.deepEqual(counts(), [0, 0])
  assert.deepEqual(attempts(), [])
  const resumed = crew('resume', 'recovery')
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
  assert.deepEqual(counts(), [1, 1])
  assert.deepEqual(attempts().map(row => [row.attempt, row.provider]), [[1, 'claude']])
})

