import assert from 'node:assert/strict'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {appendFile,lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises'
import {createServer as createHttpServer} from 'node:http'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {declareDaguService,externalDagu} from './dagu-external.mjs'
import {daguConnection} from './dagu-local.mjs'
import {askServer,serveDaguRequests} from './dagu-requests.mjs'
import {processIdentity} from './processes.mjs'
import {projectDagu} from './dagu-service.mjs'
import {startGlobalUi} from './server.mjs'
import {advanceFlows,decideApproval,flowViews,saveFlow,startFlow} from './flows.mjs'
import {area,writeLaunchRecord} from './operator.mjs'
import {runDue} from './scheduler.mjs'

// The held settings live as long as this process. Tests of a process without them come first.
const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const names = ['CREW_DAGU_URL','CREW_DAGU_USERNAME','CREW_DAGU_PASSWORD']
const sentinel = 'sentinel-Dagu-password-7f3a9c'
const basic = Buffer.from('owner:'+sentinel).toString('base64')
const settings = url => ({CREW_DAGU_URL:url,CREW_DAGU_USERNAME:'owner',CREW_DAGU_PASSWORD:sentinel})
// The session running these tests has its own Crew identity, which must not reach the fixtures.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CREW_')))
const dev = {status:'dev',agent:'developer'}
const review = {status:'review',agent:'reviewer',onRejected:'dev'}
const task = 'sample-42'

async function temporary(t,prefix) {
  const path = await realpath(await mkdtemp(join(tmpdir(),prefix)))
  t.after(() => rm(path,{recursive:true,force:true}))
  return path
}

async function freePort() {
  const socket = createServer()
  socket.listen(0,'127.0.0.1')
  await once(socket,'listening')
  const {port} = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

async function listen(t,handler) {
  const requests = []
  const server = createHttpServer((req,res) => {
    requests.push({url:req.url,authorization:req.headers.authorization})
    req.resume()
    handler(req,res)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return {url:'http://127.0.0.1:'+server.address().port,requests}
}

async function project(t,steps = [dev]) {
  const workspace = await temporary(t,'crew-dagu-external-')
  const state = join(workspace,'.crew')
  execFileSync(process.execPath,[cli,'init'],{cwd:workspace,env:cleanEnv,stdio:'pipe'})
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer'])
    await writeFile(join(state,'agents',role+'.md'),'# Fixture')
  const options = {workspace,state,flow:'delivery',task,prompt:'Private task description'}
  await saveFlow({...options,mode:'create',steps,after:[]})
  const dispatched = []
  const view = async () => (await flowViews(state))[0]
  // The real queue, claims and evidence checks. Only the provider boundary is replaced.
  const tick = (result = 'OK',output) => runDue({
    state, now:() => Date.now()+10000, identity:async () => ({started:'fixture'}),
    dispatch:async job => {
      dispatched.push(job)
      const {session,agent} = job.target
      const sessionId = job.nativeId
      const pid = 2147483647 - dispatched.length
      const label = 'claude-'+sessionId.slice(0,8)
      await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume:false,flowJobId:job.id})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ')+'  '
      const suffix = ' executor=process model=sonnet execution='+randomUUID()+'\n'
      await appendFile(join(state,'live.log'),row+'START'+suffix+row+'END exit=0'+suffix)
      await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),output ?? 'Handoff from '+agent+'\nCREW_RESULT: '+result+'\n')
      return {session,sessionId,pid}
    },
  })
  const record = async () => JSON.parse(await readFile(join(state,'flows',task+'.json'),'utf8'))
  return {workspace,state,options,view,tick,dispatched,record}
}

async function everyFile(path) {
  const entries = await readdir(path,{recursive:true,withFileTypes:true})
  return Promise.all(entries.filter(entry => entry.isFile())
    .map(async entry => [join(entry.parentPath,entry.name),await readFile(join(entry.parentPath,entry.name),'utf8')]))
}

async function assertNoSecret(path) {
  for (const [name,content] of await everyFile(path)) {
    assert.ok(!content.includes(sentinel),name)
    assert.ok(!content.includes(basic),name)
  }
}

const notCreated = path => assert.rejects(lstat(path),{code:'ENOENT'})

// A process like a stage's MCP server: the same project, none of the settings.
function withoutSettings(script) {
  const source = ['flows','flow-policy','dagu-external']
    .map((module,index) => `const m${index} = await import(${JSON.stringify(new URL('./'+module+'.mjs',import.meta.url).href)})`)
    .join('\n')+`\nconst crew = {...m0,...m1,...m2}\nconsole.log(JSON.stringify(await (${script})(crew) ?? null))`
  const result = spawnSync(process.execPath,['--input-type=module','-e',source],{env:cleanEnv,encoding:'utf8',timeout:20000})
  return result.status === 0 ? {value:JSON.parse(result.stdout)} : {error:result.stderr}
}

