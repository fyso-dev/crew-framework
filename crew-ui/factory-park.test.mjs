import assert from 'node:assert/strict'
import {execFile, spawn} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'

import {answered,holdsSlot,validPark} from './factory-park.mjs'
import {requestDigest} from './factory-state.mjs'

const park = {version:1,task:'app-1',jobId:'job',step:1,runId:'run',requestId:'flow-1',settled:{checkpoint:'abc'},
  generation:2,state:'parked'}
const run = (changes = {},fields = {}) => ({task:'app-1',jobId:'job',step:1,status:'running',dagu:{runId:'run'},
  park:{...park,...changes},...fields})

test('only a parked pause of this exact attempt that nobody answered gives up the slot',() => {
  assert.equal(holdsSlot(run()),false)
  assert.equal(holdsSlot(run({},{status:'queued'})),false)
  assert.equal(holdsSlot(run({},{status:'stopping'})),true)
  assert.equal(holdsSlot(run({},{status:'completed'})),false)
  for (const changes of [{answeredAt:'2027-01-01T00:00:00Z'},{state:'reserved'},{state:'dispatched'},{jobId:'older'},{step:2},
    {runId:'other'},{task:'app-2'},{version:0},{generation:0},{settled:null},{state:'unknown'}])
    assert.equal(holdsSlot(run(changes)),true,JSON.stringify(changes))
  assert.equal(holdsSlot(run({},{park:undefined})),true)
})

test('an answer counts only until the stage reserves, and only for its attempt',() => {
  const at = '2027-01-01T00:00:00Z'
  assert.equal(answered(run({answeredAt:at})).answeredAt,at)
  assert.equal(answered(run({answeredAt:at,state:'reserved'})),null)
  assert.equal(validPark(run({},{jobId:'next'})),null)
})

test('two processes that resume two answered runs reserve the slot once',async t => {
  const root = await mkdtemp(join(tmpdir(),'crew-factory-park-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const state = join(root,'.crew')
  await mkdir(join(state,'flows'),{recursive:true})
  const flows = new URL('./flows.mjs',import.meta.url).href
  const reserve = `import {reserveFactory} from ${JSON.stringify(flows)}
const [state,task] = process.argv.slice(1)
for (;;) {
  try {
    console.log(JSON.stringify(await reserveFactory(state,{task,attemptId:'job',generation:2,receipt:async () => ({checkpoint:'abc'})})))
    break
  } catch (error) { if (error.code !== 'busy') throw error }
}`
  const child = task => promisify(execFile)(process.execPath,['--input-type=module','-e',reserve,state,task])
  for (let n = 0; n < 5; n++) {
    for (const task of ['app-1','app-2']) await writeFile(join(state,'flows',task + '.json'),JSON.stringify(
      run({task,answeredAt:'2027-01-01T00:00:00Z'},{task,alone:true,steps:[{status:'dev',agent:'developer',engine:'factory'}]})))
    const ids = (await Promise.all(['app-1','app-2'].map(child))).map(({stdout}) => JSON.parse(stdout))
    assert.equal(ids.filter(Boolean).length,1,JSON.stringify(ids))
  }
})

test('a pause told to wait reserves once no flow needs it to be alone, even while another works',async t => {
  const {reserveFactory} = await import('./flows.mjs')
  const state = await mkdtemp(join(tmpdir(),'crew-factory-park-'))
  t.after(() => rm(state,{recursive:true,force:true}))
  await mkdir(join(state,'flows'))
  const save = (task,record) => writeFile(join(state,'flows',task + '.json'),JSON.stringify(record))
  const other = (task,alone) => save(task,{task,jobId:task,step:1,status:'running',alone,timeline:[],
    steps:[{status:'dev',agent:'developer'}]})
  const reserve = () => reserveFactory(state,{task:'app-1',attemptId:'job',generation:2,
    receipt:async () => ({checkpoint:'abc'})})
  await save('app-1',run({answeredAt:'2027-01-01T00:00:00Z',waiting:true},
    {steps:[{status:'dev',agent:'developer',engine:'factory'}]}))
  await other('alone-1',true)
  assert.equal(await reserve(),null)
  await rm(join(state,'flows','alone-1.json'))
  await other('parallel-1')
  assert.ok(await reserve())
})

test('a runner group that holds only a zombie is gone, and one with a process is not',async t => {
  const {runnerGone} = await import('./flows.mjs')
  // A parent that never reaps: it prints the pid of its group leader child and stands still.
  const holder = script => {
    const parent = spawn(process.execPath,['-e',`const {spawn} = require('node:child_process')
const child = spawn(process.execPath,['-e',${JSON.stringify(script)}],{detached:true,stdio:'ignore'})
require('node:fs').writeSync(1,String(child.pid))
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000)`],{stdio:['ignore','pipe','ignore']})
    t.after(() => parent.kill('SIGKILL'))
    return once(parent.stdout,'data').then(([data]) => Number(data))
  }
  const dead = await holder(''), living = await holder('setTimeout(() => {},30000)')
  t.after(() => process.kill(-living,'SIGKILL'))
  await delay(2000)
  assert.equal(await runnerGone({pid:dead}),true)
  assert.equal(await runnerGone({pid:living}),false)
})

test('two equal pauses of one request need two decisions',() => {
  const shown = {id:'flow-1',action:'resume'}
  assert.notEqual(requestDigest({...shown,generation:1}),requestDigest({...shown,generation:2}))
  assert.notEqual(requestDigest(shown),requestDigest({...shown,generation:1}))
})
