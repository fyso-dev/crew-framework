import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enrichFlowHistory } from './flows.mjs'

const task = 'demo-task'
const expected = 'CREW_RESULT: OK'
const full = 'The stage result was verified. '.repeat(60).trim()
const at = second => `2026-01-01T10:00:0${second}.000Z`

// A finished stage whose timeline predates job IDs, plus the jobs that claim its session.
async function legacyRun(t, sessionId, jobIds) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'crew-history-')))
  t.after(() => rm(state, { recursive: true, force: true }))
  const done = join(state, 'scheduler', 'done')
  const chat = join(state, 'operator-chat')
  await mkdir(done, { recursive: true })
  await mkdir(join(chat, 'launches'), { recursive: true })
  for (const id of jobIds) {
    await writeFile(join(done, id + '.json'), JSON.stringify({
      id, flow: true, origin: { session: task }, status: 'dispatched', finishedAt: at(4),
      target: { kind: 'new-session', session: task, agent: 'developer' },
      result: { session: task, sessionId, pid: 123 },
    }))
  }
  await writeFile(join(chat, 'launches', `${task}-${sessionId}.json`), JSON.stringify({
    ticket: task, sessionId, agent: 'developer', pid: 123, label: 'claude-' + sessionId.slice(0, 8), at: at(1),
  }))
  await writeFile(join(chat, `${task}-${sessionId}.log`), `${full}\n${expected}\n`)

  const entry = { session: task, from: 'dev', status: 'review', at: at(5), evidence: full.slice(-1000) }
  const step = (event, number, second) => ({ event, step: number, at: at(second), session: task,
    agent: number === 1 ? 'developer' : 'reviewer' })
  const run = {
    task,
    steps: [{ status: 'dev', agent: 'developer' }, { status: 'review', agent: 'reviewer' }],
    timeline: [step('queued', 1, 0), step('succeeded', 1, 5), step('queued', 2, 6)],
  }
  const message = { session: task, type: 'message', model: 'model', agent: 'developer', sessionId,
    time: at(3), text: `${full}\n${expected}` }
  const enrich = async () => {
    await enrichFlowHistory(state, { [task]: [entry] }, [run], [message])
    return entry.fullEvidence
  }
  return { done, enrich }
}

test('a legacy event finds its job among the newest finished ones, whatever its name', async t => {
  const id = '00000000-0000-4000-8000-000000000000'
  const { done, enrich } = await legacyRun(t, '11111111-1111-4111-8111-111111111111', [id])
  const old = new Date('2025-01-01T00:00:00Z')
  await Promise.all(Array.from({ length: 512 }, async (_, i) => {
    const path = join(done, `ffffffff-ffff-4fff-8fff-${String(i).padStart(12, '0')}.json`)
    await writeFile(path, '{}')
    await utimes(path, old, old)
  }))

  assert.equal(await enrich(), full)
})

test('a legacy event that two jobs match gets no full evidence', async t => {
  const { enrich } = await legacyRun(t, '22222222-2222-4222-8222-222222222222',
    ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'])

  assert.equal(await enrich(), undefined)
})
