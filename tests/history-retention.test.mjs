import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyRetention, boundHistory } from '../crew-ui/retention.mjs'
import { compactHistory } from '../tools/history-retention.mjs'
import { fixture as queueFixture } from './fixtures/evolution-queue.mjs'

const report = fileURLToPath(new URL('../core/report.mjs', import.meta.url))
const limit = 8192
const settleMs = 100

const record = (id, extra) => ({id, task:'Task ' + id, status:'resolved', evidence:'x'.repeat(200),
  agents:{dev:null}, lesson:null, reuses:[], ...extra})
const plain = (from, count) => Array.from({length:count}, (_, i) => record('plain-' + (from + i)))
const lines = records => records.map(item => JSON.stringify(item) + '\n').join('')

function ledger(t, records = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-history-')))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const state = join(root, '.crew')
  mkdirSync(join(state, 'history'), {recursive:true})
  const path = join(state, 'history', 'tasks.jsonl')
  writeFileSync(path, lines(records))
  return {root, state, path, old:path + '.1',
    text:(file = path) => readFileSync(file, 'utf8'),
    ids:(file = path) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).id),
    report:(...args) => execFileSync(process.execPath, [report, '--state-root', root, ...args], {encoding:'utf8'})}
}
const compact = (fx, options) => compactHistory(fx.root, limit, {settleMs, ...options})

test('a ledger below the limit is left alone', async t => {
  const fx = ledger(t, plain(0, 3))
  const before = fx.text()
  await boundHistory(fx.state, {logBytes:limit})
  assert.equal(await compact(fx), false)
  assert.equal(fx.text(), before)
  assert.equal(existsSync(fx.old), false)
})

