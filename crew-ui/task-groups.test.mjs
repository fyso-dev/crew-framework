import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { capacity, wipConfig } from '../tools/wip.mjs'
import { conversationView } from './conversations.mjs'
import { groupedTaskView } from './operator.mjs'
import { setTaskStatus } from './task-status.mjs'

async function fixture(t) {
  const state = await mkdtemp(join(tmpdir(), 'crew-group-'))
  t.after(() => rm(state,{recursive:true,force:true}))
  await mkdir(join(state,'flows'))
  await writeFile(join(state,'flows','fb-539.json'), JSON.stringify({
    task:'fb-539', flow:'review', status:'running', step:2, session:'fb-539',
    steps:[{status:'review',agent:'reviewer'},{status:'qa',agent:'qa'}],
    timeline:[{event:'succeeded',step:1,session:'fb-539-review'},{event:'running',step:2,session:'fb-539'}],
  }))
  return state
}

test('one task combines observed legacy stages and canonical runs without inventing a session for a planned stage', async t => {
  const state = await fixture(t)
  const legacy = ['fb-539-dev','fb-539-review']
  const initial = await groupedTaskView(state,legacy)
  assert.deepEqual(initial.sessionGroups,{'fb-539':legacy})
  assert.equal(initial.taskKeys['fb-539'],'fb-539')
  await setTaskStatus(state,'fb-539-review','review')
  await setTaskStatus(state,'fb-539','qa')
  const view = await groupedTaskView(state,[...legacy,'fb-539','fb-539','fb-54-dev'])
  assert.deepEqual(view.sessionGroups,{'fb-539':[...legacy,'fb-539'],'fb-54':['fb-54-dev']})
  assert.ok(!Object.hasOwn(view.taskKeys,'fb-539-qa'))
  for (const session of [...legacy,'fb-539']) {
    assert.equal(view.taskKeys[session],'fb-539')
    assert.equal(view.taskStatuses[session],'qa')
  }
  assert.deepEqual(view.taskHistory['fb-539'].map(entry => entry.status),['review','qa'])
  assert.equal(view.taskStatuses['fb-54'],'unset')
})

test('task chronology interleaves historical and canonical messages without losing repeated agent threads', () => {
  const event = (session,agent,n,sessionId) => ({
    type:'message',session,agent,sessionId,text:'message ' + n,time:new Date(n*1000).toISOString(),
  })
  const events = [
    event('fb-539-dev','supervisor',1),event('fb-539-review','reviewer',2),
    event('fb-539-dev','developer',3),event('fb-539','qa',4,'first'),event('fb-539','qa',5,'second'),
  ]
  const view = conversationView(events,[],{},{chronological:true})
  assert.deepEqual(view.groups.map(group => group.anchor.time),events.map(item => item.time))
  assert.deepEqual(view.threads.map(thread => [thread.session,thread.sessionId,thread.reply]),[
    ['fb-539','first','message 4'],['fb-539','second','message 5'],
  ])
  assert.deepEqual(conversationView(events,[]).groups[0].replies.map(row => row.agent),['developer'])
})

test('WIP admission treats canonical and legacy locks as the same task in both directions', async t => {
  const state = await fixture(t)
  await writeFile(join(state,'wip.json'),'{}')
  const config = wipConfig(state)
  await mkdir(join(state,'operator-chat'))
  for (const [held,requested] of [['fb-539-dev','fb-539'],['fb-539','fb-539-review']]) {
    const lock = join(state,'operator-chat','session-' + held + '.lock')
    await writeFile(lock,String(process.pid))
    const {verdict} = await capacity(state,config,requested,'qa')
    assert.equal(verdict.ok,false)
    assert.ok(verdict.reasons.some(reason => reason.includes(held)))
    assert.equal((await capacity(state,config,'fb-54','qa')).verdict.ok,true)
    await rm(lock)
  }
})