// The simulated service, handed to Crew only as an address and credentials.
async function simulatedExternal(t,p) {
  const engine = await mockDagu(t,p.state)
  const home = join(p.state,'scheduler','dagu')
  const {port,password} = JSON.parse(await readFile(join(home,'connection.json'),'utf8'))
  await rm(home,{recursive:true})
  Object.assign(process.env,{CREW_DAGU_URL:'http://127.0.0.1:'+port,CREW_DAGU_USERNAME:'crew',CREW_DAGU_PASSWORD:password})
  declareDaguService(p.state)
  return engine
}

function serve(t,p) {
  const stop = serveDaguRequests({workspace:p.workspace,state:p.state,intervalMs:20})
  t.after(stop)
  return stop
}

// Like withoutSettings, for a process that waits until Crew's records name it. An operator job also expects its
// native session ID on the command line.
async function worker(t,script,...args) {
  const source = ['flows','flow-policy','scheduler']
    .map((module,index) => `const m${index} = await import(${JSON.stringify(new URL('./'+module+'.mjs',import.meta.url).href)})`)
    .join('\n')+`\nconst crew = {...m0,...m1,...m2}
process.stdin.once('data',async () => {
  process.stdin.destroy()
  try { console.log(JSON.stringify({value:await (${script})(crew) ?? null})) }
  catch (error) { console.log(JSON.stringify({error:error.message})) }
})`
  const child = spawn(process.execPath,['--input-type=module','-e',source,...args],{env:cleanEnv,stdio:['pipe','pipe','inherit']})
  t.after(() => child.kill('SIGKILL'))
  let output = ''
  child.stdout.setEncoding('utf8').on('data',chunk => { output += chunk })
  const {started} = await processIdentity(child.pid)
  return {pid:child.pid,started,run:async () => {
    child.stdin.end('go')
    await once(child,'close')
    return JSON.parse(output)
  }}
}

test('a declared external service is never replaced by a private one in a process without its settings',async t => {
  const p = await project(t)
  await mkdir(join(p.state,'scheduler'),{recursive:true,mode:0o700})
  await writeFile(join(p.state,'scheduler','engine.json'),'{"kind":"external"}')
  await assert.rejects(daguConnection(p.state),{code:'unavailable'})
  const service = projectDagu(p.workspace)
  service.ensure()
  await service.stop()
  const started = await startFlow(p.options)
  assert.equal(started.status,'starting')
  assert.match(started.reason,/Dagu is unavailable/)
  assert.equal((await p.record()).dagu.service,'external')
  const refused = spawnSync(process.execPath,[cli,'dagu'],{cwd:p.workspace,env:cleanEnv,encoding:'utf8'})
  assert.notEqual(refused.status,0)
  assert.match(refused.stderr,/external Dagu/)
  await notCreated(join(p.state,'scheduler','dagu'))
  // Starting without settings never withdraws the declaration. The explicit command does.
  declareDaguService(p.state)
  assert.ok(await stat(join(p.state,'scheduler','engine.json')))
  const returned = spawnSync(process.execPath,[cli,'dagu','--use-private'],{cwd:p.workspace,env:cleanEnv,encoding:'utf8'})
  assert.equal(returned.status,0,returned.stderr)
  await notCreated(join(p.state,'scheduler','engine.json'))
})

test('an open external run is kept while the project uses the private service',async t => {
  const p = await project(t)
  const engine = await mockDagu(t,p.state)
  await startFlow(p.options)
  const file = join(p.state,'flows',task+'.json')
  const run = await p.record()
  assert.equal(run.dagu.service,'private')
  run.dagu.service = 'external'
  await writeFile(file,JSON.stringify(run))
  await advanceFlows(p.state)
  const view = await p.view()
  assert.equal(view.status,'queued')
  assert.match(view.reason,/external Dagu.*private/)
  await p.tick()
  assert.equal(p.dispatched.length,0)
  assert.equal((await readdir(join(p.state,'scheduler','pending'))).length,1)
  assert.deepEqual(engine.mutations,[])
  // Once the run's kind of service is in use again it continues where it was.
  await writeFile(file,JSON.stringify({...await p.record(),dagu:{...run.dagu,service:'private'}}))
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'queued')
  assert.equal((await p.record()).reason,'')
})

