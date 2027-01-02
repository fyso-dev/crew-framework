import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { judge } from '../evals/lib/replay-verdict.mjs'
import { writeFakeCli } from '../test-support/fake-cli.js'

const script = fileURLToPath(new URL('../evals/pull-request.mjs', import.meta.url))

// Codex simulado: el veredicto de cada revisión sale de VERDICTS; el último se repite.
const codex = String.raw`
const fs = require('node:fs')
const dir = process.env.FAKE_DIR
const args = process.argv.slice(2)
const emit = event => console.log(JSON.stringify(event))
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', () => {
  const review = prompt.startsWith('Review this checked candidate')
  const readOnly = args.includes('read-only')
  if (!args.includes('--ephemeral')) emit({ type: 'thread.started', thread_id: '00000001-0000-4000-8000-000000000000' })
  if (!readOnly) fs.appendFileSync('src/app.txt', 'fixed\n')
  if (readOnly) {
    let text = 'Correct the finding.'
    if (review) {
      const log = dir + '/reviews'
      const visit = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0
      fs.appendFileSync(log, 'x')
      const verdicts = process.env.VERDICTS.split(',')
      const verdict = verdicts[Math.min(visit, verdicts.length - 1)]
      if (verdict === 'fail') {
        emit({ type: 'turn.failed', error: { message: 'unexpected failure' } })
        process.exitCode = 1
        return
      }
      const findings = verdict === 'approved' ? [] : [{ path: 'src/app.txt',line: 1, message: 'Finding ' + (visit + 1) }]
      text = JSON.stringify({ verdict, findings })
    }
    emit({ type: 'item.completed', item: { type: 'agent_message', text } })
  }
  emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })
})
`

function replay(t, verdicts) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-pr-eval-test-')))
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5 }))
  const source = join(temp, 'source')
  const bin = join(temp, 'bin')
  // Un proyecto cualquiera: sus fuentes no están en las carpetas de Crew.
  mkdirSync(join(source, 'src'), { recursive: true })
  mkdirSync(bin)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: source, encoding: 'utf8' }).trim()
  const commit = content => {
    writeFileSync(join(source, 'src', 'app.txt'), content)
    git('add', '-A')
    git('commit', '-qm', 'Change')
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  writeFileSync(join(source, 'src', 'check.mjs'), '')
  const base = commit('base\n')
  const head = commit('feature\n')
  commit('the later fix\n')
  writeFakeCli(join(bin, 'codex'), codex)
  writeFileSync(join(temp, 'pr.json'), JSON.stringify({ title: 'Add the feature', body: 'It adds it.' }))
  const json = join(temp, 'result.json')
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, FAKE_DIR: temp, TMPDIR: temp, VERDICTS: verdicts }
  delete env.NODE_TEST_CONTEXT
  const run = spawnSync(process.execPath, [script, '--number', '7', '--base', base, '--head', head,
    '--branch', 'feat/item', '--repository', 'owner/repo', '--metadata', join(temp, 'pr.json'),
    '--check', 'src/check.mjs', '--repo', source, '--json', json], { env, encoding: 'utf8', timeout: 90_000 })
  const output = run.stdout + run.stderr
  assert.ok(existsSync(json), output)
  return { code: run.status, output, head, record: JSON.parse(readFileSync(json, 'utf8')) }
}

const verdicts = record => record.rounds.map(round => round.verdict)

test('a correction followed by an approval converges and nothing is pushed', t => {
  const { code, output, head, record } = replay(t, 'changes-requested,approved')
  assert.equal(code, 0, output)
  assert.equal(record.converged, true)
  assert.equal(record.phase, 'review')
  assert.deepEqual(verdicts(record), ['changes-requested', 'approved'])
  assert.equal(record.rounds[0].findings[0].message, 'Finding 1')
  assert.equal(record.workerLaunches, 1)
  assert.equal(record.remoteHead, head)
  assert.equal(record.pushAttempted, false)
  assert.ok(record.tokens.review.input > 0)
})

test('findings in every review stop at maxReturns without converging', t => {
  const { code, output, record } = replay(t, 'changes-requested')
  assert.equal(code, 1, output)
  assert.equal(record.converged, false)
  assert.equal(record.pauseReason, 'flow-returns-exhausted')
  assert.match(record.reason, /maxReturns/)
  assert.equal(record.rounds.length, 3)
})

test('an approval without corrections or a failed provider is not judged', t => {
  for (const script of ['approved', 'fail']) {
    const { code, output, record } = replay(t, script)
    assert.equal(code, 2, output)
    assert.equal(record.converged, false)
    assert.ok(record.reason)
  }
})

test('an infrastructure pause after requested changes is not a failure to converge', () => {
  const record = pauseReason => ({ rounds: [{ verdict: 'changes-requested' }], workerLaunches: 0, pauseReason })
  const code = pauseReason => judge({}, { phase: 'paused' }, record(pauseReason))[0]
  for (const reason of ['worker-spawn-failed', 'worker-launch-interrupted', 'workspace']) assert.equal(code(reason), 2, reason)
  assert.equal(code('flow-returns-exhausted'), 1)
})

test('wrong usage ends with 3', () => {
  assert.equal(spawnSync(process.execPath, [script, '--number', '7']).status, 3)
})
