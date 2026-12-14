import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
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

test('recalls and reports mixed lesson formats without rewriting task history', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
  run('init')
  const taskHistory = join(cwd, '.crew/history/tasks.jsonl')
  const records = [
    { ...history[0], lesson: 'Keep command arguments private.' },
    { ...history[1], lesson: { scope: 'candidate', text: 'Preserve task IDs.' }, reuses: ['A'] },
    { ...history[2], lesson: null },
  ]
  const original = records.map(record => JSON.stringify(record)).join('\n') + '\n'
  writeFileSync(taskHistory, original)

  assert.deepEqual(JSON.parse(run('recall', 'arguments', 'IDs')), [
    { id: 'B', status: 'resolved', rule: 'Preserve task IDs.' },
    { id: 'A', status: 'resolved', rule: 'Keep command arguments private.' },
  ])
  const report = run('report')
  assert.match(report, /Tasks 3 · resolved 3 · blocked 0/)
  assert.match(report, /Lesson local · Keep command arguments private\./)
  assert.match(report, /Lesson candidate · Preserve task IDs\./)
  assert.match(report, /Reused · A/)
  assert.equal(readFileSync(taskHistory, 'utf8'), original)
})

test('a reviewer can retrieve exactly one resolved local lesson from the selected project', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd, env: { ...process.env, CREW_SESSION: 'REVIEW', CREW_AGENT: 'IndependentReviewer' }, encoding: 'utf8',
  })
  assert.equal(run('init').status, 0)
  mkdirSync(join(cwd, 'project'))
  assert.equal(run('init', '--state-root', 'project').status, 0)
  writeFileSync(join(cwd, '.crew/history/tasks.jsonl'), JSON.stringify({
    ...history[0], evidence: 'Evidence from a different state',
  }) + '\n')
  const original = [
    { ...history[0], lesson: history[0].lesson.text },
    { ...history[1], lesson: { ...history[1].lesson, scope: 'candidate' } },
    { ...history[2], status: 'blocked' },
    ...history.slice(3),
  ].map(record => JSON.stringify(record)).join('\n') + '\n'
  const taskHistory = join(cwd, 'project/.crew/history/tasks.jsonl')
  writeFileSync(taskHistory, original)

  const review = (...args) => run('recall', '--state-root', 'project', '--review', ...args)
  const lookup = review('A')
  assert.equal(lookup.status, 0, lookup.stderr)
  assert.deepEqual(JSON.parse(lookup.stdout), {
    id: 'A', task: 'Session privacy', evidence: 'Synthetic case A', scope: 'local', rule: 'Keep command arguments private.',
  })
  for (const args of [[], ['A', 'extra'], ['missing'], ['a'], ['B'], ['C']]) {
    const rejected = review(...args)
    assert.equal(rejected.status, 1)
    assert.equal(rejected.stdout, '')
  }
  assert.doesNotMatch(readFileSync(join(cwd, 'project/.crew/live.log'), 'utf8'), /Synthetic case A|Keep command arguments private/)
  assert.equal(readFileSync(taskHistory, 'utf8'), original)
})