test('a request to the server is single use, expiring and private',async t => {
  const p = await project(t)
  await assert.rejects(askServer(p.state,'grant',{ticket:task}),/No Crew server.*Nothing was granted/)
  const directory = join(p.state,'scheduler','dagu-requests')
  await mkdir(directory,{recursive:true,mode:0o700})
  await mkdir(join(p.state,'scheduler','external-servers'),{recursive:true,mode:0o700})
  await writeFile(join(p.state,'scheduler','external-servers',String(process.pid)),'')
  await assert.rejects(askServer(p.state,'grant',{ticket:task},{timeout:200}),/did not answer in time.*Nothing was granted/)
  assert.deepEqual(await readdir(directory),[])
  const write = async (patch,mode = 0o600) => {
    const id = randomUUID()
    await writeFile(join(directory,id+'.request.json'),
      JSON.stringify({id,operation:'grant',args:{ticket:task},pid:process.pid,expiresAt:Date.now()+5000,...patch}),{mode})
    return id
  }
  // Expired, over-long, unknown and readable-by-others requests are consumed without an answer.
  await write({expiresAt:Date.now()-1})
  await write({expiresAt:Date.now()+3600000})
  await write({operation:'constructor'})
  await write({},0o644)
  const good = await write({})
  const stop = serveDaguRequests({workspace:p.workspace,state:p.state,intervalMs:20})
  t.after(stop)
  t.mock.method(console,'error',() => {})
  for (let wait = 0; wait < 100 && !(await readdir(directory)).includes(good+'.answer.json'); wait++) await delay(50)
  await stop()
  assert.deepEqual(await readdir(directory),[good+'.answer.json'])
  assert.equal((await stat(join(directory,good+'.answer.json'))).mode & 0o777,0o600)
})

test('partial and unsafe settings are refused without echoing their values',() => {
  const good = settings('http://127.0.0.1:8080')
  for (const missing of names) {
    Object.assign(process.env,good)
    delete process.env[missing]
    assert.throws(() => externalDagu(),error => /all|together/.test(error.message) && !error.message.includes(sentinel))
    for (const name of names) assert.equal(process.env[name],undefined)
  }
  for (const url of [
    '', 'https://127.0.0.1:8080', 'http://localhost:8080', 'http://127.0.0.2:8080', 'http://example.com:80',
    'http://10.0.0.1:8080', 'http://0.0.0.0:8080', 'http://[::ffff:127.0.0.1]:8080', 'http://2130706433:8080',
    'http://owner:'+sentinel+'@127.0.0.1:8080', 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://127.0.0.1:08080', 'http://127.0.0.1:8080/', 'http://127.0.0.1:8080/api/v1', 'http://127.0.0.1:8080?x=1',
    'http://127.0.0.1:8080#x', ' http://127.0.0.1:8080', 'http://127.0.0.1:8080\n',
  ]) {
    Object.assign(process.env,good,{CREW_DAGU_URL:url})
    assert.throws(() => externalDagu(),error => !error.message.includes(sentinel),JSON.stringify(url))
  }
  for (const username of ['','owner:extra','owner\n']) {
    Object.assign(process.env,good,{CREW_DAGU_USERNAME:username})
    assert.throws(() => externalDagu(),JSON.stringify(username))
  }
  for (const url of ['http://127.0.0.1:8080','http://[::1]:65535']) {
    Object.assign(process.env,settings(url))
    assert.deepEqual(externalDagu(),{url:url+'/api/v1',authorization:'Basic '+basic})
    for (const name of names) assert.equal(process.env[name],undefined)
  }
})

test('the UI refuses to start with partial settings',async t => {
  const p = await project(t)
  for (const args of [['ui'],['ui','--claude'],['ui','--global']]) {
    const env = {...cleanEnv,CREW_UI_PORT:String(await freePort()),CREW_DAGU_PASSWORD:sentinel}
    const result = spawnSync(process.execPath,[cli,...args],{cwd:p.workspace,env,encoding:'utf8',timeout:15000})
    assert.equal(result.status,1,args.join(' '))
    assert.match(result.stderr,/CREW_DAGU_URL/)
    assert.ok(!(result.stdout+result.stderr).includes(sentinel))
  }
})

