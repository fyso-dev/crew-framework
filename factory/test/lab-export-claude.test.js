import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadCases, readJson } from '../evals/lib/harness.mjs'
import { exportEvidence } from '../evals/lab/export.mjs'
import { fingerprint, here, rubric } from '../evals/lab/isolation.mjs'
import { revisions } from '../evals/lab/chat/policy.mjs'

const [item] = loadCases(join(here, 'cases'), ['reservas'])
const time = '2027-01-01T17:00:00.000Z'
const sha = value => value.repeat(64).slice(0, 64)

function fakeReport() {
  const runs = ['baseline', 'candidate'].map((arm, index) => ({
    runId: 'lab-' + randomUUID(), arm, through: sha('a'), commit: revisions[arm], engine: sha('b'), repeat: 1,
    phase: 'review', accepted: true, reason: 'accepted', exitCode: 0, startedAt: time, finishedAt: time,
    elapsedMs: 1000, factoryMs: 500, retries: 0, duplicates: 0, interventions: null, avoidable: null,
    rescues: null, humanSeconds: null, input: null, cached: null, output: null, usd: 0.0012, reviews: [],
    attempts: ['plan', 'worker', 'review'].map((role, stage) => ({
      role, attempt: 1, session: sha(String(index + stage + 1)), startedAt: time, finishedAt: time,
      input: 2, cached: 0, output: 3, usd: 0.0004,
      provider: { turn: 'completed', returnedAt: time, exitCode: 0, aliasWarning: false,
        model: stage === 2 ? 'claude-opus-4-1-20250805' : 'claude-sonnet-4-5-20250929' },
    })),
  }))
  return {
    experiment: randomUUID(), runs, comparison: { accepted: true }, api: [],
    config: { case: item.id, seed: item.base, criteria: fingerprint(item.task.criteria), rubric: rubric(item),
      provider: 'claude', version: '2.1.358 (Claude Code)', model: 'sonnet',
      models: { plan: 'sonnet', worker: 'sonnet', review: 'opus' }, memory: { mode: 'off', digest: null },
      harness: sha('c'), task: sha('d'), node: 'v22.0.0', git: 'git version 2.0.0',
      maxAttempts: 1, maxCalls: 3, timeoutSeconds: 60 },
  }
}

test('exports Claude stage models and subscription cost estimate without unsafe provider data', t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-lab-claude-export-'))
  const directory = join(root, 'published')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const report = fakeReport()
  report.runs[0].attempts[1].provider.model = '<script>secret-marker</script>'
  exportEvidence(report, directory)

  const evidence = readJson(join(directory, 'receipts.json'))
  assert.equal(evidence.config.provider, 'claude')
  assert.equal(evidence.config.version, '2.1.358 (Claude Code)')
  assert.equal(evidence.config.model, 'sonnet')
  assert.deepEqual(evidence.config.models, { plan: 'sonnet', worker: 'sonnet', review: 'opus' })
  assert.equal(evidence.runs[0].attempts[0].provider.model, 'claude-sonnet-4-5-20250929')
  assert.equal(evidence.runs[0].attempts[1].provider.model, null)

  const markdown = readFileSync(join(directory, 'report.md'), 'utf8')
  const html = readFileSync(join(directory, 'report.html'), 'utf8')
  assert.match(markdown, /Claude Code · ejecución local con suscripción/)
  assert.match(markdown, /Plan y worker · Sonnet · revisión · Opus/)
  assert.match(markdown, /estimación de uso de suscripción, no un importe facturado/)
  assert.match(html, /Claude Code ejecutó las etapas localmente con la suscripción activa/)
  assert.match(html, /Estimación CLI USD/)
  assert.match(html, /claude-opus-4-1-20250805/)
  assert.doesNotMatch(html + markdown + JSON.stringify(evidence), /Codex|secret-marker|<script>/)
})
