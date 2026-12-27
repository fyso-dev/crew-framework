import test from 'node:test'
import assert from 'node:assert/strict'
import {declaration,standardSettings,projectRows,withVerdicts} from './audit-standard.mjs'
import {explain} from './audit-rules.mjs'

const today = Date.parse('2026-12-26T23:59:59Z')
const checkedAt = new Date(today).toISOString()
const on = '2026-12-26'
const yes = {yes:'A separate schedule exists',on}
const skip = {skip:'Not used for this project',on}
function check(ids,answer,clean = true) {
  const row = {static:ids.length ? 'unknown' : 'pass',findings:ids.map(id => explain({id})),declaration:declaration(answer,today)}
  const report = withVerdicts({snapshot:{clean},checkedAt,rows:[row]})
  return [row.state,row.onWord,report.met,report.meets,report.onWord]
}

test('problems override declarations, missing and external evidence are distinct, complete rows need no answer',() => {
  assert.deepEqual(check([],skip),['pass',false,1,true,0])
  assert.deepEqual(check(['schedule-unknown']),['ask',false,0,false,0])
  assert.deepEqual(check(['missing-guide','schedule-unknown']),['fail',false,0,false,0])
  assert.deepEqual(check(['schedule-unknown'],yes),['pass',true,1,true,1])
  assert.deepEqual(check(['missing-guide'],skip),['skip',true,1,true,1])
  assert.deepEqual(check(['broken-guide','missing-guide'],yes),['fail',false,0,false,0])
  assert.deepEqual(check(['manual-bypass'],skip),['fail',false,0,false,0])
  assert.deepEqual(check(['invalid-capabilities'],yes),['fail',false,0,false,0])
  assert.deepEqual(check(['schedule-unknown'],yes,false),['ask',false,0,false,0])
})

test('declarations use UTC days, a one-day timezone tolerance and the 180 day boundary',() => {
  const date = days => new Date(today - days*86400000).toISOString().slice(0,10)
  for (const age of [-1,0,180]) assert.equal(declaration({...yes,on:date(age)},today).state,'current')
  assert.equal(check(['tools-unknown'],{...yes,on:date(181)})[0],'ask')
  assert.deepEqual(check([],{...yes,on:date(181)}),['pass',false,1,true,0])
  for (const answer of [{...yes,on:date(-2)},null,[],{yes:'short',on},{...yes,...skip},{...yes,on:'2026-02-30'}]) {
    assert.equal(check([],answer)[0],'fail')
    assert.deepEqual(declaration(answer,today),{state:'invalid'})
  }
})

const spec = {station:'find',title:'check',why:'Fixture',file:'team/rules.md'}
function settings(standard,crew = {}) {
  return standardSettings(new Map([['.openfactory.json',JSON.stringify(standard)],['.crew/config.json',JSON.stringify({audit:crew})]]))
}
test('project expectations reject ambiguity, path traversal, excessive input and shadowing',() => {
  for (const bad of [null,[],{answers:{unknown:yes}},{answers:[]},{expects:{merge:spec}},
    {expects:{bad:{...spec,says:[]}}},{expects:{bad:{...spec,says:['']}}},
    {expects:{bad:{...spec,extra:true}}},{expects:{bad:{...spec,station:'other'}}},
    ...['../file','.git/config','/root','./team','a\\b','a//b'].map(file => ({expects:{bad:{...spec,file}}})),
    {expects:Object.fromEntries(Array.from({length:51},(_,i) => ['test-'+i,spec]))}]) {
    assert.deepEqual([...settings(bad).invalid],['openfactory'])
  }
  const duplicate = settings({answers:{tools:yes},expects:{ok:spec}},{answers:{tools:skip},expects:{ok:spec}})
  assert.ok(duplicate.invalid.has('crew'))
  assert.equal(duplicate.answers.get('tools'),null)
  const map = settings({expects:{ok:{...spec,says:['read  first','other']}}})
  const criteria = value => projectRows(map,new Map([[spec.file,value]]),today,false)[0]
  assert.equal(criteria('read\nfirst and other').static,'pass')
  assert.equal(criteria('other').static,'gap')
  assert.equal(criteria(null).static,'unknown')
})
