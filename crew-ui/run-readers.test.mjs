import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindRuns } from './links.mjs'
import { claudeEvents } from './claude.mjs'
import { sessionPlacement } from './placement.mjs'
import { ticketRuns } from './session-read.mjs'
import { startHeartbeat } from '../tools/run-liveness.mjs'
import { capacity } from '../tools/wip.mjs'

const session = 'ETP-1', agent = 'developer'
const id = '12345678-aaaa-4bbb-8ccc-dddddddddddd'
const executionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const base = 'claude-12345678', token = 'a'.repeat(32), action = base + '.run-' + token
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-readers-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  const state = join(root,'.crew')
  await mkdir(join(state,'sessions'),{recursive:true,mode:0o700})
  return {root,state}
}

test('a tagged action keeps its run identity without an optimization receipt', async t => {
  const {state} = await fixture(t)
  const events = await bindRuns([action, action+'x', base].map(action => ({session,agent,action,text:'START '})),state)
  assert.deepEqual(events.map(e => [e.action,e.run,e.boundId]),[[base,token,undefined],[action+'x',undefined,undefined],[base,undefined,undefined]])
})

test('Claude uses a tagged START for an owned workspace session but respects conflicting conversation IDs', async t => {
  const {root} = await fixture(t)
  const projects = join(root,'projects'), dir = join(projects,root.replace(/[^a-zA-Z0-9]/g,'-'))
  await mkdir(dir,{recursive:true})
  const time = new Date().toISOString()
  await writeFile(join(dir,id+'.jsonl'),JSON.stringify({sessionId:id,type:'user',cwd:root,timestamp:time,message:{role:'user',content:'project task'}})+'\n')
  const start = {session,agent,action,time,type:'activity',text:'START executor=process model=opus'}
  const conflict = {...start,boundId:executionId}
  const owned = new Map([[id,{session}]])
  const {launches} = await claudeEvents(root,[conflict,{...start,action:action+'x'},start],projects,{owned})
  assert.equal(launches.get(start),id)
  assert.equal(launches.has(conflict),false)
})

test('placement checks ticket, base and exact adapter suffix before attributing a directory', async t => {
  const {root,state} = await fixture(t)
  const runs = [{session,label:action,cwd:root},{session,label:action+'x',cwd:tmpdir()},{session:'ETP-2',label:action,cwd:tmpdir()}]
  const result = await sessionPlacement({workspace:root,worktree:root,state,ticket:session,sessionId:id,nativeCwd:null,runs})
  assert.equal(result.state,'inside')
  assert.equal(result.source,'crew-run')
})

test('a tagged run occupies WIP with the original heartbeat and closes only on the same execution label', async t => {
  const {state} = await fixture(t)
  const time = new Date().toISOString()
  const stop = startHeartbeat(state,{time,agent,action,session,executionId})
  const config = {stage:2,developer:1,stages:{dev:agent},fixed:[]}
  const line = (label,detail) => [time,session,'requested_by='+agent,label,detail+' execution='+executionId].join('  ')+'\n'
  const lines = line(action,'START executor=process')+line(base,'END exit=0')
  const file = join(state,'live.log')
  try {
    await writeFile(file,lines)
    await writeFile(join(state,'sessions',session+'.log'),lines)
    assert.equal((await capacity(state,config)).freeDev,0)
    assert.equal((await ticketRuns(state,session)).runs[0].end,null)
    await writeFile(file,lines+line(action,'END exit=0'))
    assert.equal((await capacity(state,config)).freeDev,1)
  } finally {stop()}
})
