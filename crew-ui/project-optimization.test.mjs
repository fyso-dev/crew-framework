import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { projectOptimization } from './server.mjs'

const first = 'a'.repeat(24)
const second = 'b'.repeat(24)
const third = 'c'.repeat(24)
const time = new Date(Math.floor(Date.now()/1000)*1000 - 3600000)
const at = minutes => new Date(+time + minutes*60000).toISOString()
const row = (id,ticket,filter,raw,sent,agent = 'developer',operation = 'log') => ({
  kind:'run',id,ticket,filter,raw,sent,agent,operation,time:at(0),output:'PRIVATE COMMAND OUTPUT',
})
const event = (session,agent,action,minutes,text,requested = true,type = 'activity') => ({
  time:at(minutes),session,agent,action,text,requested,type,
})

async function metricsFixture(t, rows) {
  const root = await mkdtemp(join(tmpdir(),'crew-project-optimization-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const state = join(root,'.crew')
  const folder = join(state,'optimization','context')
  await mkdir(folder,{recursive:true,mode:0o700})
  await writeFile(join(folder,'metrics.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n') + '\n',{mode:0o600})
  return {root,state,folder}
}

test('project metrics distinguish RTK, Crew filters and full output, and support evidence by agent and operation', async t => {
  const {state} = await metricsFixture(t,[
    row(first,'task-101','rtk-log',24000,1000),
    row(second,'task-202','crew-log',19000,2000),
    row(third,'task-303','full',400,400),
    row('d'.repeat(24),'task-404','crew-log',21000,3000,'reviewer'),
    row('e'.repeat(24),'task-505','crew-checks',22000,3400,'developer','tests'),
    row('f'.repeat(24),'task-202','rtk-pretend',30000,100),
    {kind:'read',id:first,ticket:'task-101',sent:45000},
    {kind:'read',id:second,ticket:'wrong-session',sent:300},
    {kind:'read',id:'0'.repeat(24),sent:600},
    null,
  ])
  const result = await projectOptimization(state,[])
  const {command,show,...summary} = result.context
  assert.deepEqual(summary,{runs:5,raw:86400,sent:9800,recovered:45000,net:31600,
    reads:1,rtk:1,native:3,full:1,operation:'log'})
  assert.equal(command,'crew context build-log npm run build')
  assert.deepEqual(show,{session:'task-505',command:'crew show ' + 'e'.repeat(24)})
  assert.equal(result.coverage.largeOutputs,4)
  assert.equal(result.coverage.groupedRuns,5)
  assert.equal(result.improvements.length,1)
  const [plan] = result.improvements
  assert.equal(plan.key,'developer/log')
  assert.deepEqual(plan.before,{hits:2,runs:3})
  assert.deepEqual(plan.evidence.map(({session,filter,raw,sent,recovered})=>[session,filter,raw,sent,recovered]),[
    ['task-101','rtk-log',24000,1000,45000],['task-202','crew-log',19000,2000,0],
  ])
  assert.match(plan.check,/próximas 3/)
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE COMMAND OUTPUT|rtk-pretend|wrong-session/)
})

test('project handoffs pair the latest completion only with the next action in the same task and keep agent scopes', async t => {
  const {state} = await metricsFixture(t,[])
  const events = [
    event('task-101','developer','implementation-task-101',0,'START model=local'),
    event('task-101','developer','implementation-task-101',1,'END exit=0 60000ms'),
    event('task-101','reviewer','review-task-101',2,'START model=local'),
    event('task-101','reviewer','review-task-101',3,'END exit=0 60000ms'),
    event('unrelated','supervisor','inspect',4,'START'),
    event('task-101','supervisor','say',23,'PRIVATE HANDOFF TEXT',false,'message'),
    event('task-101','supervisor','inspect',24,'START'),
    event('task-202','reviewer','listen',5,'USAGE input=100 output=40',false),
    event('task-202','supervisor','inspect',26,'START'),
    event('task-303','reviewer','listen',6,'USAGE input=1 output=2',false),
    event('task-303','supervisor','inspect',7,'START'),
    event('task-404','developer','listen',8,'USAGE input=3 output=4',false),
    event('task-404','supervisor','inspect',28,'START'),
    event('task-505','reviewer','listen',9,'USAGE input=1 output=2',false),
    event('task-606','reviewer','review-task-606',10,'FAIL exit=1 1000ms'),
    event('task-606','supervisor','inspect',29,'START'),
  ]
  const result = await projectOptimization(state,events)
  assert.equal(result.coverage.handoffs,4)
  assert.equal(result.coverage.pendingHandoffs,1)
  assert.equal(result.coverage.completed,2)
  assert.deepEqual(result.turns.find(turn=>turn.session === 'task-202'),{session:'task-202',turns:1,input:100,output:40})
  const [plan] = result.improvements
  assert.equal(result.improvements.length,1)
  assert.equal(plan.key,'reviewer/supervisor')
  assert.deepEqual(plan.before,{hits:2,runs:3})
  assert.deepEqual(plan.evidence,[
    {session:'task-101',completion:'review-task-101',action:'say',from:at(3),to:at(23),elapsedMs:1200000},
    {session:'task-202',completion:'listen',action:'inspect',from:at(5),to:at(26),elapsedMs:1260000},
  ])
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE HANDOFF TEXT/)
})

