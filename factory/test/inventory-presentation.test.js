import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ticket } from '../evals/lab/inventory/case.mjs'
import { exportSuite, suiteSummary } from '../evals/lab/inventory/presentation.mjs'

function sample() {
  const runs = []
  for (const id of ['T01', 'T02', 'T03', 'T04', 'T04', 'T05']) {
    const i = runs.length
    const checks = Object.fromEntries(Object.keys(ticket(id).acceptance).map(key => [key, true]))
    if (i === 3) checks[Object.keys(checks)[0]] = false
    runs.push({
      ticket: id, memory: i >= 4 ? 'on' : 'off', recall: i >= 4,
      lessonDigest: i >= 4 ? 'b'.repeat(64) : null, runId: 'lab-' + randomUUID(),
      parentRunId: runs[i === 4 ? 2 : i - 1]?.runId ?? null,
      seed: String(i === 4 ? 3 : i).repeat(40), commit: 'a'.repeat(40), visible: true,
      reason: i === 3 ? 'acceptance-failed' : 'accepted', accepted: i !== 3, checks,
      attempts: [], reviews: [{ verdict: 'approved' }], elapsedMs: 1234,
    })
  }
  return { experiment: randomUUID(), config: { provider: 'fixture', scenario: 'memory-miss' }, runs, complete: true }
}

test('inventory exports distinguish the two T04 sessions and isolate evidence from agent text', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const report = sample()
  const secret = '<script>private-marker</script>'
  Object.assign(report.runs[0], { message: secret, attempts: [{ role: 'plan', provider: { model: secret } }] })
  report.runs[0].checks[secret] = true
  report.runs[0].reason = secret
  report.runs[0].seed = secret
  const target = join(dir, 'out')
  exportSuite(report, target)
  for (const name of ['report.html', 'report.md']) {
    const text = readFileSync(join(target, name), 'utf8')
    assert.doesNotMatch(text, /private-marker|<script|https?:\/\//)
    assert.match(text, /simulaci[oó]n/i)
    assert.match(text, /desde cero/i)
    assert.match(text, /semilla compartida/i)
    assert.match(text, /T04 · sin memoria/i)
    assert.match(text, /T04 · con memoria/i)
    assert.ok(text.includes(report.runs[3].seed))
    assert.ok(text.includes(report.runs[4].lessonDigest))
    for (const run of report.runs) assert.ok(text.includes(run.runId))
  }
  const summary = suiteSummary(report)
  assert.match(summary, /5\/6/)
  assert.doesNotMatch(summary, /private-marker/)
  report.config = { provider: 'claude' }
  report.complete = false
  Object.assign(report.runs[5], { accepted: null, reason: 'not-started', checks: null, recall: null })
  const live = join(dir, 'live')
  exportSuite(report, live)
  const html = readFileSync(join(live, 'report.html'), 'utf8')
  assert.match(html, /Claude Code/)
  assert.match(html, /una sola muestra/i)
  assert.match(html, /sin iniciar/i)
  assert.doesNotMatch(html, /private-marker|simulaci[oó]n/i)
})

function render(t, report) {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'out')
  exportSuite(report, target)
  return ['report.html', 'report.md'].map(file => readFileSync(join(target, file), 'utf8'))
}

function withSources() {
  const report = sample()
  for (const [index, run] of report.runs.entries()) {
    run.evidence = {
      origin: 'captured', agentTools: null,
      files: {
        'service.mjs': 'function marker() {\n  return ' + index + '\n}\n',
        'README.md': 'Archivo </code><script>malicious()</script>\n',
        'regression.json': '[]\n',
        'other.txt': 'private-marker',
      },
      validations: [
        { id: 'factory-visible', tools: ['Node.js'], command: ['node', 'verify.mjs'], status: 'passed' },
        { id: 'external', tools: ['Node.js', 'HTTP', 'SQLite', 'VM', 'private-marker'],
          status: run.accepted ? 'passed' : 'failed', trace: [] },
      ],
    }
  }
  return report
}