test('external means external: no service process, directory or private connection is used',async t => {
  const p = await project(t)
  const home = join(p.state,'scheduler','dagu')
  const bin = join(p.workspace,'bin')
  await mkdir(bin)
  await writeFile(join(bin,'dagu'),'#!/bin/sh\ntouch "'+join(p.workspace,'spawned')+'"\n',{mode:0o700})
  Object.assign(process.env,settings('http://127.0.0.1:'+await freePort()))
  const connection = externalDagu()
  assert.deepEqual(await daguConnection(p.state),connection)
  const path = process.env.PATH
  process.env.PATH = bin+':'+path
  t.after(() => { process.env.PATH = path })
  const service = projectDagu(p.workspace)
  service.ensure()
  await delay(300)
  await service.stop()
  const refused = spawnSync(process.execPath,[cli,'dagu'],{
    cwd:p.workspace,env:{...cleanEnv,PATH:process.env.PATH,...settings(connection.url.slice(0,-7))},encoding:'utf8',timeout:15000,
  })
  assert.notEqual(refused.status,0)
  assert.match(refused.stderr,/external Dagu/)
  assert.ok(!refused.stderr.includes(sentinel))
  await notCreated(join(p.workspace,'spawned'))
  await notCreated(home)
  // A private connection left from earlier is not a fallback for an unreachable external service.
  await mkdir(home,{recursive:true,mode:0o700})
  const privateDagu = await listen(t,(req,res) => res.writeHead(200).end('{}'))
  await writeFile(join(home,'connection.json'),
    JSON.stringify({port:Number(new URL(privateDagu.url).port),password:'a'.repeat(64)}),{mode:0o600})
  const started = await startFlow(p.options)
  assert.equal(started.status,'starting')
  await advanceFlows(p.state)
  assert.equal((await p.view()).status,'starting')
  assert.match((await p.view()).reason,/Dagu is unavailable/)
  assert.deepEqual(privateDagu.requests,[])
  await assertNoSecret(p.state)
})

test('a redirect is refused and the credentials never reach its destination',async t => {
  const p = await project(t)
  const elsewhere = await listen(t,(req,res) => res.writeHead(200).end('{}'))
  const redirecting = await listen(t,(req,res) => res.writeHead(307,{Location:elsewhere.url+req.url}).end())
  Object.assign(process.env,settings(redirecting.url))
  const started = await startFlow(p.options)
  assert.equal(started.status,'starting')
  assert.ok(redirecting.requests.length)
  assert.deepEqual(elsewhere.requests,[])
  assert.ok(!JSON.stringify(started).includes(sentinel))
})

test('a run owned by the private service is never looked up on an external one',async t => {
  const p = await project(t,[dev,review])
  const external = await listen(t,(req,res) => res.writeHead(500).end())
  Object.assign(process.env,settings(external.url))
  await startFlow(p.options)
  assert.equal((await p.record()).dagu.service,'external')
  const file = join(p.state,'flows',task+'.json')
  const original = await p.record()
  // Records written before the marker existed belong to the private service.
  for (const service of ['private',undefined]) {
    const run = structuredClone(original)
    run.dagu.service = service
    await writeFile(file,JSON.stringify(run))
    const before = external.requests.length
    await advanceFlows(p.state)
    const view = await p.view()
    assert.equal(view.status,'blocked',String(service))
    assert.match(view.reason,/private Dagu.*external/)
    assert.equal(external.requests.length,before)
  }
})

test('the credentials stay out of the processes Crew inspects with',async t => {
  const p = await temporary(t,'crew-dagu-ps-')
  await writeFile(join(p,'ps'),'#!/bin/sh\n/usr/bin/env >> "'+join(p,'ps.env')+'"\necho x\n',{mode:0o700})
  const script = `const {processIdentity} = await import(${JSON.stringify(new URL('./processes.mjs',import.meta.url).href)})
await processIdentity(process.pid)`
  execFileSync(process.execPath,['--input-type=module','-e',script],{
    env:{...cleanEnv,...settings('http://127.0.0.1:1'),PATH:p+':'+process.env.PATH},stdio:'pipe',
  })
  const seen = await readFile(join(p,'ps.env'),'utf8')
  assert.match(seen,/^PATH=/m)
  assert.doesNotMatch(seen,/CREW_DAGU|sentinel/)
})

test('crew run never passes the credentials on',async t => {
  const p = await project(t)
  const output = execFileSync(process.execPath,[cli,'run','probe',process.execPath,'-e','console.log(JSON.stringify(process.env))'],
    {cwd:p.workspace,env:{...cleanEnv,...settings('http://127.0.0.1:1')},encoding:'utf8',stdio:'pipe'})
  assert.match(output,/PATH/)
  assert.doesNotMatch(output,/CREW_DAGU|sentinel/)
  await assertNoSecret(p.state)
})

