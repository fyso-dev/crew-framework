import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {area,consumeUiActions,queueUiAction,workspaceId,writeJson} from './operator.mjs'
import {operatorUpdates} from './operator-updates.mjs'
import {startGlobalUi} from './server.mjs'

async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-updates-')))
  const state = join(workspace,'.crew')
  await mkdir(area(state),{recursive:true})
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const write = (name,data)=>writeJson(join(area(state),name+'.json'),data)
  return {workspace,state,project:workspaceId(workspace),write,
    poll:operatorUpdates({workspace,state,timeout:100,interval:10}),
    save:jobs=>write('jobs',{workspace,jobs,sessions:jobs.map(job=>job.sessionId)})}
}

const job = () => ({id:randomUUID(),sessionId:randomUUID(),thread:randomUUID(),parentId:null,
  at:Date.now(),text:'work',status:'done',answer:'ok',tools:[]})

test('operator cursors describe each tab independently and only send changed public records',async t=>{
  const {poll,save,workspace,write} = await fixture(t)
  const a=job(), b=job(), c=job()
  await save([a,b,c])
  const first = await poll()
  assert.equal(first.reset,true)
  assert.equal(first.jobs.length,3)
  assert.equal(first.thread.details.cwd,workspace)
  assert.equal(await poll(first.cursor),null)
  const next = poll(first.cursor)
  await save([a,{...b,answer:'updated'}])
  const delta = await next
  assert.deepEqual(delta.removed,[c.id])
  assert.deepEqual(delta.jobs.map(j=>j.answer),['updated'])
  assert.ok(!delta.thread && !delta.reset)
  assert.deepEqual((await poll(first.cursor)).jobs,delta.jobs)
  await write('project-chat',{workspace,sessions:[],messages:[],rev:1})
  const chat = await poll(delta.cursor)
  assert.equal(chat.thread.rev,1)
  assert.equal(chat.jobs,undefined)
  const other = await fixture(t)
  const reset = await other.poll(chat.cursor)
  assert.equal(reset.reset,true)
  assert.equal(reset.thread.details.cwd,other.workspace)
  assert.deepEqual(reset.jobs,[])
})

test('pending actions wake every poll until consumed and never cross project boundaries',async t=>{
  const {state,project,poll,write} = await fixture(t)
  await queueUiAction(state,project,{action:'select'})
  const first = await poll()
  assert.equal(first.actionsPending,true)
  assert.equal((await poll(first.cursor)).actionsPending,true)
  assert.equal((await consumeUiActions(state,project)).length,1)
  await write('ui-actions',[{project,at:Date.now()-70000},{project:'other',at:Date.now()}])
  assert.equal(await poll(first.cursor),null)
  const controller = new AbortController()
  const waiting = poll(first.cursor,controller.signal)
  controller.abort()
  assert.equal(await waiting,null)
})

test('updates require operator access, preserve legacy history and release outstanding polls on DEV drain',async t=>{
  const {workspace,project} = await fixture(t)
  const prev = {...process.env}
  Object.assign(process.env,{HOME:workspace,CREW_UI_PORT:'0',CREW_SCHEDULER:'0',CREW_CLAUDE_BIN:join(workspace,'missing')})
  let server
  try {
    server = await startGlobalUi(workspace,{dev:true,mode:'--claude'})
    const base = 'http://127.0.0.1:'+server.address().port+'/projects/'+project+'/'
    const headers = {'x-crew-request':'operator'}
    const url = base+'operator-updates'
    assert.equal((await fetch(url)).status,404)
    assert.equal((await fetch(url,{headers:{...headers,origin:'https://example.org'}})).status,403)
    assert.equal((await fetch(url+'?cursor=a&cursor=b',{headers})).status,400)
    const first = await (await fetch(url,{headers})).json()
    const arrived = new Promise(done=>server.once('request',done))
    const waiting = fetch(url+'?cursor='+first.cursor,{headers,signal:AbortSignal.timeout(5000)})
    await Promise.race([arrived,waiting])
    const legacy = await (await fetch(base+'operator-chat',{headers})).json()
    assert.deepEqual(legacy,{...first.thread,jobs:first.jobs})
    const drain = server.drain()
    assert.equal((await waiting).status,204)
    await drain
  } finally {
    if (server?.listening) await server.drain()
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key]
    Object.assign(process.env,prev)
  }
})
