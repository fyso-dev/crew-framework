import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeFakeCli } from '../test-support/fake-cli.js'

// Real git, except that one status call of the worktree also reads a file that exists
// only during that call: the file named in the flash marker.
const flashingGit = git => `#!/bin/sh
flash="$CREW_SUPERVISION_FIXTURE/flash"
case " $* " in
  *" status "*)
    if [ -f "$flash" ]; then
      path=$(cat "$flash")
      [ -f "$path" ] && cp -p "$path" "$flash.saved"
      echo flashed > "$path"
      ${git} "$@"
      code=$?
      if [ -f "$flash.saved" ]; then mv "$flash.saved" "$path"; else rm "$path"; fi
      rm "$flash"
      exit $code
    fi
esac
exec ${git} "$@"
`

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const id = 'supervision'
const timeout = 10_000

function providerAlive(pid) {
  try {
    process.kill(pid, 0)
    // A container's PID 1 can retain a dead orphan as a zombie.
    return process.platform !== 'linux' ||
      !/^State:\s+Z\b/m.test(readFileSync('/proc/' + pid + '/status', 'utf8'))
  } catch (error) {
    if (error.code === 'ESRCH' || error.code === 'ENOENT') return false
    throw error
  }
}

// The simulated provider deliberately emits no activity about its edits. It can
// only report completion after the test releases its current attempt.
const provider = String.raw`
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

${providerAlive}

const control = process.env.CREW_SUPERVISION_FIXTURE
const marker = name => join(control, name)
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', () => {
  const trace = marker('invocations.jsonl')
  const calls = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : []
  const attempt = calls.length + 1
  const previous = calls.at(-1)
  const previousAlive = Boolean(previous && providerAlive(previous.pid))
  writeFileSync('test/allowed.txt', 'attempt ' + attempt + '\n')
  writeFileSync('test/new.txt', 'untracked test content\n')
  appendFileSync(trace, JSON.stringify({ attempt, pid: process.pid, cwd: process.cwd(), prompt, previousAlive }) + '\n')

  let changedEngine = false
  const timer = setInterval(() => {
    if (!existsSync(control) || existsSync(marker('cleanup'))) {
      clearInterval(timer)
    } else if (attempt === 1 && !changedEngine && existsSync(marker('change-engine'))) {
      writeFileSync('src/engine.js', 'unapproved engine edit\n')
      changedEngine = true
    } else if (existsSync(marker('finish-' + attempt))) {
      clearInterval(timer)
      if (existsSync(marker('leave'))) writeFileSync(readFileSync(marker('leave'), 'utf8'), 'left behind\n')
      writeFileSync(marker('completed-' + attempt), '')
      writeFileSync(1, '{"type":"turn.completed"}\n')
    }
  }, 20)
})
`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-supervision-'))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const control = join(root, 'control')
  const jobs = []
  const marker = name => join(control, name)
  const signal = name => writeFileSync(marker(name), '')
  const marked = name => existsSync(marker(name))

  t.after(async () => {
    if (existsSync(control)) signal('cleanup')
    for (const job of jobs) if (!job.result) job.child.kill()
    try {
      await waitFor(() => jobs.every(job => job.result), 'fixture commands to stop')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  for (const directory of [repo, bin, control]) mkdirSync(directory)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  env.PATH = bin + delimiter + env.PATH
  env.TMPDIR = root
  env.CREW_SUPERVISION_FIXTURE = control
  const options = { cwd: repo, env, encoding: 'utf8', timeout, stdio: 'pipe' }
  const git = (...args) => execFileSync('git', args, options)

  git('init', '-b', 'main')
  mkdirSync(join(repo, 'test'))
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'test', 'allowed.txt'), 'initial\n')
  writeFileSync(join(repo, 'src', 'engine.js'), 'engine baseline\n')
  git('add', 'test', 'src')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Baseline')

  writeFakeCli(join(bin, 'codex'), provider)
  const task = join(root, 'task.json')
  writeFileSync(task, JSON.stringify({
    id,
    title: 'Supervise acceptance fixture',
    files: ['test/allowed.txt', 'test/new.txt'],
    provider: 'codex',
    model: 'gpt-6-luna',
    checks: [[process.execPath, '-e',
      'require("node:fs").appendFileSync(process.argv[1], process.cwd() + "\\n")', marker('checks')]],
  }))

  function command(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], options)
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  }

  function start(...args) {
    const child = spawn(process.execPath, [cli, ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const job = { child, stdout: '', stderr: '' }
    child.stdout.setEncoding('utf8').on('data', chunk => { job.stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { job.stderr += chunk })
    child.once('error', error => { job.error = error })
    child.once('close', (code, signal) => { job.result = { code, signal } })
    jobs.push(job)
    return job
  }

  function invocations() {
    if (!marked('invocations.jsonl')) return []
    return readFileSync(marker('invocations.jsonl'), 'utf8').split('\n').slice(0, -1).map(JSON.parse)
  }

  return { bin, git, task, command, start, signal, marked, marker, invocations }
}

async function waitFor(predicate, label) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const result = predicate()
    if (result) return result
    await delay(20)
  }
  assert.fail('Timed out waiting for ' + label)
}

