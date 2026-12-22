import assert from 'node:assert/strict'
import { test } from 'node:test'

import { conversationView } from './conversations.mjs'
import { startPreview } from './preview.mjs'
import { samples } from './ticket-samples.mjs'

test('serves every sample as a page and an events feed', async t => {
  const preview = await startPreview({port:0}); t.after(() => preview.close())
  for (const name of Object.keys(samples)) {
    const page = await fetch(preview.url + name + '/')
    assert.equal(page.status, 200)
    assert.match(await page.text(), /data-ui="etendo"/)
    assert.deepEqual(await (await fetch(preview.url + name + '/events')).json(), samples[name])
  }
})
test('refuses writes and unknown samples', async t => {
  const preview = await startPreview({port:0}); t.after(() => preview.close())
  assert.equal((await fetch(preview.url + 'blocked/flow-retry', {method:'POST'})).status, 403)
  assert.equal((await fetch(preview.url + 'missing/')).status, 404)
})
test('samples cover the states they are named after', () => {
  assert.equal(samples.blocked.flows[0].status, 'blocked')
  assert.equal(samples.blocked.flows[0].reason, 'CREW_RESULT: BLOCKED')
  assert.equal(samples['blocked-no-reason'].flows[0].reason, '')
  assert.equal(samples.approval.flows[0].status, 'approval')
  assert.equal(samples['waiting-ci'].flows[0].status, 'waiting-ci')
  assert.deepEqual(samples['no-flow'].flows, [])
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
