import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { showUsage, usageReport, usageSummary } from '../src/usage.js'

function fixture(t, logs) {
  const directory = mkdtempSync(join(tmpdir(), 'crew-usage-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const [id, events] of Object.entries(logs)) {
    writeFileSync(join(directory, id + '.jsonl'), events.map(event => JSON.stringify({ id, ...event })).join('\n') + '\n')
  }
  return directory
}

test('summary groups observed tokens and reports absent, partial and explicit zero costs', t => {
  const dir = fixture(t, { a: [
    { type: 'plan', title: 'Workflow', provider: 'codex', model: 'c1', files: ['a.js'], checks: [] },
    { type: 'planning', stage: 'planning', attempt: 1, provider: 'codex', model: 'p1' },
    { type: 'workflow-plan', message: 'Implementar la tarea' },
    { type: 'attempt', stage: 'executing', attempt: 1, provider: 'codex', model: 'c1' },
    { type: 'usage', input: 12, cached: 3, output: 4, usd: 0 },
    { type: 'usage', input: 2, output: 1, usd: null },
    { type: 'reviewing', attempt: 1, provider: 'claude', model: 'h1' },
    { type: 'usage', input: 8, cached: 5, output: 2 },
    { type: 'review-verdict', attempt: 1, verdict: 'approved' },
  ], b: [
    { type: 'attempt', attempt: 1, provider: 'claude', model: 'h1' },
    { type: 'usage', input: 9, output: 2 },
    { type: 'reviewing', attempt: 1, provider: 'claude', model: 'h1' },
    { type: 'review-verdict', attempt: 1, verdict: 'approved' },
  ] })
  const summary = usageSummary(dir)
  assert.match(summary, /codex +c1 +worker +1 +14 +3 +5 +0\.0000 parcial +1\/1/)
  assert.match(summary, /codex +p1 +plan +1 +— +— +— +desconocido +0\/1/)
  assert.match(summary, /CACHÉ LEÍDA/)
  assert.match(usageReport(dir), /REGISTRADO +31 +8 +9 +0\.0000 parcial/)
  assert.match(summary, /Aprobadas al primer intento: 2/)
})

test('Claude usage groups each attempt by its reported model or requested alias', t => {
  const attempt = { type: 'attempt', provider: 'claude', model: 'sonnet' }
  const dir = fixture(t, { a: [
    { ...attempt, attempt: 1 },
    { type: 'activity', reportedModel: 'claude-sonnet-5-6' },
    { type: 'usage', input: 12, cached: 3, output: 4, usd: 0.01 },
    { ...attempt, attempt: 2 },
    { type: 'activity', reportedModel: 'claude-sonnet-5-7' },
    { type: 'usage', input: 20, cached: 5, output: 6, usd: 0.02 },
    { ...attempt, attempt: 3 },
    { type: 'activity', reportedModel: 'invalid model' },
    { type: 'activity', message: 'Claude inició la tarea · claude-sonnet-5-7' },
    { type: 'usage', input: 8, cached: 2, output: 1, usd: 0 },
  ] })
  const detail = usageReport(dir)
  assert.match(detail, /a +impl\. 1 +claude\/claude-sonnet-5-6 +12 +3 +4 +0\.0100/)
  assert.match(detail, /a +impl\. 2 +claude\/claude-sonnet-5-7 +20 +5 +6 +0\.0200/)
  assert.match(detail, /a +impl\. 3 +claude\/sonnet +8 +2 +1 +0\.0000/)
  const summary = usageSummary(dir)
  assert.match(summary, /claude +claude-sonnet-5-6 +worker +1 +12 +3 +4 +0\.0100 +1\/1/)
  assert.match(summary, /claude +claude-sonnet-5-7 +worker +1 +20 +5 +6 +0\.0200 +1\/1/)
  assert.match(summary, /claude +sonnet +worker +1 +8 +2 +1 +0\.0000 +1\/1/)
})

test('worker preparation leaves usage and attempt counts unchanged until dispatch', t => {
  const preparation = { type: 'worker-preparing', stage: 'executing', attempt: 1, provider: 'claude', model: 'w' }
  const directory = fixture(t, {
    pending: [
      { type: 'planning', stage: 'planning', attempt: 1, provider: 'codex', model: 'p' },
      preparation,
      { type: 'paused' },
      preparation,
    ],
    dispatched: [
      { type: 'planning', stage: 'planning', attempt: 1, provider: 'codex', model: 'p' },
      preparation,
      { ...preparation, type: 'attempt' },
      { type: 'usage', input: 4, output: 2 },
    ],
  })
  assert.doesNotMatch(usageReport(directory, 'pending'), /claude|impl\./)
  assert.match(usageSummary(directory), /claude +w +worker +1 +4 +— +2/)
  assert.match(usageSummary(directory), /Intentos worker sin aprobación: 1/)
})

for (const outcome of ['paused', 'failed', 'interrupted']) {
  test(`worker preparation ending in ${outcome} retains prior review and check rows`, t => {
    const launch = { type: 'attempt', stage: 'executing', attempt: 1, provider: 'claude', model: 'w' }
    const worker = [launch, { type: 'usage', input: 7, output: 3, usd: 0.125 }]
    const directory = fixture(t, {
      reviewed: [
        ...worker,
        { type: 'reviewing', attempt: 1, provider: 'codex', model: 'r' },
        { type: 'usage', input: 8, output: 2 },
        { type: 'review-verdict', attempt: 1, verdict: 'changes-requested' },
      ],
      checked: [
        { type: 'plan', workflow: {} },
        ...worker,
        { type: 'check', command: ['node', 'check.js'] },
        { type: 'check-failed', code: 1 },
      ],
    })
    const nextLaunch = { ...launch, attempt: 2 }
    const preparation = { ...nextLaunch, type: 'worker-preparing' }
    for (const id of ['reviewed', 'checked']) {
      const append = (...events) => appendFileSync(join(directory, id + '.jsonl'),
        events.map(event => JSON.stringify({ id, ...event }) + '\n').join(''))
      const previousReport = usageReport(directory, id)
      const previousSummary = usageSummary(directory, id)
      const priorRow = id === 'reviewed'
        ? /review 1 +codex\/r +8 +— +2 +— +changes-requested/
        : /impl\. 1 +claude\/w +7 +— +3 +0\.1250 +check/
      assert.match(previousReport, priorRow)
      assert.match(previousSummary, /claude +w +worker +1 +7 +— +3 +0\.1250 +1\/1/)

      append(preparation, { type: 'usage', input: 99, output: 99, usd: 0.5 }, { type: outcome })
      assert.equal(usageReport(directory, id), previousReport, id)
      assert.equal(usageSummary(directory, id), previousSummary, id)

      append(preparation, nextLaunch, { type: 'usage', input: 11, output: 4, usd: 0.25 })
      const report = usageReport(directory, id)
      assert.match(report, priorRow)
      assert.match(report, /impl\. 2 +claude\/w +11 +— +4 +0\.2500 +en curso/)
      assert.match(usageSummary(directory, id), /claude +w +worker +2 +18 +— +7 +0\.3750 +2\/2/)
    }
  })
}

test('summary deduplicates repeated review verdicts and distinguishes unresolved worker attempts and runs', t => {
  const dir = fixture(t, { x: [
    { type: 'attempt', attempt: 1, provider: 'codex', model: 'm' },
    { type: 'reviewing', stage: 'reviewing', attempt: 1, provider: 'codex', model: 'r' },
    { type: 'review-verdict', attempt: 1, verdict: 'approved', findings: [] },
    { type: 'review-verdict', attempt: 1, verdict: 'changes-requested', findings: [{ path: 'a.js', line: 1, message: 'Corregir' }] },
    { type: 'attempt', attempt: 2, provider: 'codex', model: 'm' },
    { type: 'reviewing', stage: 'reviewing', attempt: 2, provider: 'claude', model: 'r' },
    { type: 'usage', input: 2, usd: 0.125 },
    { type: 'interrupted', message: 'Se interrumpió el proceso supervisor' },
    { type: 'reviewing', stage: 'reviewing', attempt: 2, provider: 'claude', model: 'r' },
    { type: 'usage', input: 3 },
    { type: 'review-verdict', attempt: 2, verdict: 'approved', findings: [] },
    { type: 'review-verdict', attempt: 2, verdict: 'approved', findings: [] },
  ], y: [
    { type: 'plan', title: 'Workflow', provider: 'codex', model: 'm', files: ['a.js'], checks: [], workflow: { mode: 'supervised' } },
    { type: 'attempt', stage: 'executing', attempt: 1, provider: 'codex', model: 'm' },
    { type: 'interrupted' },
  ], z: [
    { type: 'plan', title: 'Standalone', provider: 'claude', model: 'm', files: ['a.js'], checks: [] },
    { type: 'attempt', attempt: 1, provider: 'claude', model: 'm' },
    { type: 'review', cwd: '/work/z' },
  ] })
  const summary = usageSummary(dir)
  assert.match(summary, /Aprobadas al primer intento: 0/)
  assert.match(summary, /Aprobadas tras correcciones: 1/)
  assert.match(summary, /claude +r +review +2 +5 +— +— +0\.1250 parcial +1\/2/)
  const report = usageReport(dir, 'x')
  assert.match(report, /review 2 +claude\/r +2 +— +— +0\.1250 +interrupted/)
  assert.match(report, /review 2 +claude\/r +3 +— +— +— +approved/)
  assert.match(summary, /Intentos worker sin aprobación: 2/)
  assert.match(summary, /Ejecuciones sin aprobación: 1/)
})

test('detail closes superseded active rows and retains the registered totals', t => {
  const dir = fixture(t, { detail: [
    { type: 'attempt', attempt: 1, provider: 'codex', model: 'm' },
    { type: 'check', command: ['npm', 'test'] },
    { type: 'reviewing', attempt: 1, provider: 'claude', model: 'r' },
    { type: 'interrupted' },
  ] })
  const report = usageReport(dir)
  assert.match(report, /REGISTRADO/)
  assert.match(report, /etapa reemplazada/)
  assert.match(report, /interrupted/)
  assert.doesNotMatch(report, /check +en curso/)
})

test('historical workflows completed by local checks retain usage and are excluded from approvals', t => {
  const dir = fixture(t, { historical: [
    { type: 'plan', title: 'Historical workflow', files: ['a.js'], checks: [['node', '--check', 'a.js']],
      provider: 'claude', model: 'w', workflow: { planner: { provider: 'codex', model: 'p' }, worker: { provider: 'claude', model: 'w' } } },
    { type: 'planning', provider: 'codex', model: 'p' },
    { type: 'usage', input: 5, cached: 2, output: 1 },
    { type: 'workflow-plan', message: 'Implementar la tarea' },
    { type: 'attempt', attempt: 1, provider: 'claude', model: 'w' },
    { type: 'usage', input: 7, output: 3, usd: 0.125 },
    { type: 'check', command: ['node', '--check', 'a.js'] },
    { type: 'review', cwd: '/work/historical', branch: 'crew/historical', files: ['a.js'] },
  ] })
  const summary = usageSummary(dir)
  assert.match(summary, /codex +p +plan +1 +5 +2 +1 +desconocido +0\/1/)
  assert.match(summary, /claude +w +worker +1 +7 +— +3 +0\.1250 +1\/1/)
  assert.match(summary, /Aprobadas al primer intento: 0\. Aprobadas tras correcciones: 0\. Intentos worker sin aprobación: 0\. Ejecuciones sin aprobación: 0\./)
  const report = usageReport(dir)
  assert.match(report, /historical +impl\. 1 +claude\/w +7 +— +3 +0\.1250 +review/)
  assert.match(report, /REGISTRADO +12 +2 +4 +0\.1250 parcial/)
})

test('failed and interrupted legacy workflows retain usage without approval metrics', t => {
  const dir = fixture(t, { failed: [
    { type: 'plan', title: 'Legacy failed', provider: 'claude', model: 'w', files: ['a.js'], checks: [],
      workflow: { reviewer: { provider: 'codex', model: 'placeholder' } } },
    { type: 'planning', provider: 'codex', model: 'p' },
    { type: 'usage', input: 3, output: 1 },
    { type: 'workflow-plan' },
    { type: 'attempt', attempt: 1, provider: 'claude', model: 'w' },
    { type: 'usage', input: 7, output: 2, usd: 0.1 },
    { type: 'failed' },
  ], interrupted: [
    { type: 'plan', title: 'Legacy interrupted', provider: 'claude', model: 'w', files: ['b.js'], checks: [] },
    { type: 'planning', provider: 'codex', model: 'p' },
    { type: 'usage', input: 4, output: 1 },
    { type: 'workflow-plan' },
    { type: 'attempt', attempt: 1, provider: 'claude', model: 'w' },
    { type: 'usage', input: 8, output: 2, usd: 0.2 },
    { type: 'interrupted' },
  ] })
  const summary = usageSummary(dir)
  assert.match(summary, /Intentos worker sin aprobación: 0\. Ejecuciones sin aprobación: 0/)
  assert.match(usageReport(dir), /failed +impl\. 1 +claude\/w +7 +— +2 +0\.1000 +failed/)
  assert.match(usageReport(dir), /interrupted +impl\. 1 +claude\/w +8 +— +2 +0\.2000 +interrupted/)
})

test('interrupted modern workflow with staged worker counts as unresolved', t => {
  const dir = fixture(t, { modern: [
    { type: 'plan', title: 'Modern', provider: 'claude', model: 'w', files: ['a.js'], checks: [], workflow: {} },
    { type: 'planning', provider: 'codex', model: 'p' },
    { type: 'workflow-plan' },
    { type: 'attempt', stage: 'executing', attempt: 1, provider: 'claude', model: 'w' },
    { type: 'usage', input: 9, output: 3, usd: 0.3 },
    { type: 'interrupted' },
  ] })
  assert.match(usageSummary(dir), /Intentos worker sin aprobación: 1\. Ejecuciones sin aprobación: 1/)
  assert.match(usageReport(dir), /modern +impl\. 1 +claude\/w +9 +— +3 +0\.3000 +interrupted/)
})

test('workflow setup does not count as a worker before its first phase', t => {
  const dir = fixture(t, { setup: [
    { type: 'plan', title: 'Workflow', provider: 'codex', model: 'm', files: ['a.js'], checks: [], workflow: { mode: 'supervised' } },
    { type: 'interrupted', message: 'Se interrumpió el proceso supervisor' },
  ], standalone: [
    { type: 'plan', title: 'Local', provider: 'codex', model: 'm', files: ['a.js'], checks: [] },
    { type: 'usage', input: 4, output: 1 },
  ] })
  assert.equal(usageReport(dir, 'setup'), 'Sin intentos registrados.')
  const summary = usageSummary(dir)
  assert.match(summary, /codex +m +worker +1 +4 +— +1 +desconocido +0\/1/)
  assert.match(summary, /Intentos worker sin aprobación: 0\. Ejecuciones sin aprobación: 0/)
})

test('detail retains the review verdict when the workflow pauses at its attempt limit', t => {
  const dir = fixture(t, { exhausted: [
    { type: 'attempt', stage: 'executing', attempt: 1, provider: 'codex', model: 'm' },
    { type: 'reviewing', stage: 'reviewing', attempt: 1, provider: 'codex', model: 'r' },
    { type: 'usage', input: 8, output: 2 },
    { type: 'review-verdict', attempt: 1, provider: 'codex', model: 'r', verdict: 'changes-requested', findings: [] },
    { type: 'paused', reason: 'review-exhausted', attempt: 1, provider: 'codex', model: 'r' },
  ] })
  assert.match(usageReport(dir), /review 1 +codex\/r +8 +— +2 +— +changes-requested/)
  assert.match(usageSummary(dir), /Intentos worker sin aprobación: 1\. Ejecuciones sin aprobación: 1/)
})

test('legacy plan starts a worker and preserves reported zeroes', t => {
  const dir = fixture(t, { legacy: [
    { type: 'plan', title: 'Local', provider: 'codex', files: ['a.js'], checks: [] },
    { type: 'workspace', cwd: '/work/legacy', branch: 'crew/legacy' },
    { type: 'usage', input: 0, cached: null, output: 0 },
    { type: 'check', command: ['node', '--check', 'a.js'] },
  ] })
  const summary = usageSummary(dir)
  assert.match(summary, /codex +— +worker +1 +0 +— +0 +desconocido +0\/1/)
  assert.match(summary, /Intentos worker sin aprobación: 0. Ejecuciones sin aprobación: 0/)
  const report = usageReport(dir)
  assert.match(report, /legacy +impl\. 1 +codex +0 +— +0 +— +check/)
  assert.match(report, /REGISTRADO +0 +— +0 +—/)
})

test('usage defaults to detail, accepts summary with watch or an id, and rejects duplicate flags', async t => {
  const dir = fixture(t, { pick: [{ type: 'attempt', attempt: 1, provider: 'codex', model: 'm' }] })
  const original = console.log
  const lines = []
  console.log = value => lines.push(value)
  try {
    await showUsage(dir, ['pick'])
    assert.match(lines.pop(), /ETAPA/)
    await showUsage(dir, ['pick', '--summary'])
    assert.match(lines.pop(), /PROVEEDOR/)
    await assert.rejects(showUsage(dir, ['pick', 'other']), /Uso: crew usage/)
    await assert.rejects(showUsage(dir, ['--summary', '--summary']), /Uso: crew usage/)
    await assert.rejects(showUsage(dir, ['--watch', '--watch']), /Uso: crew usage/)
    const stop = new Error('Stop after the first watch update')
    console.log = value => {
      lines.push(value)
      throw stop
    }
    await assert.rejects(showUsage(dir, ['--watch', 'pick', '--summary']), error => error === stop)
    assert.match(lines.pop(), /PROVEEDOR/)
  } finally { console.log = original }
})