async function finished(job, label) {
  const result = await waitFor(() => job.result, label)
  assert.ifError(job.error)
  return result
}

function succeeded(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

function reported(output, phase) {
  return output.split('\n').find(line => line.includes('  ' + id + '  ' + phase + '  '))
}

test('watch detects quiet out-of-scope edits and stops the attempt before checks', async t => {
  const { git, task, command, start, signal, marked, marker, invocations } = fixture(t)
  const observer = start('watch')
  const run = start('run', task)
  const first = await waitFor(() => invocations()[0], 'quiet provider in its worktree')
  const watcher = start('watch', id)
  const plan = await waitFor(() => reported(watcher.stdout, 'plan'), 'approved plan')
  assert.match(plan, /\["test\/allowed\.txt","test\/new\.txt"\].*codex.*gpt-6-luna/)
  signal('change-engine')

  const deviation = await waitFor(() => reported(watcher.stdout, 'out-of-scope'), 'live scope violation')
  assert.match(deviation, /src\/engine\.js/)
  assert.match(reported(watcher.stdout, 'scope'), /test\/new\.txt/)
  assert.equal(marked('completed-1'), false)
  assert.equal(marked('checks'), false)

  assert.equal((await finished(watcher, 'watch to stop at pause')).code, 0, watcher.stderr)
  assert.match(watcher.stdout, /pause-requested[^\n]*\n[\s\S]*\bpaused\b/)
  assert.notEqual((await finished(run, 'out-of-scope attempt to stop')).code, 0)
  assert.match(succeeded(command('status')), /supervision  paused\b/)
  assert.equal(readFileSync(join(first.cwd, 'src', 'engine.js'), 'utf8'), 'unapproved engine edit\n')

  const diff = succeeded(command('diff', id))
  assert.match(diff, /src\/engine\.js/)
  assert.match(diff, /test\/new\.txt/)
  assert.match(diff, /^\+untracked test content$/m)

  const blocked = command('resume', id)
  assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr)
  assert.equal(invocations().length, 1)
  assert.equal(marked('checks'), false)

  const correction = 'Keep the requested tests in the existing worktree.'
  succeeded(command('steer', id, correction))
  git('-C', first.cwd, 'restore', 'src/engine.js')
  const resumed = start('resume', id)
  const retry = await waitFor(() => invocations()[1], 'corrected attempt')
  assert.equal(retry.cwd, first.cwd)
  assert.ok(retry.prompt.includes(correction))
  assert.deepEqual(JSON.parse(retry.prompt.trim().split('\n').at(-1)).files, ['test/allowed.txt', 'test/new.txt'])
  signal('finish-2')
  assert.equal((await finished(resumed, 'corrected attempt to finish')).code, 0, resumed.stdout + resumed.stderr)
  assert.equal(readFileSync(marker('checks'), 'utf8'), first.cwd + '\n')

  const review = await waitFor(() => reported(observer.stdout, 'review'), 'global watch after recovery')
  assert.ok(review.includes(first.cwd))
  assert.ok(reported(observer.stdout, 'out-of-scope'))
  assert.ok(reported(observer.stdout, 'paused'))
  assert.ok(reported(observer.stdout, 'steered')?.includes(correction))
  assert.equal(observer.result, undefined, 'global watch keeps following runs')
  observer.child.kill('SIGINT')
  await finished(observer, 'global watch to stop')
  assert.ok(reported(succeeded(command('watch', id)), 'review'))
})

