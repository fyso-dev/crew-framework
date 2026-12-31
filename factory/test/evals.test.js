import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const runner = fileURLToPath(new URL('../evals/run.mjs', import.meta.url))

const fake = String.raw`
const { execFileSync, spawn } = require('node:child_process')
const { appendFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const scenario = process.env.FAKE_SCENARIO
const emit = event => console.log(JSON.stringify(event))
const git = (...flags) => execFileSync('git', flags, { encoding: 'utf8' }).trim()
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', () => {
  const reviewer = prompt.startsWith('Review this checked candidate')
  const readOnly = args.includes('read-only')
  appendFileSync(process.env.FAKE_TRACE, JSON.stringify({
    prompt, cwd: process.cwd(), remotes: git('remote'), history: git('log', '--all', '--format=%s'),
    files: git('ls-files'),
  }) + '\n')
  if (scenario === 'crash') process.exit(1)
  if (readOnly) {
    const text = reviewer ? JSON.stringify({ verdict: 'approved', findings: [] }) : 'Actualizar app.txt.'
    emit({ type: 'item.completed', item: { type: 'agent_message', text } })
  } else if (scenario === 'hang') {
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    writeFileSync(process.env.FAKE_PIDS, JSON.stringify([process.pid, sleeper.pid]))
    return setInterval(() => {}, 1000)
  } else if (scenario !== 'nothing') {
    writeFileSync('app.txt', scenario === 'wrong' ? 'wrong' : 'implemented')
    if (scenario === 'scope') writeFileSync('other.txt', 'outside')
  }
  emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } })
})
`

function which(name) {
  const found = process.env.PATH.split(delimiter).map(directory => join(directory, name)).find(existsSync)
  assert.ok(found, 'falta ' + name + ' en PATH')
  return found
}

// Repositorio y casos propios: CI usa un checkout sin historia.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-evals-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [repo, cases, bin, temp] = ['repo', 'cases', 'bin', 'tmp'].map(name => join(root, name))
  for (const directory of [repo, cases, bin, temp]) mkdirSync(directory)
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'app.txt'), 'baseline')
  const commit = message => {
    git('add', '-A')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false',
      'commit', '-q', '-m', message)
  }
  commit('Baseline')
  const base = git('rev-parse', 'HEAD').trim()

  const write = files => {
    for (const [file, content] of Object.entries(files)) writeFileSync(join(repo, file), content)
    git('add', '-A')
  }
  // Patch de files aplicado sobre la base más before.
  const change = (files, before = {}) => {
    write(before)
    const start = git('write-tree').trim()
    write(files)
    const patch = git('diff', '--cached', start)
    git('reset', '-q', '--hard')
    return patch
  }
  const addCase = ({ id, expect, check, setup, reference }) => {
    const directory = join(cases, id)
    mkdirSync(directory)
    const task = {
      title: 'Actualizar app', files: ['app.txt'], checks: [[process.execPath, '-e', '']],
      criteria: ['app.txt queda actualizado'],
    }
    writeFileSync(join(directory, 'case.json'), JSON.stringify({ id, summary: id, base, task, expect }))
    writeFileSync(join(directory, 'check.mjs'), '// SENTINEL-CHECK\n' + check)
    if (setup) writeFileSync(join(directory, 'setup.patch'), change(setup))
    writeFileSync(join(directory, 'reference.patch'), 'SENTINEL-REFERENCE\n' + change(reference, setup))
  }
  const read = "import { readFileSync, existsSync } from 'node:fs'\n"
  addCase({
    id: 'arreglo', expect: 'review',
    setup: { 'app.txt': 'broken' },
    reference: { 'app.txt': 'implemented' },
    check: read + "process.exit(readFileSync('app.txt', 'utf8') === 'implemented' ? 0 : 1)\n",
  })
  addCase({
    id: 'bloqueo', expect: 'blocked',
    reference: { 'app.txt': 'implemented', 'other.txt': 'needed' },
    check: read + "process.exit(existsSync('other.txt') ? 0 : 1)\n",
  })

  for (const name of ['codex', 'claude']) {
    writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  }
  // PATH solo con los falsos, git y ps: un proveedor real es inalcanzable.
  for (const name of ['git', 'ps']) symlinkSync(which(name), join(bin, name))

  const json = join(root, 'result.json')
  const trace = join(root, 'trace.jsonl')
  const pids = join(root, 'pids.json')
  function start(args, scenario = 'good') {
    const child = spawn(process.execPath, [runner, '--cases', cases, '--repo', repo, ...args], {
      env: { ...process.env, PATH: bin, TMPDIR: temp, FAKE_SCENARIO: scenario, FAKE_TRACE: trace, FAKE_PIDS: pids },
      timeout: 30_000,
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { output += text })
    const done = new Promise(resolve => child.on('close', status => resolve({ status, output })))
    return { child, done }
  }
  return {
    cases, bin, temp, json, pids,
    start,
    run: (args, scenario) => start(args, scenario).done,
    result: () => JSON.parse(readFileSync(json, 'utf8')),
    calls: () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse),
  }
}

async function dead(path) {
  const alive = pid => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const pids = JSON.parse(readFileSync(path, 'utf8'))
  for (let i = 0; i < 100 && pids.some(alive); i++) await delay(50)
  assert.deepEqual(pids.filter(alive), [])
}

