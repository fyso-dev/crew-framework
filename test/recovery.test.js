import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

function readReviews(trace) {
  if (!existsSync(trace)) return []
  // The last segment may still be in the middle of an append.
  return readFileSync(trace, 'utf8').split('\n').slice(0, -1)
    .filter(line => line.trim()).map(JSON.parse)
}

const fake = String.raw`
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
${readReviews.toString()}
const trace = process.env.RECOVERY_TRACE
const emit = event => console.log(JSON.stringify(event))
const message = text => emit({ type: 'item.completed', item: { type: 'agent_message', text } })
let prompt = ''
process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk })
process.stdin.on('end', () => {
  if (prompt.startsWith('Review this checked candidate')) {
    const previous = readReviews(trace)
    const invocation = previous.filter(row => row.role === 'review').length + 1
    const content = readFileSync('app.txt', 'utf8')
    const { candidate } = JSON.parse(prompt.split('\n').at(-1))
    appendFileSync(trace, JSON.stringify({ role: 'review', cwd: process.cwd(), candidate, content }) + '\n')
    if (invocation === 3) return setInterval(() => {}, 1000)
    const findings = invocation < 3 ? [{ path: 'app.txt', line: 1, message: 'Revise the draft.' }] : []
    message(JSON.stringify({ verdict: findings.length ? 'changes-requested' : 'approved', findings }))
    emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 1 } })
  } else if (process.argv.includes('read-only')) {
    message('Update app.txt and verify the result.')
    emit({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 2 } })
  } else {
    const attempt = process.env.RECOVERY_TRACE + '.workers'
    const count = existsSync(attempt) ? readFileSync(attempt, 'utf8').length + 1 : 1
    appendFileSync(attempt, 'w')
    writeFileSync('app.txt', 'worker ' + count)
    emit({ type: 'turn.completed' })
  }
})
`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-recovery-test-'))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const trace = join(root, 'trace')
  const task = join(root, 'task.json')
  const runs = join(repo, '.git', 'crew-runs')
  const readState = () => JSON.parse(readFileSync(join(runs, 'recovery', 'state.json'), 'utf8'))
  const reviews = () => readReviews(trace)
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
  writeFileSync(join(repo, 'app.txt'), 'baseline')
  git('add', 'app.txt')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  writeFileSync(join(bin, 'codex'), '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  writeFileSync(task, JSON.stringify({
    id: 'recovery', title: 'Update app', files: ['app.txt'],
    checks: [[process.execPath, '-e', 'require("node:fs").appendFileSync(process.env.RECOVERY_TRACE + ".checks", "c")']],
    workflow: { mode: 'auto', maxAttempts: 3, criteria: ['Update app.txt'] },
  }))
  const options = {
    cwd: repo,
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH, RECOVERY_TRACE: trace },
  }
  const crew = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { ...options, encoding: 'utf8', timeout: 8000 })
    assert.ifError(result.error)
    return result
  }
  return {
    crew, readState, reviews,
    counts: () => ['workers', 'checks'].map(type => readFileSync(trace + '.' + type, 'utf8').length),
    async interruptReview() {
      child = spawn(process.execPath, [cli, 'run', task], { ...options, stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      const exited = once(child, 'exit')
      const deadline = Date.now() + 12000
      while (reviews().length < 3 && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
        await delay(25)
      }
      if (existsSync(join(runs, 'recovery', 'state.json'))) cwd = readState().workspace.cwd
      assert.equal(reviews().length, 3,
        `third review started (Crew exit code: ${child.exitCode}, signal: ${child.signalCode})\n${stderr}`)
      assert.equal(child.kill('SIGKILL'), true)
      assert.equal((await exited)[1], 'SIGKILL')
      return cwd
    },
  }
}

for (const mutation of ['none', 'worktree', 'index']) {
  test('review recovery at the worker limit with ' + mutation + ' mutation', async t => {
    const { crew, readState, reviews, counts, interruptReview } = fixture(t)
    const cwd = await interruptReview()
    assert.equal(readState().checkpoint.stage, 'reviewing')
    assert.equal(readState().checkpoint.attempt, 3)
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
