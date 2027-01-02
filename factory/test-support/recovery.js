import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { captureCandidate } from '../src/candidate.js'
import { continueRun, events, watchRun } from '../src/events.js'
import { writeFakeCli } from './fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
// These waits end as soon as their event happens or their child exits. The limit is only a safety net on a loaded host.
const safetyNet = 60_000

function readReviews(trace) {
  if (!existsSync(trace)) return []
  // The last segment may still be in the middle of an append.
  return readFileSync(trace, 'utf8').split('\n').slice(0, -1)
    .filter(line => line.trim()).map(JSON.parse)
}

function withProtectedFileLock(action) {
  const { mkdirSync, rmdirSync } = require('node:fs')
  const lock = process.env.RECOVERY_TRACE + '.protected-lock'
  const signal = new Int32Array(new SharedArrayBuffer(4))
  // This function is copied into child scripts, so its limit cannot use a constant of this module.
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error
      Atomics.wait(signal, 0, 0, 5)
    }
  }
  try {
    return action()
  } finally {
    rmdirSync(lock)
  }
}

const restoreProtectedFile = `
  const fs = require('node:fs')
  ${withProtectedFileLock.toString()}
  withProtectedFileLock(() => {
    fs.writeFileSync('protected.txt', 'temporary')
    fs.writeFileSync('protected.txt', 'baseline')
    fs.utimesSync('protected.txt', 1, 1)
  })
  fs.writeFileSync(process.env.RECOVERY_TRACE + '.ready', '')
  setInterval(() => {}, 1000)
`

const restoreProtectedDirectory = `
  const fs = require('node:fs')
  fs.renameSync('shared', 'moved')
  fs.renameSync('moved', 'shared')
  fs.writeFileSync(process.env.RECOVERY_TRACE + '.ready', '')
  setInterval(() => {}, 1000)
`

const fake = String.raw`
const { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs')
${readReviews.toString()}
const trace = process.env.RECOVERY_TRACE
const emit = event => console.log(JSON.stringify(event))
const message = text => emit({ type: 'item.completed', item: { type: 'agent_message', text } })
if (process.env.RECOVERY_STAGE === 'guard-after-spawn' &&
    !process.argv.includes('read-only') && !existsSync(trace + '.workers')) {
  appendFileSync(trace + '.workers', 'w')
  setInterval(() => {}, 1000)
  return
}
if (['launcher-only', 'guard-supervisor', 'guard-only-after-dispatch'].includes(process.env.RECOVERY_STAGE) &&
    !process.argv.includes('read-only') && !existsSync(trace + '.provider')) {
  const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'],
    { stdio: 'ignore' })
  appendFileSync(trace + '.workers', 'w')
  writeFileSync(trace + '.provider.tmp', JSON.stringify([process.pid, child.pid]))
  renameSync(trace + '.provider.tmp', trace + '.provider')
  setTimeout(() => {}, 12000)
  return
}
let prompt = ''
process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk })
process.stdin.on('end', () => {
  if (prompt.startsWith('Review this checked candidate')) {
    const previous = readReviews(trace)
    const invocation = previous.filter(row => row.role === 'review').length + 1
    const content = readFileSync('app.txt', 'utf8')
    const { candidate } = JSON.parse(prompt.split('\n').at(-1))
    appendFileSync(trace, JSON.stringify({ role: 'review', cwd: process.cwd(), candidate, content, prompt }) + '\n')
    if (process.env.RECOVERY_STAGE === 'reviewing' && invocation === 3) return setInterval(() => {}, 1000)
    const retry = process.env.RECOVERY_STAGE === 'reviewing' && invocation < 3 ||
      process.env.RECOVERY_STAGE === 'review-retry' && invocation === 1
    const findings = retry ? [{ path: 'app.txt', line: 1, message: 'Revise the draft.' }] : []
    message(JSON.stringify({ verdict: findings.length ? 'changes-requested' : 'approved', findings }))
    emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 1 } })
  } else if (process.argv.includes('read-only')) {
    if (process.env.RECOVERY_STAGE === 'spawn-failure') {
      require('node:fs').unlinkSync(process.argv[1])
      writeFileSync(process.argv[1], '#!/missing-crew-provider-interpreter\n', { mode: 0o700 })
    }
    message('Update app.txt and verify the result.')
    emit({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 2 } })
  } else {
    const attempt = process.env.RECOVERY_TRACE + '.workers'
    const count = existsSync(attempt) ? readFileSync(attempt, 'utf8').length + 1 : 1
    appendFileSync(attempt, 'w')
    appendFileSync(trace, JSON.stringify({ role: 'worker', prompt }) + '\n')
    if (process.env.RECOVERY_HOLD_RESUME) {
      writeFileSync(trace + '.resume-worker', '')
      return setInterval(() => {}, 1000)
    }
    if (process.env.RECOVERY_STAGE === 'dispatched') return setInterval(() => {}, 1000)
    writeFileSync('app.txt', 'worker ' + count)
    if (count === 1 && process.env.RECOVERY_STAGE === 'executing') {
      ${restoreProtectedFile}
      return
    }
    if (count === 1 && process.env.RECOVERY_STAGE === 'executing-directory') {
      ${restoreProtectedDirectory}
      return
    }
    if (count === 1 && process.env.RECOVERY_STAGE === 'verifying-directory') {
      writeFileSync('shared/new.txt', 'allowed')
      require('node:fs').utimesSync('shared', 4102444801, 4102444801)
    }
    if (count === 2 && process.env.RECOVERY_STAGE.endsWith('-directory')) {
      writeFileSync('shared/new.txt', 'allowed')
      writeFileSync('shared/build.tmp', 'ignored')
    }
    emit({ type: 'turn.completed' })
  }
})
`