test('the oldest records move to a private segment and the newest stay in order', async t => {
  const all = plain(0, 60)
  const fx = ledger(t, all)
  await applyRetention(fx.state)
  assert.equal(existsSync(fx.old), false)
  await boundHistory(fx.state, {logBytes:limit})
  assert.ok(statSync(fx.path).size <= limit / 2)
  assert.equal(fx.text(fx.old) + fx.text(), lines(all))
  assert.equal(fx.ids().at(-1), 'plain-59')
  for (const file of [fx.path, fx.old]) assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('records Crew still reads survive, and report and recall accept the result', async t => {
  const goal = 'a'.repeat(64)
  const turn = (id, status, session = 'one') => record(id, {status:'blocked',
    evolution:{session, goal, status, next:'next', blocker:status === 'blocked' ? 'stuck' : null},
    ...(status === 'verified' ? {status:'checkpoint'} : {})})
  const fx = ledger(t, [
    record('first'), record('second', {reuses:['first']}),
    record('text', {lesson:'plain text lesson about widgets'}),
    record('scoped', {lesson:{scope:'local', text:'widgets need a check'}, reuses:['second']}),
    record('queued', {queue:{name:'batch', task:'one'}}),
    turn('verified', 'verified'), turn('old-block', 'blocked'), turn('block-a', 'blocked'), turn('block-b', 'blocked'),
    turn('other', 'blocked', 'two'),
    ...plain(0, 60),
  ])
  const recall = fx.report('--recall', 'widgets')
  assert.equal(await compact(fx), true)
  const kept = fx.ids()
  for (const id of ['first', 'second', 'text', 'scoped', 'queued', 'verified', 'block-a', 'block-b', 'other']) {
    assert.ok(kept.includes(id), id)
  }
  assert.deepEqual(fx.ids(fx.old).slice(0, 2), ['old-block', 'plain-0'])
  assert.equal(fx.report('--recall', 'widgets'), recall)
  assert.match(fx.report(), /Older records are in \.crew\/history\/tasks\.jsonl\.1/)
})

test('report mentions older records only when there are some', t => {
  const fx = ledger(t, plain(0, 2))
  assert.doesNotMatch(fx.report(), /Older records/)
})

test('a queue resumes on a compacted ledger without running a task again', async t => {
  const fx = queueFixture(t)
  fx.seed('batch')
  const first = fx.invoke('batch')
  assert.equal(first.status, 0, first.stderr)
  const path = join(fx.history, 'tasks.jsonl')
  const receipts = fx.outcomes()
  appendFileSync(path, lines(plain(0, 60)))
  assert.equal(await compactHistory(fx.state, limit, {settleMs}), true)
  assert.deepEqual(fx.outcomes().slice(0, receipts.length), receipts)
  const calls = fx.calls().length
  const again = fx.invoke('batch')
  assert.equal(again.status, 0, again.stderr)
  assert.equal(fx.calls().length, calls)
})

test('an invalid or incomplete line, a symlink or a hard link leave the ledger as it was', async t => {
  for (const damage of ['not json\n', '[1]\n', '{"id":"half"']) {
    const fx = ledger(t, plain(0, 60))
    appendFileSync(fx.path, damage)
    const before = fx.text()
    assert.equal(await compact(fx), false)
    assert.equal(fx.text(), before)
    assert.equal(existsSync(fx.old), false)
  }
  for (const link of [linkSync, symlinkSync]) {
    const fx = ledger(t)
    const target = join(fx.root, 'elsewhere')
    writeFileSync(target, lines(plain(0, 60)))
    rmSync(fx.path)
    link(target, fx.path)
    assert.equal(await compact(fx), false)
    await boundHistory(fx.state, {logBytes:limit})
    assert.equal(fx.text(target), lines(plain(0, 60)))
    assert.equal(existsSync(fx.old), false)
  }
})

test('lines appended to the old file during a compaction reach the new ledger', async t => {
  const fx = ledger(t, plain(0, 60))
  const writer = openSync(fx.path, 'a')
  t.after(() => closeSync(writer))
  let timer
  await compact(fx, {afterSnapshot:() => {
    writeSync(writer, lines([record('during')]))
    // Runs once the ledger has been replaced, through the descriptor of the old file.
    timer = setTimeout(() => writeSync(writer, lines([record('after')])), 0)
  }})
  clearTimeout(timer)
  assert.deepEqual(fx.ids().slice(-3), ['plain-59', 'during', 'after'])
})

test('a late lesson is placed before a record that reused it in the new ledger', async t => {
  const fx = ledger(t, plain(0, 60))
  const writer = openSync(fx.path, 'a')
  t.after(() => closeSync(writer))
  let timer
  await compact(fx, {afterSnapshot:() => {
    // Runs once the ledger has been replaced: the lesson goes to the old file, its consumer to the new one.
    timer = setTimeout(() => {
      writeSync(writer, lines([record('late', {lesson:'late rule'})]))
      appendFileSync(fx.path, lines([record('consumer', {reuses:['late']})]))
    }, 0)
  }})
  clearTimeout(timer)
  assert.deepEqual(fx.ids().slice(-3), ['plain-59', 'late', 'consumer'])
  assert.doesNotThrow(() => fx.report())
})

test('a held evolution lock skips the pass', async t => {
  const fx = ledger(t, plain(0, 60))
  const before = fx.text()
  const holder = spawn('perl', ['-MFcntl=:flock', '-e',
    '$| = 1; open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; print "held"; sleep 60',
    join(fx.state, 'history', '.evolution.lock')], {stdio:['ignore', 'pipe', 'inherit']})
  t.after(() => holder.kill())
  await once(holder.stdout, 'data')
  await boundHistory(fx.state, {logBytes:limit})
  assert.equal(fx.text(), before)
  assert.equal(existsSync(fx.old), false)
})

test('the segment is replaced by the next compaction, and only when records move', async t => {
  const fx = ledger(t, plain(0, 60))
  await compact(fx)
  const first = fx.text(fx.old)
  assert.equal(await compact(fx), false)
  assert.equal(fx.text(fx.old), first)
  appendFileSync(fx.path, lines(plain(60, 40)))
  assert.equal(await compact(fx), true)
  assert.notEqual(fx.text(fx.old), first)
  assert.ok(!fx.ids(fx.old).includes('plain-0'))
})

test('protected records over the limit stay, and the rest move once they add up', async t => {
  const protectedRecords = Array.from({length:60}, (_, i) => record('lesson-' + i, {lesson:'rule ' + i}))
  const fx = ledger(t, [...protectedRecords, record('plain-a')])
  assert.equal(await compact(fx), false)
  appendFileSync(fx.path, lines(plain(0, 10)))
  assert.equal(await compact(fx), true)
  assert.deepEqual(fx.ids(), protectedRecords.map(item => item.id))
})