test('a running UI keeps the credentials from workers, crew run, files, logs and responses',{timeout:60000},async t => {
  const p = await project(t)
  // A hostile service that echoes what it received in every error.
  const engine = await listen(t,(req,res) => res.writeHead(500).end(req.headers.authorization+' '+sentinel))
  const outside = await temporary(t,'crew-dagu-worker-')
  const claude = join(outside,'claude.cjs')
  await writeFile(claude,`#!${process.execPath}
const fs = require('node:fs')
const {execFileSync} = require('node:child_process')
process.stdin.resume()
fs.writeFileSync(${JSON.stringify(join(outside,'env.tmp'))},JSON.stringify({
  env:process.env,
  parent:execFileSync('ps',['eww','-o','command=','-p',String(process.ppid)],{encoding:'utf8'}),
}))
fs.renameSync(${JSON.stringify(join(outside,'env.tmp'))},${JSON.stringify(join(outside,'env.json'))})
console.log('done')
`,{mode:0o700})
  const port = await freePort()
  const ui = spawn(process.execPath,[cli,'ui','--claude'],{
    cwd:p.workspace,stdio:['ignore','pipe','pipe'],
    env:{...cleanEnv,...settings(engine.url),CREW_UI_PORT:String(port),CREW_CLAUDE_BIN:claude,CREW_THREAD_SUMMARIES:'0'},
  })
  let logs = ''
  ui.stdout.setEncoding('utf8').on('data',chunk => { logs += chunk })
  ui.stderr.setEncoding('utf8').on('data',chunk => { logs += chunk })
  t.after(async () => {
    if (ui.exitCode === null && ui.signalCode === null) { ui.kill('SIGTERM'); await once(ui,'close') }
  })
  for (let wait = 0; wait < 100 && !logs.includes('Crew en vivo'); wait++) await delay(100)
  assert.match(logs,/Crew en vivo/)
  // This process has no settings of its own here: it relies on the server's declaration.
  assert.equal(JSON.parse(await readFile(join(p.state,'scheduler','engine.json'),'utf8')).kind,'external')
  execFileSync(process.execPath,[cli,'schedule','new','--at',new Date(Date.now()+2000).toISOString(),
    '--agent','developer','--model','sonnet','--prompt','Report'],{cwd:p.workspace,env:cleanEnv,stdio:'pipe'})
  Object.assign(process.env,settings(engine.url))
  await startFlow({...p.options,task:'flow-task-1'})
  let worker
  for (let wait = 0; wait < 300 && !(worker && engine.requests.length > 2); wait++) {
    await delay(100)
    worker ??= await readFile(join(outside,'env.json'),'utf8').catch(() => undefined)
  }
  assert.ok(worker,'the scheduled worker ran: '+logs)
  const {env,parent} = JSON.parse(worker)
  assert.ok(env.CREW_AGENT)
  for (const name of names) assert.equal(env[name],undefined)
  for (const secret of [sentinel,basic]) {
    assert.ok(!worker.includes(secret),'worker or crew run environment')
    assert.ok(!logs.includes(secret),'server output')
  }
  assert.match(parent,/crew\.mjs run/)
  const base = 'http://127.0.0.1:'+port
  const page = await fetch(base+'/')
  const events = await fetch(base+'/events')
  const reader = events.body.getReader()
  const {value} = await reader.read()
  await reader.cancel()
  for (const body of [await page.text(),new TextDecoder().decode(value),JSON.stringify(await flowViews(p.state))]) {
    assert.ok(body.length)
    assert.ok(!body.includes(sentinel) && !body.includes(basic))
  }
  await assertNoSecret(p.state)

  // A second server without the settings starts no scheduler, says why and leaves the declaration alone.
  const bin = join(outside,'bin')
  await mkdir(bin)
  await writeFile(join(bin,'dagu'),'#!/bin/sh\ntouch "'+join(outside,'spawned')+'"\n',{mode:0o700})
  const other = spawn(process.execPath,[cli,'ui','--claude'],{
    cwd:p.workspace,stdio:['ignore','pipe','pipe'],
    env:{...cleanEnv,PATH:bin+':'+process.env.PATH,CREW_UI_PORT:String(await freePort()),CREW_CLAUDE_BIN:claude,CREW_THREAD_SUMMARIES:'0'},
  })
  let output = ''
  other.stdout.setEncoding('utf8').on('data',chunk => { output += chunk })
  other.stderr.setEncoding('utf8').on('data',chunk => { output += chunk })
  t.after(() => other.kill('SIGKILL'))
  for (let wait = 0; wait < 100 && !output.includes('Crew en vivo'); wait++) await delay(100)
  assert.match(output,/Crew en vivo/)
  await delay(1000)
  const declared = join(p.state,'scheduler','engine.json')
  assert.equal(JSON.parse(await readFile(declared,'utf8')).kind,'external')
  await notCreated(join(outside,'spawned'))
  await notCreated(join(p.state,'scheduler','dagu'))
  assert.notEqual((await flowViews(p.state))[0].status,'blocked')
  assert.match(output,/no scheduler for this project/)
  const usePrivate = () => spawnSync(process.execPath,[cli,'dagu','--use-private'],{cwd:p.workspace,env:cleanEnv,encoding:'utf8'})
  assert.match(usePrivate().stderr,/still running/)
  // With the declaring server gone, only the explicit command returns to the private service.
  for (const server of [other,ui]) { server.kill('SIGTERM'); await once(server,'close') }
  withoutSettings(`crew => crew.declareDaguService(${JSON.stringify(p.state)})`)
  assert.equal(JSON.parse(await readFile(declared,'utf8')).kind,'external')
  await assert.rejects(askServer(p.state,'retry',{task,attemptId:randomUUID()}),/No Crew server.*Nothing was granted/)
  assert.equal(usePrivate().status,0)
  await notCreated(declared)
})

