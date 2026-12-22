import { test } from 'node:test'
import assert from 'node:assert/strict'
import { optimize, deliveryEvidence, improvements } from './improvement.mjs'
import { loadRules } from './insights.mjs'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const now = Date.now()
const step = {agent:'workflow',model:'claude-sonnet',action:'schema-edit',start:now-10000,end:now-1000,overlap:['schema-edit']}
const tickets = steps => [{session:'ETP-1',steps}]
test('requires recurrence and ignores other roles and unexposed runs', () => {
  assert.equal(optimize(tickets([step,{...step,agent:'alex'}]),[],now).length,0)
  const plans = optimize(tickets([step,step]),[],now)
  assert.equal(plans[0].kind,'overlap')
  assert.equal(optimize(tickets([step,step]),plans,now)[0].after.runs,0)
})
test('withdraws ineffective trials and requires quality review for improvements', () => {
  const plans = optimize(tickets([step,step]),[],now)
  const trial = {...step,experiment:plans[0].id,start:now+1,end:now+1000,overlap:[]}
  const result = values => optimize(tickets(values.map((value,i)=>({...value,run:String(i)}))),plans,now+2000)[0].status
  assert.equal(result([trial,trial]),'trial')
  assert.equal(result([trial,trial,trial]),'review')
  assert.equal(result([trial,trial,{...trial,failed:true}]),'withdrawn')
  assert.equal(optimize([],plans,now+31*86400000)[0].status,'expired')
  assert.equal(optimize(tickets(Array(3).fill({...trial,run:'same'})),plans,now+2000)[0].after.runs,1)
})

test('delivery label overlap alone cannot start a trial or certify an improvement', () => {
  const publication = {...step,action:'schema-publish',overlap:['schema-push']}
  assert.equal(optimize(tickets([publication,publication]),[],now).length,0)
  const old = {key:'workflow/claude-sonnet/delivery',kind:'overlap',status:'review',before:{hits:3}}
  assert.equal(optimize([], [old], now)[0].status,'unverified')
})

test('delivery evidence pairs exact runs and separates prevented, failed and incomplete attempts', async t => {
  const crew = await mkdtemp(join(tmpdir(),'crew-delivery-evidence-'))
  t.after(()=>rm(crew,{recursive:true,force:true}))
  const folder = join(crew,'optimization')
  await mkdir(folder)
  const event = (run, event, extra={}) => ({version:1,ticket:'ETP-1',operation:'publish',
    repo:'a'.repeat(64),run:run.repeat(32),event,time:now-1000,...extra})
  const events = [
    event('a','start'),event('a','end',{exit:0,duration:530}),event('a','end',{exit:0,duration:530}),
    event('b','blocked'),event('b','end',{exit:0,duration:100}),
    event('c','start'),event('c','end',{exit:75,duration:150}),event('d','start'),
    event('e','end',{exit:0,duration:30}),event('f','blocked',{operation:'ci'}),
    event('1','end',{exit:0,duration:0,repo:'b'.repeat(64)}),
    event('2','blocked',{time:now-31*86400000}),event('3','blocked',{repo:'/private/path'}),
  ]
  await writeFile(join(folder,'delivery-events.jsonl'),events.map(row=>JSON.stringify(row)).join('\n') + '\n' +
    JSON.stringify(event('4','blocked')))
  const report = await deliveryEvidence(crew,now)
  assert.equal(report.before,null)
  assert.deepEqual(report.after,{started:3,passed:1,failed:1,incomplete:1,blocked:2})
  const publication = report.scopes.find(row=>row.operation === 'publish')
  assert.deepEqual(publication.after,{started:3,passed:1,failed:1,incomplete:1,blocked:1})
  assert.equal(report.scopes.length,2)
  assert.doesNotMatch(JSON.stringify(report),/\/private\/path/)
})

test('insight plans and the existing rules are stored together and evolve independently', async t => {
  const crew = await mkdtemp(join(tmpdir(),'crew-improvements-'))
  t.after(()=>rm(crew,{recursive:true,force:true}))
  await mkdir(join(crew,'optimization'))
  await writeFile(join(crew,'live.log'),'')
  const legacy = {id:'a',key:'workflow/claude-sonnet/review',kind:'retry',title:'t',action:'a',created:now,status:'review',before:{runs:4,hits:3},after:{runs:3,hits:1},tickets:['ETP-1']}
  const trial = {id:'b',key:'fpy-low/dev/none',kind:'insight-fpy-low',title:'t',action:'a',created:now-1000,status:'trial',
    criterion:{metric:'fpy',rulesVersion:loadRules().version,comparator:'gte',target:0.8,minN:3,baseline:0.5,stage:'dev',cause:null},before:{runs:5,hits:3},after:{runs:0,hits:0},tickets:['ETP-1']}
  await writeFile(join(crew,'optimization','improvements.json'),JSON.stringify([legacy,trial]))
  const attempts = ['ETP-10','ETP-11','ETP-12'].map((ticket,i)=>({attemptId:ticket,ticket,stage:'dev',outcome:'succeeded',tryIndex:0,
    queuedAt:new Date(now+(i+1)*60000).toISOString(),runMin:1,queueMin:1,ownerWaitMin:null,retries:0}))
  const plans = await improvements(crew,{insights:{recommendations:[],attempts},now:now+3600000})
  assert.equal(plans.find(plan=>plan.id === 'a').status,'review')
  const settled = plans.find(plan=>plan.id === 'b')
  assert.deepEqual([settled.status,settled.after.runs,settled.after.value],['review',3,1])
  assert.equal(plans.length,2)
})
