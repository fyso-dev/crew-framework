import assert from 'node:assert/strict'
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createAgentSummaries, agentSummaryTiming} from './agent-summary.mjs'
import {runSummary, summaryStats} from './summary-model.mjs'

async function fixture(t, reply) {
  const dir = await mkdtemp(join(tmpdir(),'crew-agent-summary-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const bin = join(dir,'claude')
  await writeFile(bin,'#!/bin/sh\ncat >/dev/null\nprintf \'%s\' \'' + JSON.stringify({result:reply,total_cost_usd:0.0001}) + '\'\n')
  await chmod(bin,0o755)
  return {state:join(dir,'state'),env:{...process.env,CREW_CLAUDE_BIN:bin}}
}

const events = [
  {session:'T-1',sessionId:'s1',marker:true,agent:'developer',time:'2026-01-01T10:00:00Z'},
  {session:'T-1',sessionId:'s1',type:'message',agent:'Usuario',text:'Arreglá el login',time:'2026-01-01T10:00:01Z'},
  {session:'T-1',sessionId:'s1',type:'message',agent:'developer',text:'Listo, falta el test',time:'2026-01-01T10:00:02Z'},
]

test('describes the newest run of a role once and serves it from the snapshot',async t => {
  const {state,env} = await fixture(t,'{"title":"Arreglo del login","summary":"Falta el test."}')
  const summaries = createAgentSummaries({state,env})
  await new Promise(done => setTimeout(done,50))
  const now = Date.parse('2026-01-01T10:00:10Z')
  summaries.observe(events,{},now)
  for (let i = 0; i < 100 && !summaries.snapshot().s1; i++) await new Promise(done => setTimeout(done,50))
  assert.deepEqual(summaries.snapshot().s1,{title:'Arreglo del login',summary:'Falta el test.'})
  const saved = JSON.parse(await readFile(join(state,'operator-chat','agent-summaries.json'),'utf8'))
  assert.equal(saved.sessions.s1.title,'Arreglo del login')
})

test('a call still waiting in the shared queue does not start once its signal aborts',async t => {
  const {state,env} = await fixture(t,'{"title":"Uno","summary":"Dos."}')
  const controller = new AbortController()
  const running = runSummary({kind:'agent',id:'first',input:'a',state,env})
  const waiting = runSummary({kind:'operator',id:'second',input:'b',state,env,signal:controller.signal})
  const calls = summaryStats.calls
  controller.abort()
  assert.equal((await running).title,'Uno')
  assert.equal(await waiting,null)
  assert.equal(summaryStats.calls,calls+1)
})

test('a failing model leaves the snapshot empty and does not retry the same input',async t => {
  const {state,env} = await fixture(t,'not json')
  const summaries = createAgentSummaries({state,env,timing:{...agentSummaryTiming}})
  await new Promise(done => setTimeout(done,50))
  const now = Date.parse('2026-01-01T10:00:10Z')
  summaries.observe(events,{},now)
  await new Promise(done => setTimeout(done,600))
  assert.deepEqual(summaries.snapshot(),{})
})
