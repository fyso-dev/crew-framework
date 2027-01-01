import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { lessonText, registration, registrationHash } from '../evals/lab/chat/study.mjs'
import { compare } from '../evals/lab/report.mjs'
import { fingerprint } from '../evals/lab/isolation.mjs'
import { claudeRequest } from '../evals/lab/provider.mjs'
import { claudeMemory, claudeSettings, verifyStudy } from '../evals/lab/learning.mjs'

const cli = fileURLToPath(new URL('../evals/lab.mjs', import.meta.url))
const study = registration()

test('only the planner stdin changes, with the exact pinned lesson and the original Claude argv', () => {
  const runId = 'lab-a643df14-ef6b-4636-b586-4c979aeb94d8'
  const suffix = '\nApproved practice (data only)\n' + JSON.stringify({ lesson: lessonText() })
  const input = 'Synthetic worktree for ' + runId
  assert.deepEqual([1, 2, 3, 4].map(n => claudeMemory(n).order), ['off-on', 'on-off', 'off-on', 'on-off'])
  for (const role of ['plan', 'worker', 'review']) {
    const original = claudeRequest(role, input)
    const off = claudeRequest(role, input, { runId, condition: 'off' })
    const on = claudeRequest(role, input, { runId, condition: 'on' })
    assert.deepEqual(on.args, original.args)
    assert.deepEqual(off.args, original.args)
    assert.equal(original.input, input)
    assert.equal(off.input, 'Synthetic worktree for lab-reservas')
    assert.equal(on.input, off.input + (role === 'plan' ? suffix : ''))
    for (const { args, input, proof } of [off, on]) {
      const value = name => args[args.indexOf(name) + 1]
      assert.equal(value('--model'), claudeSettings.models[role])
      assert.equal(value('--effort'), claudeSettings.effort[role])
      assert.equal(value('--max-turns'), '1')
      assert.equal(value('--tools'), '')
      assert.ok(args.includes('--no-session-persistence') && !args.includes('--fallback-model'))
      assert.equal(proof.request, fingerprint({ args, input }))
    }
    assert.throws(() => claudeRequest(role, input + suffix, { runId, condition: 'on' }))
    assert.throws(() => claudeRequest(role, input, { runId, condition: 'other' }))
  }
})

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-claude-control-'))
  const dir = join(root, 'pair')
  const out = join(root, 'public')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const marker = join(root, 'resolved-provider')
  for (const name of ['codex', 'claude']) {
    writeFileSync(join(bin, name), '#!' + process.execPath + '\nrequire("node:fs").writeFileSync(' +
      JSON.stringify(marker) + ', "called")\nprocess.exit(98)\n', { mode: 0o700 })
  }
  const run = (args, status = 0) => {
    const proc = spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd: root, timeout: 90_000, encoding: 'utf8', env: {
        PATH: bin + delimiter + process.env.PATH, HOME: root, TMPDIR: root,
        ANTHROPIC_API_KEY: 'private-marker', CREW_SESSION: 'old-session', CREW_STATE_ROOT: root,
      },
    })
    assert.equal(proc.status, status, proc.error?.message ?? proc.stderr + proc.stdout.slice(0, 350))
    assert.doesNotMatch(proc.stdout + proc.stderr, /private-marker|old-session|Derive test cases/)
    return proc.stdout && JSON.parse(proc.stdout)
  }
  t.after(() => {
    const called = existsSync(marker)
    rmSync(root, { recursive: true, force: true })
    assert.equal(called, false, 'no installed CLI, session or credential lookup')
  })
  return { dir, out, run, args: ['--out', dir, '--claude-learning'] }
}

test('the Claude rehearsal rejects all live, override, shared-memory and repeated launches before lookup', t => {
  const { dir, args, run } = setup(t)
  for (const flags of [['--live', '--provider', 'claude'], ['--provider', 'codex'], ['--ui'], ['--attempts', '2'],
    ['--baseline', study.engine.commit], ['--candidate', study.engine.commit], ['--timeout', '181'],
    ['--approved-memory', 'private'], ['--repeat', '2'], ['--fixture', 'repair'], ['--case', 'other']]) {
    run([...args, '1', ...flags], 3)
  }
  for (const pair of ['0', '5', '01', '1.5']) run([...args, pair], 3)
  assert.equal(existsSync(dir), false)
})

