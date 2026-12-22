import assert from 'node:assert/strict'
import { test } from 'node:test'

import { conversationView } from './conversations.mjs'
import { chatJobThreads, chatPanelKey } from './operator-chat.mjs'
import { previewLinks, startPreview } from './preview.mjs'
import { samples } from './ticket-samples.mjs'
import { ticketStatus } from './ticket-status.mjs'

test('serves every sample as a page and an events feed', async t => {
  const preview = await startPreview({port:0}); t.after(() => preview.close())
  for (const name of Object.keys(samples)) {
    const page = await fetch(preview.url + name + '/')
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /data-ui="etendo" data-operator="1" data-project="[0-9a-f]{16}"/)
    assert.doesNotMatch(html, /<!-- crew-projects -->/)
    assert.deepEqual(await (await fetch(preview.url + name + '/events')).json(), samples[name])
  }
})
test('refuses writes and unknown samples', async t => {
  const preview = await startPreview({port:0}); t.after(() => preview.close())
  assert.equal((await fetch(preview.url + 'blocked/flow-retry', {method:'POST'})).status, 403)
  assert.equal((await fetch(preview.url + 'missing/')).status, 404)
})
test('the operator preview has ticket, global and unattached threads, and stays read only', async t => {
  const preview = await startPreview({port:0}); t.after(() => preview.close())
  const update = await (await fetch(preview.url + 'running/operator-updates')).json()
  assert.ok(update.reset && update.cursor)
  const threads = chatJobThreads(update.jobs)
  const kinds = threads.map(turns => chatPanelKey(turns[0]))
  assert.ok(kinds.includes('task:DEMO-1'))
  assert.ok(kinds.filter(kind => kind === 'global').length >= 36, 'dozens of global threads')
  assert.ok(kinds.some(kind => kind !== 'global' && !kind.startsWith('task:')), 'a thread without ticket')
  assert.ok(threads.some(turns => turns.length === 64))
  assert.ok(update.jobs.some(job => job.text.length > 200))
  assert.equal(new Set(update.jobs.map(job => job.id)).size, update.jobs.length)
  // The next read waits, as the real server does, so the page does not spin.
  await assert.rejects(fetch(preview.url + 'running/operator-updates?cursor=' + update.cursor, {signal:AbortSignal.timeout(300)}), {name:'TimeoutError'})
  for (const path of ['operator-job', 'operator-ui/state', 'operator-ui/actions'])
    assert.equal((await fetch(preview.url + 'running/' + path, {method:'POST'})).status, 403, path)
})
test('samples cover the states they are named after', () => {
  assert.equal(samples.blocked.flows[0].status, 'blocked')
  assert.equal(samples.blocked.flows[0].reason, 'CREW_RESULT: BLOCKED')
  assert.equal(samples['blocked-no-reason'].flows[0].reason, '')
  assert.equal(samples.approval.flows[0].status, 'approval')
  assert.equal(samples['waiting-ci'].flows[0].status, 'waiting-ci')
  assert.equal(samples.running.flows[0].status, 'running')
  assert.equal(samples.completed.flows[0].status, 'completed')
  // Several causes at once: the flow heads the notice and the rest are listed below it.
  const {flows:[run], taskLocks:[lock], queue:[entry]} = samples.combined
  assert.deepEqual([run.status, run.canRetry, lock.state, entry.status], ['blocked', true, 'unknown', 'waiting'])
  assert.ok(samples.running.progress.some(ticket => ticket.steps.some(step => step.live)))
  assert.deepEqual(samples['no-flow'].flows, [])
  // What the header and the ticket menu hold besides the flow: links, a review, a last delivery and the queue controls.
  const {flows, queue:[review], queueControl, taskHistory, taskLocks:[stale]} = samples.review
  assert.deepEqual(flows, [])
  assert.ok(review.pullRequests.length && review.githubIssues.length && review.note && queueControl)
  assert.equal(review.verdict, 'changes-requested')
  assert.ok(taskHistory['DEMO-1'].length > 1)
  assert.equal(stale.state, 'stale')
  assert.ok(samples.running.flows[0].dagu)
  // More tickets needing attention than the sidebar shows at once, most of them with no events.
  const many = samples.attention
  const held = many.flows.filter(run => ticketStatus({flow:run}).attention)
  assert.ok(held.length > 6)
  assert.ok(held.some(run => !many.events.some(event => event.session === run.task)))
  assert.ok(held.some(run => run.status === 'approval'))
  assert.ok(many.queue.some(item => item.status === 'waiting'))
})
test('stage executions match their conversations', () => {
  for (const [name, sample] of Object.entries(samples)) {
    const {threads} = conversationView(sample.events, sample.progress, sample.instructions)
    const own = threads.filter(thread => thread.session === 'DEMO-1')
    assert.ok(own.length >= 4, name)
    for (const thread of own) {
      assert.ok(thread.step, name + ' ' + thread.agent)
      assert.ok(thread.events.filter(event => event.type === 'tool').length >= 3, name)
      assert.ok(thread.events.some(event => event.status === 'error'), name)
      assert.ok(thread.events.some((event, i) => event.type === 'message' && event.agent !== 'Usuario' &&
        thread.events[i+1]?.type === 'message' && thread.events[i+1].agent === event.agent), name)
      assert.ok(thread.events.some(event => event.agent === 'Usuario' && event.text.length > 600), name)
    }
    for (const session of ['DEMO-2','DEMO-3','DEMO-4']) assert.ok(sample.events.some(event => event.session === session), name)
    for (const run of sample.flows) {
      assert.deepEqual(run.steps.map(step => sample.taskStatusLabels[step.status]),
        ['Contexto','En desarrollo','En revisión','En QA','Publicación'])
      for (const event of run.timeline) assert.ok(own.some(thread => thread.sessionId === event.sessionId) ||
        ['queued','approval-requested'].includes(event.event), name + ' ' + event.event)
    }
  }
})
// The last thing the agent of the last stage said.
const closing = name => {
  const last = Object.keys(samples[name].instructions).at(-1)
  return samples[name].events.findLast(event => event.sessionId === last && event.type === 'message').text
}
test('final messages agree with the stage result', () => {
  assert.match(closing('waiting-ci'), /CREW_RESULT: WAIT_CI$/)
  for (const name of ['blocked', 'blocked-no-reason']) {
    assert.match(closing(name), /check `pruebas-de-muestra`.*rojo[^]*CREW_RESULT: BLOCKED$/)
  }
})
test('printed links open the last stage conversation', () => {
  assert.deepEqual(previewLinks('http://preview/').filter(link => /\/(running|no-flow)\//.test(link)), [
    'http://preview/running/#ticket=DEMO-1&session=de000005-0000-4000-8000-000000000005',
    'http://preview/no-flow/#ticket=DEMO-1&session=de000004-0000-4000-8000-000000000004',
  ])
})
