import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { formatMonitor } from './blood-monitor.mjs'
import { schedulePreview } from './scheduler.mjs'

test('the monitor shows pending and claimed jobs and keeps blocked flows visible', async t => {
  const state = await mkdtemp(join(tmpdir(), 'crew-monitor-test-'))
  t.after(() => rm(state, {recursive:true, force:true}))
  const id = randomUUID()
  const dueMs = Date.UTC(2026, 11, 28, 21)
  const save = async (folder, job) => {
    const dir = join(state, 'scheduler', folder)
    await mkdir(dir, {recursive:true})
    await writeFile(join(dir, job.id + '.json'), JSON.stringify(job))
  }
  await save('pending', {id, dueMs, flow:{}, target:{session:'flow-session'}})
  await save('claimed', {id:randomUUID(), dueMs:dueMs + 1, target:{session:'dispatch-session', agent:'reviewer'}})
  await save('done', {id:randomUUID(), dueMs, target:{session:'history-session'}})

  const flows = [
    {task:'CREW-1', attemptId:id, status:'queued', step:1, steps:[{status:'review'}]},
    {task:'CREW-2', status:'blocked', step:1, steps:[{status:'design'}]},
    {task:'CREW-3', status:'completed', step:1, steps:[{status:'verify'}]},
  ]
  const report = {totals:{costUsd:0, tickets:2, ticketsWithCost:1, missingAttempts:1},
    tickets:[{ticket:'CREW-1', costUsd:0, missing:1}, {ticket:'CREW-3', costUsd:null, delivered:true}]}

  const snapshot = formatMonitor('/project', flows, await schedulePreview(state), report, new Date(dueMs))
  assert.match(snapshot, /metrics\t2\t1\tUSD 0.0000/)
  assert.match(snapshot, /queue\tCREW-1\tQueued.*USD 0.0000 \(partial\)/)
  assert.match(snapshot, /queue\tdispatch-session\tDispatching/)
  assert.match(snapshot, /queue\tCREW-2\tBlocked.*Unknown/)
  assert.match(snapshot, /cost\tCREW-3\tDelivered\tUnknown/)
  assert.doesNotMatch(snapshot, /history-session|flow-session|queue\tCREW-3/)
})

test('Factory queue ownership and usage remain visible alongside watch events', async () => {
  const { formatFactoryMonitor, taskStages } = await import('./blood-factory.mjs')
  const now = new Date('2026-12-28T22:00:00Z')
  const progress = taskStages([
    {type:'planning',attempt:1}, {type:'attempt',attempt:1},
    {type:'verifying',attempt:1}, {type:'attempt',attempt:2}, {stage:'executing',attempt:2},
  ])
  assert.equal(progress.current, 'executing')
  const snapshot = formatFactoryMonitor('/factory', [
    {id:'task-a',runId:'reserved-run',status:'intervention',reason:'Reservation mismatch'},
  ], [
    {id:'reserved-run',status:'paused',stage:'planning',usd:0,unpriced:true,tokens:100},
    {id:'independent-run',status:'active',stage:progress.current,stages:progress.stages,usd:null,tokens:null},
  ], [{id:'reserved-run',type:'queue-intervention',time:now.toISOString()}], now)
  assert.match(snapshot, /metrics\t1\t1\tUSD 0.0000\tFactory queue\t1/)
  assert.match(snapshot, /queue\ttask-a\tintervention.*Reservation mismatch/)
  assert.match(snapshot, /section\tqueue\tEn ejecución[^\n]*\nqueue\tindependent-run\tEn ejecución[^\n]*\nstages\tPlanificación\t• Implementación ×2\tVerificación/)
  assert.doesNotMatch(snapshot, /queue\treserved-run/)
  assert.match(snapshot, /cost\treserved-run\t100 tokens recorded\tUSD 0.0000 \(partial\)/)
  assert.match(snapshot, /cost\tindependent-run\tTokens unknown\tUnknown/)
  assert.match(snapshot, /section\tactivity\ttask-a[^\n]*\nactivity\tqueue-intervention/)
})