async function running(t) {
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const f = fixture(t)
  writeFileSync(join(f.bin, 'git'), flashingGit(realGit), { mode: 0o755 })
  const run = f.start('run', f.task)
  const { cwd } = await waitFor(() => f.invocations()[0], 'provider in its worktree')
  const watcher = f.start('watch', id)
  await waitFor(() => reported(watcher.stdout, 'scope'), 'the first read of the worker changes')
  // Resolves once one status call saw the file, which is gone again by then.
  const flash = async path => {
    writeFileSync(f.marker('flash'), path)
    await waitFor(() => !f.marked('flash'), 'one read of ' + path)
  }
  const pausedFor = async path => {
    const deviation = await waitFor(() => reported(watcher.stdout, 'out-of-scope'), 'scope violation')
    assert.ok(deviation.includes(path), deviation)
    assert.notEqual((await finished(run, 'attempt to stop')).code, 0)
    assert.match(succeeded(f.command('status')), /supervision  paused\b/)
    assert.equal(f.marked('checks'), false)
  }
  return { ...f, cwd, run, watcher, flash, pausedFor }
}

test('a new file outside the scope pauses only when a second read still finds it', async t => {
  await t.test('a temporary sibling that one read saw does not, until it is seen again', async t => {
    const { flash, pausedFor, watcher, run, signal } = await running(t)
    const temporary = 'test/allowed.txt.tmp.57659.c5f5dae7d8b3'
    await flash(temporary)
    // A later read proves that the monitor is still watching.
    await flash('test/new.txt.tmp.57659.0b1e6a2c9f44')
    await delay(600)
    assert.equal(reported(watcher.stdout, 'out-of-scope'), undefined)
    assert.doesNotMatch(watcher.stdout, /\.tmp\./)
    assert.equal(run.result, undefined)
    await flash(temporary)
    await pausedFor(temporary)
  })

  await t.test('one that stays does, in a new directory too', async t => {
    const { cwd, pausedFor } = await running(t)
    mkdirSync(join(cwd, 'src', 'new'))
    writeFileSync(join(cwd, 'src', 'new', 'module.txt'), 'outside\n')
    await pausedFor('src/new/module.txt')
  })

  await t.test('a protected file changed for a single read pauses at once', async t => {
    const { flash, pausedFor } = await running(t)
    await flash('src/engine.js')
    await pausedFor('src/engine.js')
  })

  await t.test('one left by a worker that ends at once pauses before the checks', async t => {
    const { pausedFor, marker, signal } = await running(t)
    writeFileSync(marker('leave'), 'src/left.txt')
    signal('finish-1')
    await pausedFor('src/left.txt')
  })
})

test('recovers a crashed supervisor with its instruction and reserves only one resume', async t => {
  const { task, command, start, signal, marked, marker, invocations } = fixture(t)
  const run = start('run', task)
  const first = await waitFor(() => invocations()[0], 'first provider')
  succeeded(command('pause', id))
  assert.equal((await finished(run, 'operator pause')).code, 0, run.stdout + run.stderr)
  assert.ok(reported(run.stdout, 'pause-requested'))
  assert.ok(reported(run.stdout, 'paused'))
  assert.equal(marked('checks'), false)

  const correction = 'Preserve the candidate during supervision.'
  succeeded(command('steer', id, correction))
  const resumed = start('resume', id)
  const interrupted = await waitFor(() => invocations()[1], 'second provider')
  assert.equal(interrupted.cwd, first.cwd)
  assert.ok(interrupted.prompt.includes(correction))
  assert.equal(resumed.child.kill('SIGKILL'), true)
  assert.equal((await finished(resumed, 'abrupt supervisor exit')).signal, 'SIGKILL')
  assert.match(succeeded(command('status')), /supervision  interrupted\b/)
  assert.equal(marked('completed-2'), false)
  assert.equal(marked('checks'), false)

  const replacement = start('resume', id)
  const final = await waitFor(() => invocations()[2], 'replacement provider')
  const duplicate = command('resume', id)
  assert.notEqual(duplicate.status, 0, duplicate.stdout + duplicate.stderr)
  assert.equal(invocations().length, 3)
  assert.equal(final.cwd, first.cwd)
  assert.ok(final.prompt.includes(correction))
  assert.equal(final.previousAlive, false, 'the interrupted provider stopped before replacement')

  signal('finish-3')
  assert.equal((await finished(replacement, 'replacement attempt to finish')).code, 0,
    replacement.stdout + replacement.stderr)
  assert.ok(reported(replacement.stdout, 'review'))
  assert.equal(readFileSync(marker('checks'), 'utf8'), first.cwd + '\n')
  assert.equal(invocations().length, 3)
})
