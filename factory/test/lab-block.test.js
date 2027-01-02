import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../evals/lab/block.mjs', import.meta.url))
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-lab-block-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = join(root, 'manifest.json')
  const out = join(root, 'results')
  return {
    root, manifest, out,
    write(variants) {
      writeFileSync(manifest, JSON.stringify({ version: 1, variants }))
    },
    run(...flags) {
      const response = spawnSync(process.execPath, [cli, '--manifest', manifest, '--out', out, ...flags], {
        cwd: root, encoding: 'utf8', timeout: 15000,
      })
      if (response.error) throw response.error
      return response
    },
  }
}

test('a block waits for every execution, keeps failures, and then evaluates successful variants in order', t => {
  const { root, out, write, run } = fixture(t)
  const program = join(root, 'fixture program.mjs')
  const argument = '$(touch unexpected-file); *'
  const ids = ['first', 'failed', 'missing', 'terminated', 'exec-only', 'evaluate-failed', 'last']
  writeFileSync(program, `
    import assert from 'node:assert/strict'
    import { appendFileSync, readFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { setTimeout as delay } from 'node:timers/promises'
    const [exit, literal] = process.argv.slice(2)
    const { CREW_LAB_BLOCK_DIR: root, CREW_LAB_CASE_DIR: cwd, CREW_LAB_VARIANT_ID: id, CREW_LAB_PHASE: phase } = process.env
    assert.equal(process.cwd(), cwd)
    assert.equal(join(root, id), cwd)
    assert.equal(literal, ${JSON.stringify(argument)})
    if (phase === 'evaluate') {
      for (const expected of ${JSON.stringify(ids)}) {
        const receipt = JSON.parse(readFileSync(join(root, expected, 'exec.json'), 'utf8'))
        assert.ok(['passed', 'failed'].includes(receipt.status))
      }
    } else {
      assert.equal(phase, 'exec')
      await delay(25)
    }
    appendFileSync(join(root, 'timeline.log'), phase + ':' + id + '\\n')
    console.log(phase + ' stdout for ' + id)
    console.error(phase + ' stderr for ' + id)
    if (exit === 'signal') process.kill(process.pid, 'SIGTERM')
    else process.exitCode = Number(exit)
  `)
  const command = status => [process.execPath, program, status, argument]
  write([
    { id: 'first', exec: command('0'), evaluate: command('0') },
    { id: 'failed', exec: command('7'), evaluate: command('0') },
    { id: 'missing', exec: [join(root, 'missing-command')], evaluate: command('0') },
    { id: 'terminated', exec: command('signal'), evaluate: command('0') },
    { id: 'exec-only', exec: command('0') },
    { id: 'evaluate-failed', exec: command('0'), evaluate: command('9') },
    { id: 'last', exec: command('0'), evaluate: command('0') },
  ])

  const result = run('--json')
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stderr, '')
  const report = readJson(join(out, 'block.json'))
  assert.deepEqual(JSON.parse(result.stdout), report)
  assert.equal(report.ok, false)
  assert.deepEqual(report.summary, {
    executed: { passed: 4, failed: 3 }, evaluated: { passed: 2, failed: 1, skipped: 4 },
  })
  assert.deepEqual(report.variants.map(row => row.id), ids)
  assert.deepEqual(readFileSync(join(out, 'timeline.log'), 'utf8').trim().split('\n'), [
    'exec:first', 'exec:failed', 'exec:terminated', 'exec:exec-only', 'exec:evaluate-failed', 'exec:last',
    'evaluate:first', 'evaluate:evaluate-failed', 'evaluate:last',
  ])

  for (const [id, exitCode, signal] of [['failed', 7, null], ['missing', null, null], ['terminated', null, 'SIGTERM']]) {
    const receipt = readJson(join(out, id, 'exec.json'))
    assert.equal(receipt.exitCode, exitCode)
    assert.equal(receipt.signal, signal)
    assert.deepEqual(readJson(join(out, id, 'evaluate.json')), { status: 'skipped', reason: 'exec-failed' })
    assert.equal(existsSync(join(out, id, 'evaluate.stdout.log')), false)
  }
  assert.equal(readJson(join(out, 'missing', 'exec.json')).error, 'ENOENT')
  assert.match(readFileSync(join(out, 'failed', 'exec.stderr.log'), 'utf8'), /exec stderr for failed/)
  assert.deepEqual(readJson(join(out, 'exec-only', 'evaluate.json')), { status: 'skipped', reason: 'not-configured' })
  assert.equal(readJson(join(out, 'evaluate-failed', 'evaluate.json')).exitCode, 9)
  assert.equal(existsSync(join(out, 'first', 'unexpected-file')), false)
  assert.equal(statSync(out).mode & 0o777, 0o700)
  assert.equal(statSync(join(out, 'first')).mode & 0o777, 0o700)
  for (const path of ['block.json', 'first/exec.json', 'first/exec.stdout.log', 'first/evaluate.stderr.log']) {
    assert.equal(statSync(join(out, path)).mode & 0o777, 0o600)
  }
  for (const { exec, evaluate } of report.variants) {
    assert.ok(Number.isSafeInteger(exec.elapsedMs) && exec.elapsedMs >= 0)
    assert.ok(Date.parse(exec.finishedAt) <= Date.parse(report.executionFinishedAt))
    if (evaluate.status !== 'skipped') assert.ok(Date.parse(evaluate.startedAt) >= Date.parse(report.executionFinishedAt))
  }
})

test('complete blocks succeed and the default CLI output points to the report', t => {
  const { out, write, run } = fixture(t)
  write([{ id: 'baseline.v1', exec: [process.execPath, '-e', 'console.log("ok")'] }])
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes(join(out, 'block.json')))
  assert.equal(readJson(join(out, 'block.json')).ok, true)
  assert.equal(readFileSync(join(out, 'baseline.v1', 'exec.stdout.log'), 'utf8').trim(), 'ok')
})

test('invalid manifests and reused output directories are rejected before starting any command', t => {
  const { out, write, run } = fixture(t)
  const exec = [process.execPath, '-e', 'console.log("must not run")']
  for (const variants of [
    [], [{ id: 'same', exec }, { id: 'Same', exec }], [{ id: '../outside', exec }],
    [{ id: 'safe', exec: [] }], [{ id: 'safe', exec, evaluate: 'node script.mjs' }],
    [{ id: 'safe', exec, shell: true }],
  ]) {
    write(variants)
    assert.equal(run().status, 2)
    assert.equal(existsSync(out), false)
  }
  mkdirSync(out)
  writeFileSync(join(out, 'keep'), 'untouched')
  write([{ id: 'safe', exec }])
  const result = run()
  assert.equal(result.status, 2)
  assert.equal(readFileSync(join(out, 'keep'), 'utf8'), 'untouched')
  assert.equal(existsSync(join(out, 'safe')), false)
})