test('a stage without the settings gets its approval grant only from the server',async t => {
  const p = await project(t)
  const git = (...args) => execFileSync('git',args,{cwd:p.workspace,encoding:'utf8',
    env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim()
  git('init','-q')
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','fixture')
  const commit = git('rev-parse','HEAD')
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({flowPolicy:{approvalActions:['publish']}}))
  const engine = await simulatedExternal(t,p)
  await startFlow(p.options)
  const request ='CREW_APPROVAL_REQUEST: '+JSON.stringify({action:'publish',target:task,commit,
    summary:'Publish this revision',risk:'Visible externally'})+'\nCREW_RESULT: BLOCKED\n'
  await p.tick('OK',request)
  await p.tick()
  const waiting = await p.view()
  assert.equal(waiting.status,'approval',JSON.stringify(waiting))
  await decideApproval({state:p.state,task,requestId:waiting.approval.requestId,attemptId:waiting.attemptId,decision:'authorize'})
  await p.tick()
  assert.equal(p.dispatched.length,2)
  const run = await p.record()
  serve(t,p)
  const state = JSON.stringify(p.state)
  const script = `crew => crew.currentGrant(${state},${JSON.stringify(task)},() => crew.resolveCaller({state:${state}}))`
  // The dispatched worker is this very process: the server proves it from the launch record, not from what it says.
  const grant = async ({registered = true} = {}) => {
    const stage = await worker(t,script)
    if (registered) {
      await writeLaunchRecord(p.state,{ticket:task,agent:'developer',adapter:'generic',sessionId:run.sessionId,pid:stage.pid,
        started:stage.started,label:'claude-'+run.sessionId.slice(0,8),resume:false,flowJobId:run.jobId})
      const done = join(p.state,'scheduler','done',run.jobId+'.json')
      const job = JSON.parse(await readFile(done,'utf8'))
      await writeFile(done,JSON.stringify({...job,result:{...job.result,pid:stage.pid}}))
    }
    return stage.run()
  }
  const granted = await grant()
  assert.equal(granted.value?.requestId,waiting.approval.requestId,granted.error)
  assert.equal(granted.value.commit,commit)
  engine.offline = true
  assert.match((await grant()).error,/did not confirm this approval grant/)
  engine.offline = false
  assert.equal((await grant({registered:false})).value,null,'an unknown process')
  // A request is no proof: one naming a process Crew did not launch gets nothing.
  assert.equal(await askServer(p.state,'grant',{ticket:task}),null)
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','moved')
  assert.match((await grant()).error,/did not confirm this approval grant/,'a different commit')
  assert.deepEqual(await readdir(join(p.state,'scheduler','dagu-requests')),[])
  await notCreated(join(p.state,'scheduler','checkpoints'))
})

test('an exhausted return can be authorized and retried by processes without the settings',async t => {
  const p = await project(t,[dev,review])
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({flowPolicy:{strict:true}}))
  const engine = await simulatedExternal(t,p)
  await startFlow(p.options)
  for (const result of ['OK','REJECTED','OK','REJECTED'])
    await p.tick(result,'CREW_EVIDENCE: {"summary":"checked"}\nCREW_RESULT: '+result+'\n')
  await p.tick()
  const blocked = await p.view()
  assert.equal(blocked.reason,'Return limit reached',JSON.stringify(blocked))
  const request = JSON.stringify({state:p.state,task,attemptId:blocked.attemptId,source:'supervisor',
    supervisor:'somebody-else',reason:'The finding is now addressed'})
  const retry = JSON.stringify({state:p.state,task,attemptId:blocked.attemptId,source:'operator'})
  serve(t,p)
  // An operator is only an operator thread with a running job bound to its process.
  const operatorThread = async ({pid,started},sessionId) => {
    const id = randomUUID()
    await mkdir(area(p.state),{recursive:true})
    await writeFile(join(area(p.state),'jobs.json'),JSON.stringify({workspace:p.workspace,sessions:[sessionId],jobs:[
      {id,thread:id,sessionId,parentId:null,text:'retry',status:'running',spawned:true,pid,started,at:Date.now(),tools:[]}]}))
    return {kind:'operator',ticket:'',jobThread:true,sessionId}
  }
  const call = async (script,record) => {
    const sessionId = randomUUID()
    const process = await worker(t,script,sessionId)
    const found = record === operatorThread ? await record(process,sessionId) : record
    if (found) await writeLaunchRecord(p.state,{ticket:'supervisor',sessionId:randomUUID(),...found,pid:process.pid,started:process.started})
    return process.run()
  }
  const authorize = record => call(`crew => crew.authorizeFlowRetry(${request})`,record)
  const supervisor = {agent:'supervisor',trustedSupervisor:true,adapter:'generic'}
  for (const record of [undefined,{agent:'supervisor'},{agent:'developer',trustedSupervisor:true}])
    assert.match((await authorize(record)).error,/verified supervisor/)
  engine.offline = true
  assert.match((await authorize(supervisor)).error,/Dagu API/)
  engine.offline = false
  const authorized = await authorize(supervisor)
  // The server records the supervisor it verified, not the name the request carried.
  assert.equal(authorized.value?.retryAuthorization?.supervisor,'supervisor',authorized.error)
  assert.match((await call(`crew => crew.retryFlow(${retry})`,supervisor)).error,/Verified project caller/)
  const retired = {kind:'operator',ticket:'',sessionId:randomUUID()}
  assert.match((await call(`crew => crew.retryFlow(${retry})`,retired)).error,/Verified project caller/)
  const retried = await call(`crew => crew.retryFlow(${retry})`,operatorThread)
  assert.equal(retried.value?.status,'queued',retried.error)
  const count = p.dispatched.length
  await p.tick()
  assert.equal(p.dispatched.length,count+1)
})