test('operational patterns group issue-specific labels without merging agents and preserve a verified result', async t => {
  const {state} = await metricsFixture(t,[])
  const failures = [
    ['task-101','developer','test-task-101'],['task-202','developer','task-202-test'],
    ['task-303','reviewer','test-task-303'],
  ].flatMap(([task,agent,label],index)=>[
    event(task,agent,label,index,'START model=local'),
    event(task,agent,label,index+1,'FAIL exit=1 60000ms'),
  ])
  const result = await projectOptimization(state,failures)
  assert.equal(result.improvements.length,1)
  const [candidate] = result.improvements
  assert.equal(candidate.key,'developer/local/test')
  assert.deepEqual(candidate.tickets,['task-202','task-101'])
  assert.deepEqual(candidate.evidence.map(row=>row.action),['task-202-test','test-task-101'])
  const verified = {...candidate,status:'verified',after:{runs:3,hits:0,failures:0,seconds:4}}
  await writeFile(join(state,'optimization','improvements.json'),JSON.stringify([verified]),{mode:0o600})
  const after = await projectOptimization(state,failures)
  assert.equal(after.improvements.length,1)
  assert.equal(after.improvements[0].status,'verified')
  assert.deepEqual(after.improvements[0].after,verified.after)
})

test('project panels show coverage without findings and render actionable measured evidence', async t => {
  const {state,folder,root} = await metricsFixture(t,[
    row(first,'task-101','rtk-log',24000,1000),
    row(second,'task-202','crew-log',19000,2000),
    {kind:'read',id:first,sent:45000},
  ])
  const optimization = await projectOptimization(state,[])
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const sections = page.slice(page.indexOf('let improvementSignature'),page.indexOf('function statusLabel')) +
    page.slice(page.indexOf('let optimizationSignature'),page.indexOf('function renderOptimization()'))
  const panels = new Map()
  function node(_tag,text) {
    return {text,children:[],append(...items) { this.children.push(...items) },
      replaceChildren(...items) { this.children = items },setAttribute() {},addEventListener(type,fn) { this[type] = fn }}
  }
  const copied = []
  runInNewContext(sections + '\nrenderProjectOptimization(); renderImprovements();', {
    all:[],usage:{},etendo:false,optimization,element:node,URLSearchParams,
    document:{querySelector(selector) {
      if (!panels.has(selector)) panels.set(selector,node())
      return panels.get(selector)
    }},
    mascot:()=>node(),navigator:{clipboard:{writeText:async input=>copied.push(input)}},
  })
  const flatten = value => typeof value === 'string' ? [value] : [value.text,...value.children.flatMap(flatten)]
  const buttons = value => typeof value === 'string' ? [] : [...(value.click ? [value] : []),...value.children.flatMap(buttons)]
  const saver = panels.get('#optimization-reports')
  assert.match(flatten(saver).join(' '),/Resúmenes con RTK 1.*Filtros nativos de Crew 1.*Ahorro neto negativo -5\.000 B/)
  await buttons(saver)[0].click()
  assert.deepEqual(copied,['crew context build-log npm run build'])
  const improvement = flatten(panels.get('#improve')).join(' ')
  assert.match(improvement,/Salidas grandes repetidas.*2 de 2/)
  assert.match(improvement,/task-101.*24\.000 B originales.*45\.000 B recuperados/)
  assert.match(improvement,/Cómo verificar/)

  const symlinkState = join(root,'linked-state')
  await mkdir(join(symlinkState,'optimization'),{recursive:true})
  await symlink(folder,join(symlinkState,'optimization','context'))
  const empty = await projectOptimization(symlinkState,[])
  assert.equal(empty.context.runs,0)
  assert.equal(empty.coverage.contextRuns,0)
  assert.equal(empty.coverage.handoffs,0)
  assert.deepEqual(empty.improvements,[])
  runInNewContext(sections + '\nrenderImprovements();', {
    all:[],etendo:false,optimization:empty,element:node,mascot:()=>node(),
    document:{querySelector:selector=>panels.get(selector)},
  })
  assert.match(flatten(panels.get('#improve')).join(' '),/Cobertura.*0 ejecuciones de contexto.*Aún no hay evidencia/)
})
