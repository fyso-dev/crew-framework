import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const history = [
  ['A', 'Euro invoices', 'Use workflow E42 for euros.'],
  ['B', 'Premium support', 'Route to queue P17.'],
  ['C', 'Technical review', 'Request two signatures.'],
  ['D', 'Pending invoices', 'Review every Monday.'],
  ['E', 'Local invoices', 'Use workflow L90.'],
  ['F', 'Overdue invoices', 'Ask the owner.'],
].map(([id, task, text]) => ({
  id, task, status: 'resolved', evidence: 'Synthetic case ' + id,
  agents: { Dev: null }, lesson: { scope: 'local', text }, reuses: []
}))

test('Compare lesson retrieval by relevance and date', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const complete = history.map(x => JSON.stringify(x)).join('\n')
  writeFileSync(join(cwd, 'tasks.jsonl'), complete)
  const report = fileURLToPath(new URL('./report.mjs', import.meta.url))
  const cases = [
    ['invoices euros', ['A']],
    ['support premium', ['B']],
    ['review premium', ['B', 'C']],
    ['inventory', []],
  ]
  const summary = {}
  for (const [query, needed] of cases) {
    const words = query.split(' ')
    const recent = history.filter(h => words.some(w =>
      (h.task + ' ' + h.lesson.text).toLowerCase().includes(w)))
      .slice(-3).map(h => ({ id: h.id, status: h.status, rule: h.lesson.text }))
    const actual = JSON.parse(execFileSync(process.execPath, [report, '--recall', ...words], { cwd }))
    for (const [name, data] of Object.entries({ history, recent, actual })) {
      const result = summary[name] ??= { bytes: 0, covered: 0 }
      result.bytes += Buffer.byteLength(data === history ? complete : JSON.stringify(data))
      if (needed.every(id => data.some(x => x.id === id))) result.covered++
    }
    if (query === 'invoices euros') assert.deepEqual(actual.map(x => x.id), ['A', 'F', 'E'])
    if (!needed.length) assert.deepEqual(actual, [])
    assert.ok(actual.length <= 3)
  }
  console.table(summary)
  assert.equal(summary.actual.covered, cases.length)
  assert.ok(summary.actual.bytes < summary.history.bytes)
})