async function dagu(t,home,port) {
  const child = spawn('dagu',['start-all','--host','127.0.0.1','--port',String(port)],{
    cwd:home,stdio:'ignore',
    env:{PATH:process.env.PATH,HOME:home,DAGU_HOME:home,
      DAGU_AUTH_MODE:'basic',DAGU_AUTH_BASIC_USERNAME:'owner',DAGU_AUTH_BASIC_PASSWORD:sentinel,
      DAGU_SCHEDULER_PORT:'0',DAGU_COORDINATOR_ENABLED:'false',DAGU_CHECK_UPDATES:'false',DAGU_SKIP_EXAMPLES:'true'},
  })
  const closed = once(child,'close')
  const stop = async () => {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'),5000)
    await closed
    clearTimeout(timer)
  }
  t.after(stop)
  const url = 'http://127.0.0.1:'+port+'/api/v1/dag-runs?limit=1'
  for (let wait = 0; wait < 150; wait++) {
    const status = await fetch(url,{headers:{authorization:'Basic '+basic}}).then(r => r.status).catch(() => 0)
    if (status === 200) {
      assert.equal((await fetch(url)).status,401)
      return stop
    }
    await delay(100)
  }
  assert.fail('Disposable Dagu failed to start')
}

// Start, advance, rejection with push-back, an outage of the service and completion.
async function journey(p,{stop,restart}) {
  const until = async (count,result) => {
    for (let wait = 0; wait < 150 && p.dispatched.length < count; wait++) {
      await p.tick(result)
      if (p.dispatched.length < count) await delay(100)
    }
    assert.equal(p.dispatched.length,count,JSON.stringify(await p.view()))
  }
  await startFlow(p.options)
  await until(1,'OK')
  await until(2,'REJECTED')
  await stop()
  // The review verdict is consumed while the service is down: the intent stays pending.
  await p.tick('REJECTED')
  await p.tick()
  assert.equal((await p.view()).status,'advancing')
  assert.equal(p.dispatched.length,2)
  assert.match((await p.view()).reason,/Dagu is unavailable/)
  await restart()
  await until(3,'OK')
  await until(4,'OK')
  for (let wait = 0; wait < 150 && (await p.view()).status !== 'completed'; wait++) {
    await p.tick()
    await delay(100)
  }
  const view = await p.view()
  assert.equal(view.status,'completed')
  assert.equal(view.dagu.status,'succeeded')
  assert.equal(view.timeline.filter(event => event.event === 'returned').length,1)
  assert.deepEqual(p.dispatched.map(job => job.target.agent),['developer','reviewer','developer','reviewer'])
}

