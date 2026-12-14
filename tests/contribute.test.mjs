import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contribute } from '../tools/contribute.mjs'

const candidate = {
  id: 'LESSON-41', task: 'Private task title', status: 'resolved', evidence: 'private/reference.md',
  agents: { PrivateAgent: null }, lesson: { scope: 'candidate', text: 'Raw private lesson that must not be published.' }, reuses: [],
}
const summary = 'Replace a repeated manual check with a small reusable validation step.'
function fixture(t, records = [candidate]) {
  const oldCwd = process.cwd(), root = mkdtempSync(join(tmpdir(), 'crew-contribute-'))
  const historyDir = join(root, '.crew/history'), history = join(historyDir, 'tasks.jsonl'), summaryFile = join(root, 'prepared-summary.md')
  mkdirSync(historyDir, { recursive: true })
  writeFileSync(history, records.map(JSON.stringify).join('\n') + '\n')
  writeFileSync(summaryFile, summary)
  process.chdir(root)
  t.after(() => { process.chdir(oldCwd); rmSync(root, { recursive: true, force: true }) })
  return { root, history, summaryFile }
}

describe('contribute()', { concurrency: false }, () => {
test('creates a local proposal from only the sanitized summary and review/testing template', t => {
  const { summaryFile } = fixture(t)
  const path = contribute(candidate.id, summaryFile)
  assert.equal(path, join('.crew/proposals', `${candidate.id}.md`))
  assert.ok(existsSync(path))
  const proposal = readFileSync(path, 'utf8')
  for (const privateValue of [candidate.id, candidate.task, candidate.evidence, 'PrivateAgent', candidate.lesson.text]) {
    assert.ok(!proposal.includes(privateValue), `proposal leaked ${privateValue}`)
  }
  assert.match(proposal, /Replace a repeated manual check/)
  assert.match(proposal, /Required before sharing/)
  assert.match(proposal, /independent review/)
  assert.match(proposal, /focused regression tests/)
})

test('rejects local-only lessons and ambiguous IDs', t => {
  const local = { ...candidate, lesson: { scope: 'local', text: candidate.lesson.text } }
  const { root, summaryFile } = fixture(t, [local])
  assert.throws(() => contribute(candidate.id, summaryFile), /candidate/i)
  writeFileSync(join(root, '.crew/history/tasks.jsonl'), JSON.stringify({ ...candidate, lesson: candidate.lesson.text }) + '\n')
  assert.throws(() => contribute(candidate.id, summaryFile), /candidate/i)
  writeFileSync(join(root, '.crew/history/tasks.jsonl'), [candidate, candidate].map(JSON.stringify).join('\n'))
  assert.throws(() => contribute(candidate.id, summaryFile), /exactly one/i)
})

test('rejects a private history file as the summary source', t => {
  const { root, history } = fixture(t)
  assert.throws(() => contribute(candidate.id, history), /private|summary/i)
  const alias = join(root, 'history-copy.jsonl')
  linkSync(history, alias)
  assert.throws(() => contribute(candidate.id, alias), /private|summary/i)
})

test('does not overwrite an existing proposal', t => {
  const { summaryFile } = fixture(t)
  const path = contribute(candidate.id, summaryFile), before = readFileSync(path, 'utf8')
  assert.throws(() => contribute(candidate.id, summaryFile), /already exists|overwrite/i)
  assert.equal(readFileSync(path, 'utf8'), before)
})

test('inserts summary tokens literally instead of expanding them', t => {
  const { summaryFile } = fixture(t)
  const tokenSummary = 'Keep {{SUMMARY}} and $& exactly as supplied.'
  writeFileSync(summaryFile, tokenSummary)
  const proposal = readFileSync(contribute(candidate.id, summaryFile), 'utf8')
  assert.ok(proposal.includes(tokenSummary))
  assert.equal((proposal.match(/\{\{SUMMARY\}\}/gu) ?? []).length, 1)
  assert.equal(proposal.includes(candidate.lesson.text), false)
})
})
