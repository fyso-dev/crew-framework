import assert from 'node:assert/strict'
import {chmodSync,linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {readOperations,sanitizeOperations} from './audit-operations.mjs'

const at = n => new Date(n*1000).toISOString()
const event = (event,status,n) => ({event,status,at:at(n),attemptId:'attempt-'+n,reason:'private action text'})
const run = (task,start=0) => ({task,status:'blocked',createdAt:at(start),updatedAt:at(start+20),
  prompt:'private prompt',timeline:[event('rejected','review',start+1),event('retry','dev',start+2),
    event('rejected','qa',start+3),event('blocked','push',start+4)]})
const empty = {runs:0,blocked:0,completed:0,reviewRejections:0,qaRejections:0,pushBlocks:0,
  retries:0,duplicates:0,omitted:0,unreadable:0}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'crew-operations-')))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const state = join(root,'.crew')
  mkdirSync(state,{mode:0o700})
  function put(path,data) {
    const file = join(state,path)
    mkdirSync(dirname(file),{recursive:true,mode:0o700})
    writeFileSync(file,typeof data === 'string' ? data : JSON.stringify(data),{mode:0o600})
    return file
  }
  return {root,state,put}
}

test('keeps flow outcomes separate from archived snapshots, grades and task identity',async t => {
  const {root,put} = fixture(t)
  assert.deepEqual(await readOperations(root),{live:empty,archived:empty})
  const current = run('private-task',30)
  current.timeline.push({...current.timeline.at(-1)})
  put('flows/private-task.json',current)
  put('flows/private-task.json.bak-retry',current)
  put('flows-archive/private-task.json.archived-latest',current)
  const old = run('private-task')
  put('flows-archive/private-task.json.archived-b.json',old)
  put('flows-archive/private-task.json.archived-a',{...old,status:'completed',updatedAt:at(29),
    timeline:[...old.timeline,event('retry','push',21),event('completed','push',29)]})
  put('flows-archive/other.json',{...run('other'),status:'running',timeline:[event('running','review',1)]})
  // A run a new one replaced, beside its design record.
  const stem = 'flows/completed/private-task-11111111-2222-4333-8444-555555555555'
  put(stem+'.json',{...run('private-task',60),status:'completed'})
  put(stem+'.design.json',run('private-task',60))
  const observed = await readOperations(root)
  assert.deepEqual(observed,{
    live:{...empty,runs:1,blocked:1,reviewRejections:1,qaRejections:1,pushBlocks:1,retries:1},
    archived:{...empty,runs:3,completed:2,reviewRejections:2,qaRejections:2,pushBlocks:2,retries:3,duplicates:2},
  })
  assert.deepEqual(sanitizeOperations(observed),observed)
  assert.doesNotMatch(JSON.stringify(observed),/private|accepted|approval|verdict/i)
})

test('rejects foreign, unsafe, versioned and malformed data without following aliases',async t => {
  const {root,state,put} = fixture(t)
  const source = put('other/alias.json',run('alias'))
  put('flows/valid.json',run('valid'))
  symlinkSync(source,join(state,'flows/alias.json'))
  symlinkSync(join(state,'other'),join(state,'flows-archive'),'dir')
  linkSync(put('other/hard.json',run('hard')),join(state,'flows/hard.json'))
  chmodSync(put('flows/unsafe.json',run('unsafe')),0o666)
  put('flows/large.json','x'.repeat(2*1024*1024+1))
  put('flows/long.json',{...run('long'),timeline:Array(4097).fill(event('retry','dev',3))})
  put('flows/foreign.json',run('someone-else'))
  put('flows/tracked.json',run('tracked'))
  put('flows/invalid.json','{')
  put('flows/missing.json',{task:'missing',timeline:[]})
  put('flows/clock.json',{...run('clock'),timeline:[event('blocked','push',42)]})
  const files = new Map([['.crew/flows/tracked.json',null]])
  const report = await readOperations(root,files)
  assert.deepEqual(report.live,{...empty,runs:1,blocked:1,reviewRejections:1,qaRejections:1,pushBlocks:1,retries:1,unreadable:10})
  assert.deepEqual(report.archived,{...empty,unreadable:1})
  chmodSync(state,0o777)
  assert.deepEqual((await readOperations(root)).live,{...empty,unreadable:1})
})

test('caps files per directory in name order and discloses omitted records',async t => {
  const {root,put} = fixture(t)
  for (let i=128; i>=0; i--) {
    const name = 'ticket-'+String(i).padStart(3,'0')
    put('flows/'+name+'.json',{...run(name),status:i===128 ? 'completed' : 'blocked'})
  }
  put('flows-archive/past.json.archived-old',run('past'))
  const summary = await readOperations(root)
  assert.equal(summary.live.runs,128)
  assert.equal(summary.live.blocked,128)
  assert.equal(summary.live.completed,0)
  assert.equal(summary.live.omitted,1)
  assert.equal(summary.archived.runs,1)
  assert.deepEqual(sanitizeOperations(summary),summary)
})

test('the two archive folders share one entry budget',async t => {
  const {root,put} = fixture(t)
  for (let i=0; i<2000; i++) put('flows-archive/past.json.archived-'+i,run('past'))
  put('flows/completed/past-1.json',run('past',30))
  const summary = await readOperations(root)
  assert.equal(summary.archived.unreadable,1)
  assert.equal(summary.archived.runs,1)
  assert.deepEqual(sanitizeOperations(summary),summary)
})

test('an archive has a separate byte budget and never consumes the live allowance',async t => {
  const {root,put} = fixture(t)
  const padding = ' '.repeat(2*1024*1024-1024)
  for (let i=0; i<5; i++) put('flows/large-'+i+'.json',JSON.stringify(run('large-'+i))+padding)
  put('flows-archive/past.json.archived-old',run('past'))
  const summary = await readOperations(root)
  assert.equal(summary.live.runs,4)
  assert.equal(summary.live.omitted,1)
  assert.equal(summary.archived.runs,1)
  assert.deepEqual(sanitizeOperations(summary),summary)
})

test('only bounded numeric observations survive an edited private status record',() => {
  const raw = {live:{...empty,unknown:'hide',runs:1},archived:empty,text:'private'}
  assert.deepEqual(sanitizeOperations(raw),{live:{...empty,runs:1},archived:empty})
  for (const change of [{blocked:2},{blocked:1,completed:1},{runs:NaN},{runs:129},{runs:-1},{runs:0.5},
    {reviewRejections:4097},{pushBlocks:'1'},{retries:undefined},{qaRejections:Infinity},{omitted:2001}]) {
    assert.throws(() => sanitizeOperations({...raw,live:{...raw.live,...change}}),/Invalid operational/)
  }
  assert.throws(() => sanitizeOperations({live:empty}),/Invalid operational/)
})