test('private HTML escapes source text and compares each variant with its own parent', t => {
  const report = withSources()
  const [html, markdown] = render(t, report)
  assert.match(html, /Content-Security-Policy/)
  assert.match(html, /&lt;script&gt;malicious\(\)&lt;\/script&gt;/)
  assert.doesNotMatch(html + markdown, /<script|private-marker|other\.txt|https?:\/\//)
  assert.doesNotMatch(markdown + suiteSummary(report), /function marker|malicious/)
  assert.match(markdown, /Código y cambios/)
  assert.match(html, /No aplica · simulación/)
  for (const [id, source, before, after] of [
    ['T04-off', 'T03-off', 2, 3], ['T04-on', 'T03-off', 2, 4], ['T05-on', 'T04-on', 4, 5],
  ]) {
    const panel = html.split('id="' + id + '"')[1].split('</section>')[0]
    assert.ok(panel.includes('href="#' + source + '"'))
    assert.ok(panel.includes('class="removed" data-lines="    2       −">  return ' + before))
    assert.ok(panel.includes('class="added" data-lines="          2 +">  return ' + after))
    assert.ok(panel.includes('function marker() {\n  return ' + after + '\n}'))
    assert.match(panel, /Sin cambios/)
  }
})

test('revalidation displays sanitized HTTP steps, restart, regression counts and independent verdicts', t => {
  const report = withSources()
  report.config.provider = 'claude'
  const run = report.runs[3]
  run.evidence.origin = 'revalidated'
  run.evidence.agentTools = []
  run.attempts = [{ role: 'plan', provider: { model: 'claude-sonnet-4-6' }, prompt: 'private-marker' }]
  const step = { request: { method: 'GET', path: '/products', query: { id: 'p' } },
    expected: { status: 200, body: { id: 'p', name: 'Widget' } },
    observed: { status: 404, body: { error: 'not_found', extra: 'private-marker' } } }
  run.evidence.validations[1].trace = [
    { id: 'restart', mode: 'revalidation', channel: 'sqlite-restart', acceptanceKey: 'products', steps: [step], passed: false },
    { id: 'regressions', mode: 'revalidation', channel: 'agent-regression', acceptanceKey: 'regression-suite',
      scenarioCount: 2, stepCount: 15, passed: true, private: 'private-marker' },
    ...Object.keys(run.checks).filter(key => !['products', 'regression-suite'].includes(key)).map(key => ({
      id: key, acceptanceKey: key, mode: 'revalidation', channel: 'runtime', passed: true,
    })),
  ]
  const [html, markdown] = render(t, report)
  for (const text of [html, markdown]) {
    assert.match(text, /Revalidación posterior/)
    assert.match(text, /Ninguna · solo texto/)
    assert.match(text, /claude-sonnet-4-6/)
    assert.doesNotMatch(text, /private-marker/)
  }
  assert.match(html, /Factory · <code>node verify\.mjs<\/code> · Pasa/)
  assert.match(html, /Revisión · <strong>Aprobada/)
  assert.match(html, /Lab · Controles externos · Falla/)
  assert.match(html, /Reinicio del servicio y reapertura de SQLite/)
  assert.match(html, /<details class="step" open><summary>1 · <code>GET \/products\?id=p/)
  assert.match(html, /Esperado · HTTP 200/)
  assert.match(html, /Observado · HTTP 404/)
  assert.match(html, /2 escenarios · 15 pasos/)
  assert.doesNotMatch(html, /15 respuestas HTTP observadas/)
  assert.doesNotMatch(markdown, /not_found|Widget|GET \/products/)

  run.checks['regression-suite'] = false
  const regression = run.evidence.validations[1].trace[1]
  Object.assign(regression, { counts: 'observed', scenarioCount: 1, stepCount: 1, passed: false,
    firstFailure: 'body-mismatch', rawMessage: 'private-marker' })
  const observed = render(t, report)
  for (const text of observed) {
    assert.match(text, /1 escenario con estado reiniciado · 1 respuesta HTTP observada/)
    assert.match(text, /Primer fallo de la verificación. El cuerpo de la respuesta difiere del esperado./)
    assert.doesNotMatch(text, /private-marker|15 respuestas HTTP observadas/)
  }
})

test('operator export isolates T01 and counts only recorded tool calls per role', t => {
  const report = withSources()
  report.config = { provider: 'operator', native: true, request: 'Pedido de ejemplo\n</p><script>unsafe()</script>', seed: 'd'.repeat(40) }
  report.runs = report.runs.slice(0, 1)
  const run = report.runs[0]
  run.reviews = []
  run.candidate = { tree: 'e'.repeat(40) }
  run.evidence.origin = 'operator'
  run.evidence.agentTools = [
    { role: 'operator', name: 'Read', calls: 1, ok: 1, errors: 0, args: 'private-marker' },
    { role: 'planner', name: 'Glob', calls: 2, ok: 2, errors: 0 },
    { role: 'developer', name: 'Bash', calls: 3, ok: 2, errors: 1 },
    { role: 'developer', name: 'Write', calls: 2, ok: 1, errors: 0 },
    { role: 'reviewer', name: 'Read', calls: 4, ok: 4, errors: 0 },
    { role: 'scope', name: 'Glob', calls: 3, ok: 3, errors: 0 },
    { role: 'plan', name: 'Read', calls: 1, ok: 1, errors: 0 },
    { role: 'worker', name: 'Write', calls: 2, ok: 2, errors: 0 },
    { role: 'review', name: 'Grep', calls: 2, ok: 1, errors: 1 },
    { role: 'developer', name: 'private-marker', calls: 5, ok: 5, errors: 0 },
  ]
  const [html, markdown] = render(t, report)
  for (const text of [html, markdown]) {
    assert.match(text, /Operador de Crew · Claude Code/)
    assert.match(text, /Herramientas observadas/)
    assert.match(text, /Operador · 1 llamada/)
    assert.match(text, /Planificación · 2 llamadas/)
    assert.match(text, /Desarrollo · 5 llamadas/)
    assert.match(text, /Revisión · 4 llamadas/)
    assert.match(text, /Factory · Alcance · 3 llamadas/)
    assert.match(text, /Factory · Planificación · 1 llamada/)
    assert.match(text, /Factory · Implementación · 2 llamadas/)
    assert.match(text, /Factory · Revisión · 2 llamadas/)
    assert.match(text, /Bash/)
    assert.match(text, /Revalidación independiente/)
    assert.doesNotMatch(text, /private-marker|T04|6 sesiones|memoria|solo texto|Aprobada/)
  }
  assert.match(html, /Bash<\/code><\/th><td>3<\/td><td>2<\/td><td>1<\/td><td>0/)
  assert.match(html, /Pedido de ejemplo\n&lt;\/p&gt;&lt;script&gt;unsafe\(\)&lt;\/script&gt;/)
  assert.doesNotMatch(html + markdown, /<script/)
  assert.ok(html.includes(report.config.seed))
  assert.ok(html.includes(run.commit))
  assert.ok(html.includes(run.candidate.tree))
  assert.match(html, /HEAD del proyecto/)
  assert.match(html, /cambios sin commit/)

  report.complete = false
  Object.assign(run, { accepted: null, reason: 'operator-timeout', checks: null, candidate: null })
  Object.assign(run.evidence, { files: null, validations: [] })
  run.evidence.agentTools = run.evidence.agentTools.filter(item => item.role === 'developer')
  const [partial] = render(t, report)
  assert.match(partial, /Se agotó la espera/)
  assert.match(partial, /Desarrollo · 5 llamadas/)
  assert.doesNotMatch(partial, /Código generado|node verify|Revalidación independiente|T04|Revisión ·|Planificación ·|Operador ·/)
})