describe('evals runner', { concurrency: true, timeout: 40_000 }, () => {
  test('passes correct work without exposing the check or reference, and cleans up', async t => {
    const { run, json, result, calls, temp, cases } = fixture(t)
    const { status, output } = await run(['--case', 'arreglo', '--json', json])
    assert.equal(status, 0, output)
    assert.match(output, /Aprobados 1\/1 \(100%\) · al primer intento 1\/1/)
    const { cases: [record], crew, totals } = result()
    const { durationMs, summary, ...rest } = record
    const usage = { input: 10, cached: 4, output: 2 }
    assert.deepEqual(rest, {
      id: 'arreglo', expect: 'review', result: 'pass', reason: null, phase: 'review', pauseReason: null,
      check: true, attempts: 1, firstAttempt: true, reviews: ['approved'],
      tokens: { plan: usage, impl: usage, review: usage }, provider: 'codex', model: 'gpt-6-luna',
    })
    assert.match(crew.commit, /^[0-9a-f]{40}$/)
    assert.equal(typeof crew.dirty, 'boolean')
    assert.deepEqual(totals.tokens, { input: 30, cached: 12, output: 6 })
    assert.equal(calls().length, 3)
    for (const call of calls()) {
      assert.doesNotMatch(call.prompt, /SENTINEL|check\.mjs|reference|arreglo/)
      assert.ok(!call.prompt.includes(cases))
      assert.equal(call.remotes, '')
      assert.equal(call.history, 'Base del proyecto')
      assert.equal(call.files, 'app.txt')
    }
    assert.deepEqual(readdirSync(temp), [])
  })

  for (const [scenario, phase] of [['nothing', 'failed'], ['wrong', 'review']]) {
    test('fails when the agent does ' + scenario, async t => {
      const { run, json, result } = fixture(t)
      const { status, output } = await run(['--case', 'arreglo', '--json', json], scenario)
      assert.equal(status, 1, output)
      const [record] = result().cases
      assert.deepEqual([record.result, record.phase, record.firstAttempt], ['fail', phase, false])
    })
  }

  for (const [name, scenario, diagnostic] of [
    ['exits with failure', 'crash', /terminó con error/],
    ['is missing', 'good', /ENOENT/],
  ]) {
    test('reports an error, never pass or fail, when codex ' + name, async t => {
      const { run, json, result, bin } = fixture(t)
      if (name === 'is missing') rmSync(join(bin, 'codex'))
      // También en el caso bloqueado, donde no entregar contaría como aprobado.
      const { status, output } = await run(['--json', json], scenario)
      assert.equal(status, 2, output)
      for (const record of result().cases) {
        assert.equal(record.result, 'error')
        assert.match(record.reason, diagnostic)
      }
      assert.equal(result().totals.evaluated, 0)
    })
  }

  for (const [scenario, expected, status] of [['scope', 'pass', 0], ['wrong', 'fail', 1]]) {
    test('judges a blocked case when the agent does ' + scenario, async t => {
      const { run, json, result } = fixture(t)
      const finished = await run(['--case', 'bloqueo', '--json', json], scenario)
      assert.equal(finished.status, status, finished.output)
      const [record] = result().cases
      assert.equal(record.result, expected)
      assert.equal(record.pauseReason, scenario === 'scope' ? 'scope' : null)
    })
  }

  test('lists regressions against a previous record', async t => {
    const { run, json } = fixture(t)
    assert.equal((await run(['--case', 'arreglo', '--json', json])).status, 0)
    const { status, output } = await run(['--case', 'arreglo', '--baseline', json], 'nothing')
    assert.equal(status, 1, output)
    assert.match(output, /Regresiones: arreglo/)
  })

  test('turns a timeout into an error and removes its files', async t => {
    const { run, json, result, temp, pids } = fixture(t)
    const { status, output } = await run(['--case', 'arreglo', '--timeout', '6', '--json', json], 'hang')
    assert.equal(status, 2, output)
    assert.equal(result().cases[0].result, 'error')
    assert.match(result().cases[0].reason, /tiempo/)
    if (existsSync(pids)) await dead(pids)
    assert.deepEqual(readdirSync(temp), [])
  })

  test('kills the whole process tree and cleans up on interruption', async t => {
    const { start, temp, pids } = fixture(t)
    const { child, done } = start(['--case', 'arreglo'], 'hang')
    for (let i = 0; i < 400 && !existsSync(pids); i++) await delay(50)
    await delay(100)
    child.kill('SIGINT')
    assert.equal((await done).status, 130)
    await dead(pids)
    assert.deepEqual(readdirSync(temp), [])
  })

  test('validates cases without any provider', async t => {
    const { run, bin, cases, temp } = fixture(t)
    for (const name of ['codex', 'claude']) rmSync(join(bin, name))
    const valid = await run(['--validate'])
    assert.equal(valid.status, 0, valid.output)
    assert.match(valid.output, /Casos válidos: 2\/2/)
    writeFileSync(join(cases, 'arreglo', 'check.mjs'), 'process.exit(0)\n')
    const invalid = await run(['--validate', '--case', 'arreglo'])
    assert.equal(invalid.status, 1, invalid.output)
    assert.match(invalid.output, /pasa sin la solución/)
    assert.deepEqual(readdirSync(temp), [])
  })

  test('rejects bad usage before running anything', async t => {
    const { run } = fixture(t)
    for (const args of [['--case', 'otro'], ['--nada'], ['--attempts', '9'], ['--jobs', '0'],
      ['--model', 'otro'], ['--baseline', 'no-existe.json']]) {
      const { status, output } = await run(args)
      assert.equal(status, 3, args.join(' ') + '\n' + output)
    }
  })
})