test('a flow on a simulated external service returns, survives an outage and completes',async t => {
  const p = await project(t,[dev,review])
  // The fixture stands for a service somebody else runs: only its address and credentials are handed to Crew.
  const engine = await mockDagu(t,p.state)
  const home = join(p.state,'scheduler','dagu')
  const {port,password} = JSON.parse(await readFile(join(home,'connection.json'),'utf8'))
  await rm(home,{recursive:true})
  Object.assign(process.env,{CREW_DAGU_URL:'http://127.0.0.1:'+port,CREW_DAGU_USERNAME:'crew',CREW_DAGU_PASSWORD:password})
  await journey(p,{stop:() => { engine.offline = true },restart:() => { engine.offline = false }})
  assert.deepEqual(engine.mutations.map(({verb}) => verb),['complete','push-back','complete','complete'])
  assert.deepEqual(engine.errors,[])
  await notCreated(home)
})

test('a real external Dagu starts, advances, returns, survives a restart and completes',{
  skip:process.env.CREW_TEST_DAGU !== '1' && 'Set CREW_TEST_DAGU=1 to start an isolated external Dagu',
  timeout:90000,
},async t => {
  const home = await temporary(t,'crew-dagu-owner-')
  const port = await freePort()
  let stop = await dagu(t,home,port)
  const definitions = async () => (await readdir(join(home,'dags'),{recursive:true}).catch(() => [])).sort()
  const before = await definitions()
  const p = await project(t,[dev,review])
  Object.assign(process.env,settings('http://127.0.0.1:'+port))
  await journey(p,{stop:() => stop(),restart:async () => { stop = await dagu(t,home,port) }})
  assert.deepEqual(await definitions(),before)
  await notCreated(join(p.state,'scheduler','dagu'))
  await assertNoSecret(p.state)
})

const unavailable = (req,res) => res.writeHead(503).end()
const declared = async p => JSON.parse(await readFile(join(p.state,'scheduler','engine.json'),'utf8')).kind

for (const flags of [['--global'],['--global','--codex'],['--global','--claude']]) {
  test('ui '+flags.join(' ')+' declares and serves the external Dagu until it stops',{timeout:30000},async t => {
    const p = await project(t)
    const engine = await listen(t,unavailable)
    const ui = spawn(process.execPath,[cli,'ui',...flags],{
      cwd:p.workspace,stdio:['ignore','pipe','pipe'],
      env:{...cleanEnv,...settings(engine.url),CREW_UI_PORT:String(await freePort()),CREW_SCHEDULER:'0',CREW_THREAD_SUMMARIES:'0'},
    })
    let logs = ''
    ui.stdout.setEncoding('utf8').on('data',chunk => { logs += chunk })
    ui.stderr.setEncoding('utf8').on('data',chunk => { logs += chunk })
    t.after(() => ui.kill('SIGKILL'))
    for (let wait = 0; wait < 100 && !logs.includes('proyectos guardados'); wait++) await delay(100)
    assert.match(logs,/proyectos guardados/)
    assert.equal(await declared(p),'external')
    // A process without the settings is answered by this server: an unknown ticket has no grant.
    const answer = withoutSettings(`crew => import(${JSON.stringify(new URL('./dagu-requests.mjs',import.meta.url).href)})
      .then(requests => requests.askServer(${JSON.stringify(p.state)},'grant',{ticket:'unknown'},{timeout:5000}))`)
    assert.deepEqual(answer,{value:null})
    ui.kill('SIGTERM')
    await once(ui,'close')
    await assert.rejects(askServer(p.state,'grant',{ticket:'unknown'}),/No Crew server.*Nothing was granted/)
    assert.ok(!logs.includes(sentinel) && !logs.includes(basic))
  })
}

for (const mode of [undefined,'--codex','--claude']) {
  test('closing a global UI ('+(mode ?? 'log only')+') stops answering Dagu requests',{timeout:30000},async t => {
    const p = await project(t)
    const engine = await listen(t,unavailable)
    const changed = {...settings(engine.url),CREW_UI_PORT:String(await freePort()),CREW_SCHEDULER:'0',CREW_THREAD_SUMMARIES:'0'}
    const before = Object.keys(changed).map(name => [name,process.env[name]])
    Object.assign(process.env,changed)
    t.after(() => {
      for (const [name,value] of before)
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
    })
    const server = await startGlobalUi(p.workspace,{mode})
    t.after(() => { server.closeAllConnections(); server.close() })
    const ask = () => askServer(p.state,'grant',{ticket:'unknown'},{timeout:2000})
    assert.equal(await ask(),null)
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    // The declaring process still runs, so the request waits and nothing answers it.
    await assert.rejects(ask(),/did not answer in time/)
  })
}
