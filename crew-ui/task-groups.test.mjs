import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { dashboardSource } from './dashboard-source.mjs'

import { linkTask } from '../tools/task-links.mjs'
import { capacity, wipConfig } from '../tools/wip.mjs'
import { conversationView } from './conversations.mjs'
import { assertStandalone } from './flow-policy.mjs'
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

test('declared links group arbitrary names by stage, after registered flows and before name suffixes', async t => {
  const state = await fixture(t)
  linkTask(state,'maria',{task:'a/app#7',stage:'review'})
  linkTask(state,'nightly',{task:'a/app#7'})
  linkTask(state,'fix-42-qa',{task:'a/app#7',stage:'plan'})
  linkTask(state,'zed',{task:'a/app#7',stage:'dev'})
  linkTask(state,'fb-539-review',{task:'a/other#1',stage:'dev'})
  const view = await groupedTaskView(state,['maria','nightly','fix-42-qa','zed','fb-539-review','fb-54-dev','fb-54-qa'])
  assert.deepEqual(view.sessionGroups['app-7'],['fix-42-qa','zed','maria','nightly'])
  assert.deepEqual(view.taskRefs,{'app-7':'a/app#7'})
  assert.deepEqual(view.taskStages,{maria:'review','fix-42-qa':'plan',zed:'dev'})
  linkTask(state,'zed',{stage:'qa'})
  const moved = await groupedTaskView(state,['zed'])
  assert.deepEqual(moved.taskStageHistory.zed.map(([,stage]) => stage),['dev','qa'])
  assert.ok(moved.taskStageHistory.zed.every(([since]) => Number.isFinite(since)))
  assert.deepEqual(view.sessionGroups['fb-54'],['fb-54-dev','fb-54-qa'])
  // The registered flow keeps the session it ran; the link does not move it.
  assert.equal(view.taskKeys['fb-539-review'],'fb-539')
})

test('a link never gets a session past the flow that owns its task, by its name or by its declared task', async t => {
  const state = await fixture(t)
  await writeFile(join(state,'workflow.json'),JSON.stringify({flowPolicy:{strict:true}}))
  await assert.rejects(assertStandalone(state,'free-name','qa',false,'fb-539'),/flujo/)
  linkTask(state,'free-name',{task:'fb-539',stage:'qa'})
  await assert.rejects(assertStandalone(state,'free-name','qa'),/flujo/)
  await assert.rejects(assertStandalone(state,'fb-539-dev','qa',false,'app-1'),/flujo/)
  await assertStandalone(state,'other-name','qa',false,'app-1')
})

test('WIP admission sees another live session of the declared task', async t => {
  const state = await fixture(t)
  await writeFile(join(state,'wip.json'),'{}')
  const config = wipConfig(state)
  await mkdir(join(state,'operator-chat'))
  linkTask(state,'maria',{task:'a/app#7'})
  await writeFile(join(state,'operator-chat','session-maria.lock'),String(process.pid))
  const {verdict} = await capacity(state,config,'nightly','qa','app-7')
  assert.ok(verdict.reasons.some(reason => reason.includes('maria')))
  assert.equal((await capacity(state,config,'nightly','qa','app-8')).verdict.ok,true)
})

test('the thread list shows declared stages in order and keeps two stages of one role apart', () => {
  const node = () => ({children:[], dataset:{}, textContent:'', append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = items }, setAttribute() {}, remove() {},
    insertBefore(item,before) { const at = this.children.indexOf(before); this.children.splice(at < 0 ? this.children.length : at,0,item) },
    get lastElementChild() { const last = this.children.at(-1); return {remove:() => this.children.splice(this.children.lastIndexOf(last),1)} }})
  const list = node(), nodes = {'#thread-list':list, '#log-evidence':Object.assign(node(),{hidden:true})}
  const between = (start,end) => dashboardSource.slice(dashboardSource.indexOf(start),dashboardSource.indexOf(end))
  const context = {
    URLSearchParams, document:{querySelector:selector => nodes[selector]},
    element:(tag,text,className) => Object.assign(node(),{tag, textContent:text ?? '', className}), mascot:node,
    taskStatusLabels:{planned:'Planificada', dev:'En desarrollo', review:'En revisión'},
    // 'build' moved to review after its first run: that run keeps the stage it ran in.
    taskStages:{late:'review', early:'plan', build:'review'},
    taskStageHistory:{late:[[0,'review']], early:[[0,'plan']], build:[[0,'dev'],[3500,'review']]},
    selected:'app-1', etendo:false, flows:[], roleChoice:'', chosenSession:'', hasLoaded:true, supervisorMessages:[], progressData:[],
    threadRows:new Map(), historyView:{}, threadSummaries:{}, firstStepsEmpty:{hidden:true},
    executionState:() => ['Terminó',''], stageOf:() => '', plainText:text => text, roleLabel:name => name, relativeStamp:() => '',
    taskKey:() => 'app-1', sessionMatches:() => true, isAutopilot:() => false, isSupervisor:() => false, isConversationActivity:() => true,
  }
  const threads = [['late','developer',1],['build','developer',2],['early','developer',3]].map(([session,agent,n]) =>
    ({session, agent, sessionId:'id-' + session, run:1, time:new Date(n*1000).toISOString(), events:[]}))
  threads.push({...threads[1], sessionId:'id-build-2', run:2, time:new Date(4000).toISOString()})
  runInNewContext(between('const sessionStage = ','const devVersion') +
    between('function renderThreadList(','globalThis.crewDesignThreads') + '}\nrenderThreadList(threads)', {...context, threads})
  const titles = list.children.filter(row => row.className === 'thread-row').map(row => row.children[0].children[1].textContent)
  assert.deepEqual(titles,['developer · Planificada · Ejecución 1','developer · En desarrollo · Ejecución 1','developer · En revisión · Ejecución 2'])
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