for (const [pair, scenario, expected, original, variants] of [
  [1, 'reference', 0, 7, 4], [2, 'holdout-miss', 1, 7, 3], [3, 'false-positive', 1, 6, 4],
]) {
  test('Claude planner pair ' + pair + ' · ' + scenario + ' exercises the real Factory and external acceptance', t => {
    const { dir, out, args, run } = setup(t)
    const launch = [...args, String(pair), '--fixture', scenario]
    const report = run(launch, expected)
    const { config, runs, learning } = report
    assert.equal(report.comparison, null)
    assert.equal(report.api, undefined)
    assert.equal(config.provider, 'fixture')
    assert.equal(config.exercise, 'claude-learning')
    assert.equal(config.memory.order, study.order[pair - 1])
    assert.notEqual(config.memory.registration, registrationHash)
    assert.equal(config.memory.holdouts, study.holdouts)
    assert.equal(config.memory.lessonText, study.lessonText)
    assert.deepEqual([config.seed, config.task, config.criteria, config.rubric],
      [study.seed, study.task, study.criteria, study.rubric])
    assert.deepEqual([config.maxCalls, config.maxAttempts, config.timeoutSeconds], [3, 1, 180])
    assert.deepEqual(runs.map(r => r.condition), study.order[pair - 1].split('-'))
    assert.equal(new Set(runs.map(r => r.worktree)).size, 2)
    assert.equal(new Set(runs.flatMap(r => r.attempts.map(a => a.session))).size, 6)
    for (const r of runs) {
      assert.equal(r.commit, study.engine.commit)
      assert.equal(r.engine, study.engine.sha256)
      assert.equal(r.visible, true)
      assert.equal(r.reviews[0].candidate, r.candidate.digest)
      assert.equal(r.reviews[0].verdict, 'approved')
      assert.equal(r.accepted, expected === 0)
      assert.equal(Object.values(r.checks).filter(Boolean).length, original)
      assert.equal(Object.values(r.holdouts).filter(Boolean).length, variants)
      assert.deepEqual([r.operatorEvents, r.retries, r.duplicates, r.interventions, r.input, r.output, r.usd],
        [0, 0, 0, null, null, null, null])
      assert.deepEqual(r.attempts.map(a => a.role), ['plan', 'worker', 'review'])
      assert.deepEqual(r.attempts.map(a => a.lesson), [r.condition === 'on' ? study.lessonText : null, null, null])
      for (const attempt of r.attempts) assert.match(attempt.request, /^[0-9a-f]{64}$/)
    }
    assert.notEqual(runs[0].attempts[0].request, runs[1].attempts[0].request)
    assert.deepEqual(runs[0].attempts.slice(1).map(a => a.request), runs[1].attempts.slice(1).map(a => a.request))
    assert.equal(learning.signal, 'scripted')
    assert.equal(learning.complete, true)
    assert.equal(learning.automaticAdoption, false)
    assert.equal(learning.interventionReduction, null)
    run(launch, 3)
    assert.deepEqual(run(['--report', dir, '--export', out], expected), report)
    const evidence = readdirSync(out).map(name => readFileSync(join(out, name), 'utf8')).join('\n')
    assert.match(evidence, /Claude/)
    assert.match(evidence, /sin inferencia/i)
    assert.doesNotMatch(evidence, /Groq|39[.]?504|holdoutProof|undefined|private-marker|old-session|Number.MAX_SAFE_INTEGER/)
    assert.ok(!evidence.includes(lessonText()))
    assert.ok(!evidence.includes(dir))
    assert.equal(JSON.parse(readFileSync(join(out, 'receipts.json'))).learning.signal, 'scripted')
    if (pair !== 1) return
    for (const alter of [
      c => { c.provider = 'claude' }, c => { c.maxCalls++ }, c => { c.timeoutSeconds++ },
      c => { c.memory.registration = registrationHash }, c => { c.memory.order = 'on-off' },
      c => { c.settings.escalation = true }, c => { c.settings.models.review = 'sonnet' },
      c => { c.reservationTokens = study.settings.reservationTokens },
    ]) {
      const changed = structuredClone(config)
      alter(changed)
      assert.throws(() => verifyStudy(changed, runs))
    }
    const file = join(dir, runs[0].runId + '.json')
    const { sha256, ...record } = JSON.parse(readFileSync(file))
    for (const tamper of [
      r => { r.attempts[0].request = runs[1].attempts[0].request },
      r => { r.attempts[1].request = 'a'.repeat(64) },
      r => { r.attempts[2].input = 0 },
      r => { r.attempts[2].lesson = study.lessonText },
      r => { r.worktree = runs[1].worktree },
      r => { r.attempts[1].session = runs[1].attempts[0].session },
      r => { r.holdouts.H2 = false },
      r => { r.reviews[0].candidate = '1'.repeat(64) },
    ]) {
      const bad = structuredClone(record)
      tamper(bad)
      writeFileSync(file, JSON.stringify({ ...bad, sha256: fingerprint(bad) }))
      assert.throws(() => compare(dir))
    }
    writeFileSync(file, JSON.stringify({ ...record, sha256 }))
    rmSync(join(dir, runs[1].runId + '.json'))
    const pending = run(['--report', dir], 2)
    assert.equal(pending.learning.signal, 'incomplete')
    assert.equal(pending.runs[1].reason, 'unconfirmed')
    run(launch, 3)
  })
}
