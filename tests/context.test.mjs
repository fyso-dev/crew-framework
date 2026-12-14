import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const history = [
  ['A', 'Session privacy', 'Keep command arguments private.'],
  ['B', 'History migration', 'Preserve task IDs.'],
  ['C', 'Lesson ranking', 'Count distinct terms.'],
  ['D', 'Session duration', 'Measure elapsed time.'],
  ['E', 'Session identity', 'Include the agent name.'],
  ['F', 'Session failure', 'Propagate exit codes.'],
].map(([id, task, text]) => ({
  id, task, status: 'resolved', evidence: 'Synthetic case ' + id,
  agents: { Dev: null }, lesson: { scope: 'local', text }, reuses: []
}))

test('Compare lesson retrieval by relevance and date', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const complete = history.map(x => JSON.stringify(x)).join('\n')
  mkdirSync(join(cwd, '.crew/history'), { recursive: true })
  writeFileSync(join(cwd, '.crew/history/tasks.jsonl'), complete)
  const report = fileURLToPath(new URL('../core/report.mjs', import.meta.url))
  const cases = [
    ['session privacy', ['A']],
    ['history migration', ['B']],
    ['ranking migration', ['B', 'C']],
    ['nonexistent', []],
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
    if (query === 'session privacy') assert.deepEqual(actual.map(x => x.id), ['A', 'F', 'E'])
    if (!needed.length) assert.deepEqual(actual, [])
    assert.ok(actual.length <= 3)
  }
  console.table(summary)
  assert.equal(summary.actual.covered, cases.length)
  assert.ok(summary.actual.bytes < summary.history.bytes)
})
