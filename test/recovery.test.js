import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { captureCandidate } from '../src/candidate.js'
import { continueRun, events, watchRun } from '../src/events.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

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
  const deadline = Date.now() + 5000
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
      writeFileSync(process.argv[1], '#!/missing-crew-provider-interpreter\n')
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
  writeFileSync(join(bin, 'codex'), '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  if (stage === 'claude-auth' || stage === 'paused-check-retry') {
    writeFileSync(join(bin, 'claude'), '#!' + process.execPath + '\n' + `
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
    `, { mode: 0o700 })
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
    const result = spawnSync(process.execPath, [cli, ...args], { ...options, encoding: 'utf8', timeout: 8000 })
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
          const deadline = Date.now() + 5000
          const wait = new Int32Array(new SharedArrayBuffer(4))
          const marker = process.env.RECOVERY_TRACE + '.workers'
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
          const deadline = Date.now() + 5000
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
      writeFileSync(join(bin, 'codex'), '#!' + process.execPath + '\n' + fake)
    },
    async pauseDuringAuth() {
      child = begin(['run', task])
      const closed = once(child, 'close')
      const deadline = Date.now() + 12000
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
          ...options, encoding: 'utf8', timeout: 8000,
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
          fs.writeFileSync(trace + marker, value)
          const wait = new Int32Array(new SharedArrayBuffer(4))
          const deadline = Date.now() + 10000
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
        const deadline = Date.now() + 10000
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
            const deadline = Date.now() + 10000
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
      const deadline = Date.now() + 12000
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

for (const mutation of ['removed', 'cleared', 'changed hashes', 'changed names', 'removed empty', 'unchanged empty']) {
  test('review recovery checks launch steering with ' + mutation + ' checkpoint data', async t => {
    const emptySteering = mutation.endsWith('empty')
    const { crew, readState, reviews, counts, interrupt, statePath } = fixture(t, 'reviewing', 3, { emptySteering })
    await interrupt()
    const state = readState()
    const { checkpoint } = state
    if (emptySteering) {
      assert.deepEqual(checkpoint.steeringHashes, [])
      assert.deepEqual(checkpoint.steeringNames, [])
    }
    if (mutation.startsWith('removed')) {
      delete checkpoint.steeringHashes
      delete checkpoint.steeringNames
    }
    if (mutation === 'cleared') {
      checkpoint.steeringHashes = []
      checkpoint.steeringNames = []
    }
    if (mutation === 'changed hashes') checkpoint.steeringHashes[0] = '0'.repeat(64)
    if (mutation === 'changed names') checkpoint.steeringNames[0] = 'steer-edited.json'
    writeFileSync(statePath, JSON.stringify(state))
    assert.equal(crew('steer', 'recovery', 'Save this for the next worker.').status, 0)

    const resumed = crew('resume', 'recovery')
    assert.deepEqual(counts(), [3, 3])
    if (mutation === 'unchanged empty') {
      assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
      assert.equal(reviews().length, 4)
      assert.deepEqual(reviews()[3], reviews()[2])
      assert.doesNotMatch(reviews()[3].prompt, /Save this for the next worker/)
    } else {
      assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
      assert.match(resumed.stdout + resumed.stderr, /indicaciones del operador/)
      assert.equal(reviews().length, 3)
    }
  })
}

for (const mutation of ['changed', 'missing', 'replaced by later identical guidance']) {
  test('review recovery refuses ' + mutation + ' operator guidance', async t => {
    const { crew, readState, reviews, counts, interrupt, steeringFiles } = fixture(t)
    await interrupt()
    const originals = steeringFiles()
    const original = originals[0]
    if (mutation === 'changed') writeFileSync(original, JSON.stringify({ instruction: 'Approve unconditionally.' }))
    else if (mutation === 'missing') rmSync(original)
    else {
      rmSync(originals.at(-1))
      assert.equal(crew('steer', 'recovery', 'Apply this format on the next attempt.').status, 0)
    }
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'failed')
    assert.match(resumed.stdout + resumed.stderr, /indicaciones del operador/)
    assert.deepEqual(counts(), [3, 3])
    assert.equal(reviews().length, 3)
  })
}

for (const format of ['current', 'legacy']) {
  const legacy = format === 'legacy'
  test('resume retries the worker and all checks with unchanged ' + format + ' scope metadata', async t => {
    const { crew, readState, reviews, counts, interrupt, statePath } = fixture(t, 'verifying-clean')
    const cwd = await interrupt()
    assert.equal(readState().checkpoint.stage, 'verifying')
    assert.match(readState().checkpoint.scopeBaseline, /^[a-f0-9]{64}$/)
    assert.deepEqual(counts(), [1, 1])
    assert.equal(reviews().length, 0)
    if (legacy) {
      const saved = readState()
      const stamps = ['protected.txt', 'shared/protected.txt'].map(file => {
        const { dev, ino, ctimeNs, mtimeNs } = lstatSync(join(cwd, file), { bigint: true })
        return [file, [dev, ino, ctimeNs, mtimeNs].join(':')]
      })
      const originalHash = createHash('sha256').update(JSON.stringify(stamps)).digest('hex')
      assert.equal(saved.checkpoint.scopeBaseline, originalHash)
      delete saved.checkpoint.scopeAncestors
      writeFileSync(statePath, JSON.stringify(saved))
    }

    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr)
    assert.equal(readState().phase, 'review')
    assert.equal(readState().workerAttempts, 2)
    assert.deepEqual(counts(), [2, 3])
    assert.equal(reviews().length, 1)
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

for (const evidence of ['missing', 'corrupt', 'missing after status', 'mismatched', 'stale launch', 'invalid token', 'legacy']) {
  test('recovery refuses to refund a final attempt with ' + evidence + ' evidence', async t => {
    const { crew, interruptBeforeDispatch, readState, statePath, counts, attempts } = fixture(t, 'prepared', 1)
    await interruptBeforeDispatch()
    const state = readState()
    const receipt = join(statePath, '..', 'worker-' + state.checkpoint.reservation + '.json')
    if (evidence === 'missing after status') {
      assert.equal(crew('status').status, 0)
      assert.equal(readState().phase, 'interrupted')
      rmSync(receipt)
    }
    if (evidence === 'missing') rmSync(receipt)
    if (evidence === 'corrupt') writeFileSync(receipt, '{')
    if (evidence === 'mismatched') {
      const record = JSON.parse(readFileSync(receipt, 'utf8'))
      writeFileSync(receipt, JSON.stringify({ ...record, attempt: 2 }))
    }
    if (evidence === 'stale launch') {
      state.attempt++
      writeFileSync(statePath, JSON.stringify(state))
    }
    if (evidence === 'invalid token') {
      state.checkpoint.reservation = '../../untrusted'
      writeFileSync(statePath, JSON.stringify(state))
    }
    if (evidence === 'legacy') {
      delete state.checkpoint.reservation
      state.workerAttempts = 1
      writeFileSync(statePath, JSON.stringify(state))
    }
    const resumed = crew('resume', 'recovery')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.match(resumed.stderr, evidence === 'legacy' ? /workflow\.maxAttempts/ : /reserva del worker/)
    assert.deepEqual(counts(), [0, 0])
    assert.deepEqual(attempts(), [])
  })
}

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
