import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { grade, reference, ticket } from '../evals/lab/inventory/case.mjs'

const editable = ['README.md', 'regression.json', 'service.mjs']
const ids = ['T01', 'T02', 'T03', 'T04', 'T05']

test('the inventory case starts clean and references implement one ticket at a time', async t => {
  const seed = ticket('T01').path
  assert.deepEqual(readdirSync(seed).sort(), ['AGENTS.md', 'verify.mjs'])
  for (const name of editable) assert.equal(readdirSync(seed).includes(name), false)
  const acceptance = new Set()
  for (const id of ids) {
    const item = ticket(id)
    assert.ok(item.task.title.includes(item.request))
    for (const key of Object.keys(item.acceptance)) acceptance.add(key)
    assert.deepEqual(Object.keys(item.acceptance), [...acceptance])
    const files = await reference(id)
    assert.deepEqual(Object.keys(files).sort(), editable)
    for (const name of editable) assert.equal(typeof files[name], 'string')
    assert.deepEqual(await grade(id, files), Object.fromEntries(Object.keys(item.acceptance).map(key => [key, true])))
  }

  const memoryMiss = await reference('T04', 'memory-miss')
  const root = mkdtempSync(join(tmpdir(), 'crew-inventory-memory-miss-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync(join(seed, 'verify.mjs'), join(root, 'verify.mjs'))
  for (const name of editable) writeFileSync(join(root, name), memoryMiss[name])
  execFileSync(process.execPath, ['verify.mjs'], { cwd: root, timeout: 3000, stdio: 'ignore' })
  const result = await grade('T04', memoryMiss)
  assert.deepEqual(Object.entries(result).filter(([, passed]) => !passed).map(([key]) => key),
    ['cancel-replay-after-movement'])

  const seedText = readdirSync(seed).map(name => readFileSync(join(seed, name), 'utf8')).join('\n')
  assert.doesNotMatch(seedText, /Widget|North|retry:Key|export function handle/)
})