function fixture(t, stage = 'reviewing', maxAttempts = 3, { emptySteering = false, mode } = {}) {
  const directoryRestore = stage.endsWith('-directory')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-recovery-test-')))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const trace = join(root, 'trace')
  const task = join(root, 'task.json')
  const runs = join(repo, '.git', 'crew-runs')
  const statePath = join(runs, 'recovery', 'state.json')
  const readState = () => JSON.parse(readFileSync(statePath, 'utf8'))
  const reviews = () => readReviews(trace).filter(row => row.role === 'review')
  mkdirSync(repo)
  mkdirSync(bin)
  const git = (...args) => execFileSync('git', args, { cwd: repo })
  let child
  let cwd
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
    try {
      if (cwd) git('worktree', 'remove', '--force', cwd)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  git('init', '-b', 'main')
  if (stage === 'spawn-failure') git('config', 'core.hooksPath', join(root, 'no-hooks'))
  writeFileSync(join(repo, 'app.txt'), 'baseline')
  writeFileSync(join(repo, 'protected.txt'), 'baseline')
  git('add', 'app.txt', 'protected.txt')
  if (directoryRestore || stage === 'verifying-clean') {
    mkdirSync(join(repo, 'shared'))
    writeFileSync(join(repo, 'shared', 'protected.txt'), 'baseline')
    git('add', 'shared')
  }
  if (directoryRestore) {
    writeFileSync(join(repo, 'shared', 'other-protected.txt'), 'baseline')
    writeFileSync(join(repo, '.gitignore'), 'shared/build.tmp\n')
    git('add', 'shared/other-protected.txt', '.gitignore')
  }
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  writeFakeCli(join(bin, 'codex'), fake)
  if (stage === 'claude-auth' || stage === 'paused-check-retry') {
    writeFakeCli(join(bin, 'claude'), `
      const { appendFileSync, existsSync, writeFileSync } = require('node:fs')
      const trace = process.env.RECOVERY_TRACE
      if (process.argv.includes('auth')) {
        const pausedRetry = process.env.RECOVERY_STAGE === 'paused-check-retry'
        const hold = pausedRetry ? existsSync(trace + '.checks') && !existsSync(trace + '.ready') :
          !existsSync(trace + '.ready')
        if (hold) {
          writeFileSync(trace + '.ready', '')
          setInterval(() => {}, 1000)
        }
        else console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }))
      } else {
        process.stdin.resume()
        process.stdin.on('end', () => {
          appendFileSync(trace + '.workers', 'w')
          writeFileSync('app.txt', 'implemented')
          console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }))
        })
      }
    `)
  }
  const check = `
    const trace = process.env.RECOVERY_TRACE + '.checks'
    const first = !require('node:fs').existsSync(trace)
    require('node:fs').appendFileSync(trace, 'c')
    if (first && process.env.RECOVERY_STAGE === 'reviewing' && !process.env.RECOVERY_EMPTY_STEERING) {
      require('node:child_process').execFileSync(process.execPath, [
        process.env.RECOVERY_CLI, 'steer', 'recovery', process.env.RECOVERY_LATER_STEER,
      ])
    }
    if (first && ['check-retry', 'paused-check-retry'].includes(process.env.RECOVERY_STAGE)) process.exit(7)
    if (first && process.env.RECOVERY_STAGE === 'verifying') {
      ${restoreProtectedFile}
    }
    if (first && process.env.RECOVERY_STAGE === 'verifying-directory') {
      setTimeout(() => {
        ${restoreProtectedDirectory}
      }, 1001 - Date.now() % 1000)
    }
    if (first && process.env.RECOVERY_STAGE === 'verifying-clean') {
      require('node:fs').writeFileSync(process.env.RECOVERY_TRACE + '.ready', '')
      setInterval(() => {}, 1000)
    }
  `
  const checks = [[process.execPath, '-e', check]]
  if (stage === 'verifying-clean') {
    checks.push([process.execPath, '-e',
      "require('node:fs').appendFileSync(process.env.RECOVERY_TRACE + '.checks', 'c')"])
  }
  writeFileSync(task, JSON.stringify({
    id: 'recovery', title: 'Update app', files: directoryRestore ? ['app.txt', 'shared/new.txt'] : ['app.txt'],
    checks,
    workflow: {
      mode: mode || (stage === 'reviewing' || directoryRestore ? 'supervised' : 'auto'), maxAttempts, criteria: ['Update app.txt'],
      ...(['claude-auth', 'paused-check-retry'].includes(stage) && { worker: { provider: 'claude' } }),
    },
  }))
  const options = {
    cwd: repo,
    env: {
      ...process.env, PATH: bin + delimiter + (stage === 'spawn-failure' ? '/usr/bin:/bin' : process.env.PATH),
      RECOVERY_TRACE: trace,
      RECOVERY_STAGE: stage, RECOVERY_EMPTY_STEERING: emptySteering ? '1' : '', RECOVERY_CLI: cli, RECOVERY_LATER_STEER: 'Apply this format on the next attempt.',
    },
  }
  const crew = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { ...options, encoding: 'utf8', timeout: safetyNet })
    assert.ifError(result.error)
    return result
  }
  const preload = join(root, 'interrupt.cjs')
  writeFileSync(preload, `
    const fs = require('node:fs')
    const { ChildProcess, execFileSync } = require('node:child_process')
    const stage = process.env.RECOVERY_STAGE
    if (['executing', 'verifying'].includes(stage)) {
      ${withProtectedFileLock.toString()}
      // Keep live Git status sampling outside the write-and-restore window.
      require('node:child_process').execFileSync = (command, args, options) =>
        command === 'git' && args[0] === 'status'
          ? withProtectedFileLock(() => execFileSync(command, args, options))
          : execFileSync(command, args, options)
    }
    const guardStage = ['guard-before-spawn', 'guard-after-spawn', 'guard-only', 'launcher-only', 'guard-supervisor', 'guard-only-after-dispatch'].includes(stage)
    const inGuard = guardStage && require('node:path').basename(process.argv[1] || '') === 'process-guard.js'
    if (stage === 'launcher-rejected' && process.argv[2] === '--launch') {
      require('node:child_process').execFileSync = () => { throw Error('Launcher ps failed') }
    }
    if (inGuard && stage === 'launcher-only' && process.argv[2] !== '--launch') {
      require('node:child_process').execFileSync = (command, args, options) => {
        if (command === '/bin/ps' && args[0] === '-ax' && args[2] === 'pid=,pgid=,stat=') {
          const marker = process.env.RECOVERY_TRACE + '.sweep'
          if (!fs.existsSync(marker)) {
            fs.writeFileSync(marker, 'failed')
            throw Error('Transient launcher sweep failure')
          }
          fs.appendFileSync(marker, ',retried')
        }
        return execFileSync(command, args, options)
      }
    }
    const originalParent = process.ppid
    function verifyCrashTargets(guard, supervisor, launcher) {
      const assert = require('node:assert/strict')
      for (const pid of [guard, supervisor, process.pid]) assert.ok(Number.isSafeInteger(pid) && pid > 1)
      assert.notEqual(guard, supervisor)
      assert.ok(process.connected)
      assert.equal(process.ppid, originalParent)
      assert.equal(originalParent, launcher ? guard : supervisor)
      const identity = pid => {
        const [actual, parent, group] = execFileSync('/bin/ps', ['-o', 'pid=,ppid=,pgid=', '-p', String(pid)],
          { encoding: 'utf8' }).trim().split(/[^0-9]+/).map(Number)
        assert.equal(actual, pid)
        return { parent, group }
      }
      const expected = JSON.parse(fs.readFileSync(process.env.RECOVERY_TRACE + '.supervisor', 'utf8'))
      assert.equal(supervisor, expected)
      assert.notEqual(identity(supervisor).group, guard)
      assert.deepEqual(identity(guard), { parent: supervisor, group: guard })
      assert.deepEqual(identity(process.pid), { parent: originalParent, group: process.pid })
      assert.equal(process.ppid, originalParent)
    }
    if (inGuard && ['guard-before-spawn', 'guard-only'].includes(stage)) {
      let reservation
      process.prependListener('message', message => { reservation = message.reservation })
      const spawn = ChildProcess.prototype.spawn
      ChildProcess.prototype.spawn = function (...args) {
        if (reservation) {
          const receipt = fs.readFileSync(reservation.path, 'utf8')
          fs.writeFileSync(process.env.RECOVERY_TRACE + '.ready', receipt)
          verifyCrashTargets(process.pid, originalParent, false)
          if (stage !== 'guard-only') process.kill(originalParent, 'SIGKILL')
          process.kill(process.pid, 'SIGKILL')
        }
        return spawn.apply(this, args)
      }
    }
    if (inGuard && stage === 'guard-after-spawn') {
      const spawn = ChildProcess.prototype.spawn
      ChildProcess.prototype.spawn = function (options) {
        const result = spawn.call(this, options)
        if (require('node:path').basename(options.file) === 'codex' &&
            !options.args.includes('read-only')) {
          const deadline = Date.now() + ${safetyNet}
          const wait = new Int32Array(new SharedArrayBuffer(4))
          const marker =process.env.RECOVERY_TRACE + '.workers'
          const started = () => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === 'w'
          while (!started() && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10)
          if (!started()) throw Error('Provider did not start')
          const launcher = process.argv[2] === '--launch'
          const guard = launcher ? Number(process.argv[3]) : process.pid
          const supervisor = launcher
            ? JSON.parse(fs.readFileSync(process.env.RECOVERY_TRACE + '.supervisor', 'utf8'))
            : originalParent
          verifyCrashTargets(guard, supervisor, launcher)
          if (launcher) process.kill(guard, 'SIGKILL')
          process.kill(supervisor, 'SIGKILL')
          process.kill(-process.pid, 'SIGKILL')
        }
        return result
      }
    }
    if (inGuard && process.argv[2] === '--launch' && ['launcher-only', 'guard-supervisor', 'guard-only-after-dispatch'].includes(stage)) {
      const send = process.send
      process.send = function (message, ...args) {
        if (message.dispatched) {
          const trace = process.env.RECOVERY_TRACE
          const supervisor = Number(fs.readFileSync(trace + '.supervisor', 'utf8'))
          const guard = originalParent
          const deadline = Date.now() + ${safetyNet}
          const wait = new Int32Array(new SharedArrayBuffer(4))
          while (!fs.existsSync(trace + '.provider') && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10)
          const assert = require('node:assert/strict')
          const pids = JSON.parse(fs.readFileSync(trace + '.provider', 'utf8'))
          assert.equal(pids.length, 2)
          assert.equal(new Set(pids).size, 2)
          const table = execFileSync('/bin/ps', ['-o', 'pid=,pgid=,stat=', '-p', pids.join(',')], { encoding: 'utf8' })
          for (const pid of pids) {
            assert.ok(Number.isSafeInteger(pid) && pid > 1)
            assert.ok(table.trim().split('\\n').some(row => {
              const [actual, group, status] = row.trim().split(/\\s+/)
              return Number(actual) === pid && Number(group) === process.pid && !status.startsWith('Z')
            }), 'Provider and descendant must be alive in the launcher group before the cut')
          }
          verifyCrashTargets(guard, supervisor, true)
          if (stage === 'launcher-only') return process.kill(process.pid, 'SIGKILL')
          process.kill(guard, 'SIGKILL')
          if (stage === 'guard-only-after-dispatch') return send.call(this, message, ...args)
          process.kill(supervisor, 'SIGKILL')
          const releaseDeadline = Date.now() + 5000
          while (!fs.existsSync(trace + '.release') && Date.now() < releaseDeadline) Atomics.wait(wait, 0, 0, 10)
        }
        return send.call(this, message, ...args)
      }
    }
    if (process.env.RECOVERY_STAGE === 'dispatched') {
      // Leave the guard's receipt as the only record of the launch.
      const emit = ChildProcess.prototype.emit
      ChildProcess.prototype.emit = function (event, ...args) {
        if (event === 'message' && args[0]?.dispatched) return true
        return emit.call(this, event, ...args)
      }
    }
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (guardStage || ['dispatched', 'launcher-rejected'].includes(stage) ||
          to !== ${JSON.stringify(statePath)}) return
      const { checkpoint } = JSON.parse(fs.readFileSync(to, 'utf8'))
      if (checkpoint?.stage === 'executing' && checkpoint.attempt === ${maxAttempts}) {
        process.kill(process.pid, 'SIGKILL')
      }
    }
    require('node:module').syncBuiltinESMExports()
  `)
  function begin(args, extra = [], env = options.env) {
    const processChild = spawn(process.execPath, [...extra, cli, ...args], {
      ...options, env, stdio: ['ignore', 'ignore', 'pipe'],
    })
    processChild.diagnostics = ''
    processChild.stderr.setEncoding('utf8').on('data', text => { processChild.diagnostics += text })
    return processChild
  }
  return {
    crew, readState, reviews, statePath,
    sweep: () => readFileSync(trace + '.sweep', 'utf8'),
    restoreCodex() {
      writeFakeCli(join(bin, 'codex'), fake)
    },
    async pauseDuringAuth() {
      child = begin(['run', task])
      const closed = once(child, 'close')
      const deadline = Date.now() + safetyNet
      while (!existsSync(trace + '.ready') && child.exitCode === null && Date.now() < deadline) {
        await delay(25)
      }
      assert.ok(existsSync(trace + '.ready'), child.diagnostics)
      cwd = readState().workspace.cwd
      assert.equal(crew('pause', 'recovery').status, 0)
      assert.deepEqual(await closed, [0, null], child.diagnostics)
      return cwd
    },
    run() {
      const result = stage === 'launcher-rejected'
        ? spawnSync(process.execPath, [cli, 'run', task], {
          ...options, encoding: 'utf8', timeout: safetyNet,
          env: { ...options.env, NODE_OPTIONS: `--require "${preload}"` },
        })
        : crew('run', task)
      assert.ifError(result.error)
      assert.ok(existsSync(statePath), result.stdout + result.stderr)
      cwd = readState().workspace.cwd
      return result
    },
    releaseLauncher: () => writeFileSync(trace + '.release', ''),
    liveProvider(requireAll = false) {
      const pids = JSON.parse(readFileSync(trace + '.provider', 'utf8'))
      const table = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,stat='], { encoding: 'utf8' })
      const live = table.trim().split('\n').filter(row => {
        const [pid, status] = row.trim().split(/\s+/)
        return pids.includes(Number(pid)) && !status.startsWith('Z')
      })
      return requireAll ? live.length === pids.length : live.length > 0
    },
    workers: () => readReviews(trace).filter(row => row.role === 'worker'),
    attempts: () => readReviews(join(runs, 'recovery.jsonl')).filter(row => row.type === 'attempt'),
    async interruptBeforeDispatch() {
      const guardStage = ['guard-before-spawn', 'guard-after-spawn', 'guard-only', 'launcher-only', 'guard-supervisor', 'guard-only-after-dispatch'].includes(stage)
      child = guardStage
        ? begin(['run', task], [], { ...options.env, NODE_OPTIONS: `--require "${preload}"` })
        : begin(['run', task], ['--require', preload])
      const closed = once(child, 'close')
      if (guardStage) writeFileSync(trace + '.supervisor', String(child.pid))
      const result = await closed
      assert.deepEqual(result, ['guard-only', 'launcher-only', 'guard-only-after-dispatch'].includes(stage) ? [1, null] : [null, 'SIGKILL'], child.diagnostics)
      assert.ok(existsSync(statePath), child.diagnostics)
      cwd = readState().workspace.cwd
      assert.equal(readState().checkpoint.stage, 'executing')
      if (['guard-before-spawn', 'guard-only'].includes(stage)) {
        const receipt = JSON.parse(readFileSync(trace + '.ready', 'utf8'))
        assert.equal(receipt.token, readState().checkpoint.reservation)
        assert.equal(receipt.status, 'prepared')
      }
    },
    resumeWithConcurrentSteering(instruction) {
      const barrier = join(root, 'steer-during-resume.cjs')
      const runRoot = join(runs, 'recovery')
      writeFileSync(barrier, `
        const fs = require('node:fs')
        const list = fs.readdirSync
        let steered = false
        fs.readdirSync = (path, ...args) => {
          if (!steered && path === ${JSON.stringify(runRoot)}) {
            steered = true
            require('node:child_process').execFileSync(process.execPath, [
              ${JSON.stringify(cli)}, 'steer', 'recovery', ${JSON.stringify(instruction)}
            ])
          }
          return list(path, ...args)
        }
        require('node:module').syncBuiltinESMExports()
      `)
      return begin(['resume', 'recovery'], ['--require', barrier])
    },
    async concurrentResumes() {
      const children = Array.from({ length: 2 }, () => begin(['resume', 'recovery']))
      return Promise.all(children.map(async processChild => (await once(processChild, 'close'))[0]))
    },
    async overlappingResume({ passiveRecovery = false, crash = false, changedCandidate = false, statusFirst = false, passiveClaimOrder, lateOwner = false, removeOwnerClaim = false, alreadyPaused = false, admittingOwner = false, releaseBeforeProbe = false, releaseBeforeListing = false } = {}) {
      const barrier = join(root, 'resume-barrier.cjs')
      const runRoot = join(runs, 'recovery')
      const fixedClaim = prefix => prefix + '0000000-0000-4000-8000-000000000000'
      const chooseClaim = prefix => `
        const crypto = require('node:crypto')
        const uuid = crypto.randomUUID
        let firstUuid = true
        crypto.randomUUID = (...args) => {
          if (!firstUuid) return uuid(...args)
          firstUuid = false
          return ${JSON.stringify(fixedClaim(prefix))}
        }
      `
      const gateSource = `
        function gate(marker, release, value = '') {
          const trace = process.env.RECOVERY_TRACE
          // The test must never see the marker before its content.
          fs.writeFileSync(trace + marker + '.tmp', value)
          fs.renameSync(trace + marker + '.tmp', trace + marker)
          const wait = new Int32Array(new SharedArrayBuffer(4))
          const deadline = Date.now() + ${safetyNet}
          while (!fs.existsSync(trace + release)) {
            if (Date.now() >= deadline) throw Error('Timed out waiting to acquire ownership')
            Atomics.wait(wait, 0, 0, 10)
          }
        }
      `
      writeFileSync(barrier, `
        ${passiveClaimOrder ? chooseClaim(passiveClaimOrder === 'lower' ? 'f' : '0') : ''}
        const fs = require('node:fs')
        const net = require('node:net')
        ${gateSource}
        const read = fs.readFileSync
        const list = fs.readdirSync
        fs.readdirSync = (path, ...args) => {
          if (${releaseBeforeListing} && path === ${JSON.stringify(runRoot)}) {
            gate('.before-owner', '.resume-release', JSON.parse(read(${JSON.stringify(statePath)}, 'utf8')).phase)
          }
          return list(path, ...args)
        }
        let stateRead = false
        fs.readFileSync = (path, ...args) => {
          const value = read(path, ...args)
          if (${admittingOwner} && typeof path === 'string' &&
              path.startsWith(${JSON.stringify(join(runRoot, 'owner-'))}) &&
              path.endsWith('.json') && !JSON.parse(value).owner) {
            gate('.unadmitted-owner-read', '.finish-owner-scan')
          }
          if (${releaseBeforeProbe} && typeof path === 'string' &&
              path.startsWith(${JSON.stringify(join(runRoot, 'owner-'))}) &&
              path.endsWith('.json') && JSON.parse(value).owner === 'execution') {
            gate('.before-owner', '.resume-release', JSON.parse(read(${JSON.stringify(statePath)}, 'utf8')).phase)
          }
          if (!stateRead && path === ${JSON.stringify(statePath)}) {
            stateRead = true
            if (${alreadyPaused && !releaseBeforeProbe && !releaseBeforeListing}) gate('.before-owner', '.resume-release', JSON.parse(value).phase)
          }
          return value
        }
        let probes = 0
        const connect = net.createConnection
        net.createConnection = (path, ...args) => {
          const socket = connect(path, ...args)
          if (stateRead && typeof path === 'string' && path.startsWith('/tmp/crew-owner-')) {
            socket.prependOnceListener('connect', () => {
              socket.destroy()
              const trace = process.env.RECOVERY_TRACE
              fs.writeFileSync(trace + '.resume-probed', '')
              if (${Boolean(passiveClaimOrder)} && ++probes === 2) fs.writeFileSync(trace + '.resume-waiting', '')
              if (${lateOwner}) gate('.owner-observed', '.probe-release')
              else if (!fs.existsSync(process.env.RECOVERY_TRACE + '.status-owner')) gate('.before-owner', '.resume-release')
            })
          }
          return socket
        }
        const mkdir = fs.mkdirSync
        fs.mkdirSync = (path, ...args) => {
          if (${lateOwner || changedCandidate || (passiveRecovery && !crash && !statusFirst && !passiveClaimOrder)} &&
              path === ${JSON.stringify(join(runs, 'recovery'))}) {
            gate('.before-owner', '.resume-release')
          }
          return mkdir(path, ...args)
        }
        if (${crash && passiveRecovery}) {
          let ownClaim
          const rename = fs.renameSync
          fs.renameSync = (from, to) => {
            rename(from, to)
            if (to.startsWith(${JSON.stringify(join(runs, 'recovery', 'owner-'))}) && to.endsWith('.json')) {
              ownClaim = to
            }
          }
          const rm = fs.rmSync
          fs.rmSync = (path, ...args) => {
            rm(path, ...args)
            if (path === ownClaim) gate('.owner-released', '.status-release')
          }
        }
        require('node:module').syncBuiltinESMExports()
      `)
      function start(extra, env) {
        const processChild = begin(['resume', 'recovery'], extra, env)
        t.after(() => {
          if (processChild.exitCode === null && processChild.signalCode === null) processChild.kill('SIGKILL')
        })
        return { processChild, closed: once(processChild, 'close') }
      }
      async function waitFor(ready, processChild) {
        const deadline = Date.now() + safetyNet
        while (!ready() && processChild.exitCode === null &&
            processChild.signalCode === null && Date.now() < deadline) await delay(25)
        assert.ok(ready(), processChild.diagnostics)
      }
      const pauseBarrier = join(root, 'pause-barrier.cjs')
      if (alreadyPaused) {
        writeFileSync(pauseBarrier, `
          const fs = require('node:fs')
          ${gateSource}
          const rename = fs.renameSync
          fs.renameSync = (from, to) => {
            if (${admittingOwner} && to.startsWith(${JSON.stringify(join(runRoot, 'owner-'))}) &&
                JSON.parse(fs.readFileSync(from, 'utf8')).owner === 'execution') {
              gate('.before-admission', '.admit-owner')
            }
            rename(from, to)
            if (to === ${JSON.stringify(statePath)} && JSON.parse(fs.readFileSync(to, 'utf8')).phase === 'paused') {
              gate('.paused-owner', '.finish-pause')
            }
          }
          require('node:module').syncBuiltinESMExports()
        `)
      }
      const first = lateOwner || changedCandidate || (passiveRecovery && !crash)
        ? null : start(alreadyPaused ? ['--require', pauseBarrier] : [], { ...options.env, RECOVERY_HOLD_RESUME: '1' })
      let late
      if (first) {
        if (admittingOwner) {
          await waitFor(() => existsSync(trace + '.before-admission'), first.processChild)
          late = start(['--require', barrier])
          await waitFor(() => existsSync(trace + '.unadmitted-owner-read'), late.processChild)
          writeFileSync(trace + '.admit-owner', '')
        }
        await waitFor(() => existsSync(trace + '.resume-worker') && readState().workerAttempts === 2, first.processChild)
        if (alreadyPaused) {
          assert.equal(crew('pause', 'recovery').status, 0)
          await waitFor(() => existsSync(trace + '.paused-owner'), first.processChild)
          if (admittingOwner) writeFileSync(trace + '.finish-owner-scan', '')
        }
      }
      if (statusFirst || passiveClaimOrder) {
        const statusBarrier = join(root, 'status-barrier.cjs')
        writeFileSync(statusBarrier, `
          const fs = require('node:fs')
          const trace = process.env.RECOVERY_TRACE
          function waitForRelease(release) {
            const wait = new Int32Array(new SharedArrayBuffer(4))
            const deadline = Date.now() + ${safetyNet}
            while (!fs.existsSync(trace + release)) {
              if (Date.now() >= deadline) throw Error('Timed out waiting for ' + release)
              Atomics.wait(wait, 0, 0, 10)
            }
          }
          ${passiveClaimOrder ? chooseClaim(passiveClaimOrder === 'lower' ? '0' : 'f') : ''}
          const readdir = fs.readdirSync
          let gated = false
          fs.readdirSync = (path, ...args) => {
            const names = readdir(path, ...args)
            // Hold the first scan after the claim is visible, before admission.
            if (${Boolean(passiveClaimOrder)} && !gated && path === ${JSON.stringify(runRoot)} &&
                names.includes('owner-' + ${JSON.stringify(fixedClaim(passiveClaimOrder === 'lower' ? '0' : 'f'))} + '.json')) {
              gated = true
              fs.writeFileSync(trace + '.status-claim', '')
              waitForRelease('.status-admit')
            }
            return names
          }
          const rename = fs.renameSync
          fs.renameSync = (from, to) => {
            if (to !== ${JSON.stringify(statePath)} ||
                JSON.parse(fs.readFileSync(from, 'utf8')).phase !== 'interrupted') return rename(from, to)
            fs.writeFileSync(trace + '.status-owner', '')
            waitForRelease('.resume-probed')
            rename(from, to)
          }
          require('node:module').syncBuiltinESMExports()
        `)
        const status = begin(['status'], ['--require', statusBarrier])
        const closed = once(status, 'close')
        t.after(() => status.kill('SIGKILL'))
        await waitFor(() => existsSync(trace + (passiveClaimOrder ? '.status-claim' : '.status-owner')), status)
        const late = start(['--require', barrier])
        writeFileSync(trace + '.resume-release', '')
        if (passiveClaimOrder) {
          // A second probe proves resume chose to wait while status was still gated.
          await waitFor(() => existsSync(trace + '.resume-waiting'), late.processChild)
          writeFileSync(trace + '.status-admit', '')
        }
        assert.deepEqual(await late.closed, [0, null], late.processChild.diagnostics)
        assert.deepEqual(await closed, [0, null], status.diagnostics)
        return
      }
      late ??= start(['--require', barrier])
      await waitFor(() => existsSync(trace + '.before-owner'), late.processChild)
      if (alreadyPaused) {
        assert.equal(readFileSync(trace + '.before-owner', 'utf8'), 'paused')
        writeFileSync(trace + '.finish-pause', '')
        assert.deepEqual(await first.closed, [0, null], first.processChild.diagnostics)
      }
      if (lateOwner) {
        const ownerBarrier = join(root, 'owner-barrier.cjs')
        writeFileSync(ownerBarrier, `
          const fs = require('node:fs')
          ${gateSource}
          const rename = fs.renameSync
          fs.renameSync = (from, to) => {
            if (${removeOwnerClaim} && to.startsWith(${JSON.stringify(join(runRoot, 'owner-'))}) &&
                JSON.parse(fs.readFileSync(from, 'utf8')).owner === 'execution') {
              gate('.before-admission', '.admit-owner', to)
            }
            rename(from, to)
            if (to === ${JSON.stringify(statePath)} &&
                JSON.parse(fs.readFileSync(to, 'utf8')).phase === 'interrupted') {
              gate('.owner-interrupted', '.finish-interruption')
            }
          }
          require('node:module').syncBuiltinESMExports()
        `)
        const before = readState()
        assert.equal(before.phase, 'active')
        const owner = start(['--require', ownerBarrier])
        let ownerClaim
        if (removeOwnerClaim) {
          await waitFor(() => existsSync(trace + '.before-admission'), owner.processChild)
          ownerClaim = readFileSync(trace + '.before-admission', 'utf8')
          assert.equal(JSON.parse(readFileSync(ownerClaim, 'utf8')).owner, undefined)
          writeFileSync(trace + '.resume-release', '')
          await waitFor(() => existsSync(trace + '.owner-observed'), late.processChild)
          writeFileSync(trace + '.admit-owner', '')
        }
        await waitFor(() => existsSync(trace + '.owner-interrupted'), owner.processChild)
        assert.equal(readState().phase, 'interrupted')
        assert.equal(readState().attempt, before.attempt)
        assert.equal(readState().workerAttempts, before.workerAttempts)
        if (!removeOwnerClaim) {
          writeFileSync(trace + '.resume-release', '')
          await waitFor(() => existsSync(trace + '.owner-observed'), late.processChild)
        }
        assert.equal(owner.processChild.kill('SIGKILL'), true)
        assert.deepEqual(await owner.closed, [null, 'SIGKILL'], owner.processChild.diagnostics)
        if (removeOwnerClaim) {
          const { socket } = JSON.parse(readFileSync(ownerClaim, 'utf8'))
          rmSync(socket, { force: true })
          rmSync(ownerClaim)
          assert.equal(events(runs, 'recovery').some(event => event.type === 'interrupted'), false)
        }
        writeFileSync(trace + '.probe-release', '')
      } else if (crash) {
        assert.equal(readState().phase, 'active')
        assert.equal(first.processChild.kill('SIGKILL'), true)
        assert.deepEqual(await first.closed, [null, 'SIGKILL'], first.processChild.diagnostics)
      }
      if (changedCandidate) {
        const before = readState()
        const changed = crew('resume', 'recovery')
        assert.equal(changed.status, 1, changed.stdout + changed.stderr)
        const after = readState()
        assert.equal(after.phase, before.phase)
        assert.equal(after.attempt, before.attempt)
        assert.equal(after.outcome.reason, 'candidate-changed')
        assert.equal(after.pendingCheckRepair, undefined)
      } else if (passiveRecovery) {
        const before = readState()
        assert.equal(before.phase, 'active')
        if (crash) {
          writeFileSync(trace + '.resume-release', '')
          await waitFor(() => existsSync(trace + '.owner-released'), late.processChild)
        }
        const status = crew('status')
        assert.equal(status.status, 0, status.stdout + status.stderr)
        const recovered = readState()
        assert.equal(recovered.phase, 'interrupted')
        assert.equal(recovered.attempt, before.attempt)
        assert.equal(recovered.workerAttempts, before.workerAttempts)
        if (crash) writeFileSync(trace + '.status-release', '')
        if (!crash) {
          writeFileSync(trace + '.resume-release', '')
          assert.deepEqual(await late.closed, [0, null], late.processChild.diagnostics)
          return
        }
      } else if (first && !crash && !alreadyPaused) {
        assert.equal(crew('pause', 'recovery').status, 0)
        assert.deepEqual(await first.closed, [0, null], first.processChild.diagnostics)
        assert.equal(readState().phase, 'paused')
      }
      writeFileSync(trace + '.resume-release', '')
      assert.deepEqual(await late.closed, [1, null], late.processChild.diagnostics)
      if (alreadyPaused) assert.match(late.processChild.diagnostics, /Ya hay otro proceso supervisándola/)
      assert.match(late.processChild.diagnostics, /crew watch recovery/)
    },
    steeringFiles: () => readdirSync(join(runs, 'recovery')).filter(name => name.startsWith('steer-')).sort()
      .map(name => join(runs, 'recovery', name)),
    counts: () => ['workers', 'checks'].map(type => existsSync(trace + '.' + type) ? readFileSync(trace + '.' + type, 'utf8').length : 0),
    async interrupt({ pause = false } = {}) {
      let args = ['run', task]
      if (stage === 'reviewing' && mode !== 'auto') {
        const planned = crew(...args)
        assert.equal(planned.status, 0, planned.stdout + planned.stderr)
        if (!emptySteering) {
          assert.equal(crew('steer', 'recovery', 'Keep the confirmed format.').status, 0)
          assert.equal(crew('steer', 'recovery', 'Keep the confirmed format.').status, 0)
        }
        args = ['approve', 'recovery']
      }
      if (directoryRestore) {
        const planned = crew(...args)
        assert.equal(planned.status, 0, planned.stdout + planned.stderr)
        cwd = readState().workspace.cwd
        utimesSync(join(cwd, 'shared'), 4102444800, 4102444800)
        await delay(1001 - Date.now() % 1000)
        args = ['approve', 'recovery']
      }
      function ready() {
        if (stage === 'reviewing') return reviews().length === 3
        if (stage !== 'dispatched') return existsSync(trace + '.ready')
        if (!existsSync(trace + '.workers')) return false
        const token = readState().checkpoint.reservation
        const receipt = join(runs, 'recovery', 'worker-' + token + '.json')
        return JSON.parse(readFileSync(receipt, 'utf8')).status === 'dispatched'
      }
      const extra = ['dispatched', 'executing', 'verifying'].includes(stage) ? ['--require', preload] : []
      child = spawn(process.execPath, [...extra, cli, ...args], { ...options, stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      const exited = once(child, 'exit')
      const deadline = Date.now() + safetyNet
      while (!ready() && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
        await delay(25)
      }
      if (existsSync(join(runs, 'recovery', 'state.json'))) cwd = readState().workspace.cwd
      assert.ok(ready(),
        `reached ${stage} interruption point (Crew exit code: ${child.exitCode}, signal: ${child.signalCode})\n${stderr}`)
      if (pause) {
        assert.equal(execFileSync('git', ['diff', 'HEAD', '--', 'protected.txt'], { cwd, encoding: 'utf8' }), '')
        assert.equal(crew('pause', 'recovery').status, 0)
        assert.deepEqual(await exited, [0, null], stderr)
      } else {
        assert.equal(child.kill('SIGKILL'), true)
        assert.equal((await exited)[1], 'SIGKILL')
      }
      return cwd
    },
  }
}


export {
  assert, execFileSync, spawn, spawnSync, createHash, EventEmitter, once,
  appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync,
  tmpdir, delimiter, join, delay, runInNewContext, fileURLToPath, captureCandidate, continueRun, events, watchRun,
  cli, readReviews, withProtectedFileLock, restoreProtectedFile, restoreProtectedDirectory, fake, fixture
}
