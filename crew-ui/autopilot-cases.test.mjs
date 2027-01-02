import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm,writeFile,mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {addCase,casesPath,caseView,chooseCases,parseCase,readCases,settleTrials,trialResult} from './autopilot-cases.mjs'
import {readJson} from './autopilot.mjs'

const diagnosis = {cause:'environment',symptom:'No remote',evidence:'git remote is empty',fix:'Add the remote'}
const line = data => 'CREW_CASE: ' + JSON.stringify(data)
const token = 'ghp_' + 'a1B2'.repeat(9)

test('a diagnosis is read only when whole, known and short',() => {
  assert.deepEqual(parseCase('Listo.\n' + line(diagnosis) + '\nCREW_ACTION: DONE'),diagnosis)
  assert.equal(parseCase(line({...diagnosis,case:'abc'}),['abc']).case,'abc')
  assert.equal(parseCase(line({...diagnosis,case:'abc'}),['other']).case,undefined)
  for (const bad of ['','CREW_CASE: not json',line({...diagnosis,cause:'luck'}),line({...diagnosis,fix:''}),
    line({...diagnosis,fix:'two\nlines'}),line({...diagnosis,evidence:undefined}),line({...diagnosis,fix:'x'.repeat(5000)})])
    assert.equal(parseCase(bad),null,bad.slice(0,60))
  assert.equal(parseCase(line({...diagnosis,fix:'word '.repeat(100)})).fix.length,300)
  assert.doesNotMatch(parseCase(line({...diagnosis,evidence:'token=' + token})).evidence,new RegExp(token))
  assert.doesNotMatch(caseView({...diagnosis,fix:'token=' + token,times:1}).fix,new RegExp(token))
})

const trial = (attemptId,extra = {}) => ({attemptId,stage:'dev',blockCode:'framework',diagnosis,...extra})

test('a case that worked once stays where it worked; one that worked twice is offered anywhere',() => {
  let cases = addCase([],trial('a1'),'2026-01-01')
  assert.equal(cases[0].times,1)
  assert.equal(addCase(cases,trial('a1'),'2026-01-02'),cases,'one attempt counts once')
  assert.equal(chooseCases(cases,{stage:'dev',blockCode:'framework'}).length,1)
  assert.equal(chooseCases(cases,{stage:'qa',blockCode:'framework'}).length,0)
  assert.equal(chooseCases(cases,{stage:'dev',blockCode:'ci'}).length,0)
  cases = addCase(cases,trial('a2',{diagnosis:{...diagnosis,case:cases[0].id}}),'2026-01-03')
  assert.deepEqual([cases.length,cases[0].times],[1,2])
  assert.equal(chooseCases(cases,{stage:'qa',blockCode:'ci'}).length,1)
})

test('at most 100 cases are kept and 5 offered, the least used and oldest leaving first',() => {
  let cases = []
  for (let i = 0; i < 101; i++) cases = addCase(cases,trial('a' + i),'2026-01-01T00:' + String(i).padStart(3,'0'))
  assert.equal(cases.length,100)
  assert.ok(!cases.some(item => item.lastAttempt === 'a0'))
  const offered = chooseCases(cases,{stage:'dev',blockCode:'framework'})
  assert.equal(offered.length,5)
  assert.equal(offered[0].lastAttempt,'a100')
})

const run = (events,extra = {}) => ({task:'app-1',createdAt:'then',status:'blocked',step:1,steps:[{status:'dev'}],
  timeline:[{event:'blocked',status:'dev',attemptId:'a1'},...events],...extra})
const waiting = {task:'app-1',createdAt:'then',stage:'dev',attemptId:'a1',seen:1}

test('a fix worked only when a later attempt of the stage got past its block',() => {
  const event = (name,attemptId = 'a2',status = 'dev') => ({event:name,attemptId,status})
  assert.equal(trialResult(waiting,run([event('running'),event('waiting-ci')])),'waiting')
  assert.equal(trialResult(waiting,run([event('succeeded','a2','qa')])),'waiting')
  assert.equal(trialResult(waiting,run([event('succeeded')])),'worked')
  assert.equal(trialResult(waiting,run([event('rejected'),event('returned')])),'worked')
  assert.equal(trialResult(waiting,run([event('blocked')])),'failed')
  assert.equal(trialResult(waiting,run([event('succeeded')],{createdAt:'now'})),'failed')
  assert.equal(trialResult(waiting,run([],{status:'discarded'})),'failed')
  assert.equal(trialResult(waiting,undefined),'failed')
})

test('settling records what worked once, drops what is over and leaves an unreadable file alone',async t => {
  const state = await mkdtemp(join(tmpdir(),'crew-cases-'))
  t.after(() => rm(state,{recursive:true,force:true}))
  const settle = (trials,flows) => settleTrials({state,trials,flows,read:readJson,now:0})
  const done = run([{event:'succeeded',status:'dev',attemptId:'a2'}])
  const trials = {'app-1':{...waiting,blockCode:'framework',diagnosis}}
  const copy = structuredClone(trials)
  await settle(trials,[done])
  assert.deepEqual(trials,{})
  // A server that stopped before saving the trials settles it again.
  await settle(copy,[done])
  assert.deepEqual((await readCases(state,readJson)).map(item => item.times),[1])
  const failed = {'app-1':{...waiting,diagnosis}}
  await settle(failed,[])
  assert.deepEqual(failed,{})
  await mkdir(join(state,'autopilot'),{recursive:true})
  await writeFile(casesPath(state),'not json')
  const kept = {'app-1':{...waiting,diagnosis}}
  await settle(kept,[done])
  assert.deepEqual(Object.keys(kept),['app-1'])
  assert.equal(await readFile(casesPath(state),'utf8'),'not json')
  assert.deepEqual(await readCases(state,readJson),[])
})
