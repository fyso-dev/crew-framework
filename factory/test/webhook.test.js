import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { writeFakeCli } from '../test-support/fake-cli.js'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { startWebhookServer, verifyWebhookProject, webhookConfig } from '../src/webhook.js'
import { readInbox } from '../src/inbox.js'
import { dispatchWebhookInbox } from '../src/webhook-dispatch.js'
import { queueRunId } from '../src/events.js'

const secret = 'test-only-secret-0123456789-not-production'
const privateBody = 'PAYLOAD_PRIVATE_CONTENT_DO_NOT_RECORD'
const repository = 'owner/repo'
const modeRecord = {repository,events:['issues.opened'],port:0}
const inbox = {source:{type:'github',repository,label:'crew-ready'},
  task:{files:['src/example.js'],checks:[['node','--version']],workflow:{mode:'supervised'}}}
const modeInbox = {...modeRecord,mode:'inbox',inbox}
const issue = (number = 7,overrides = {}) => ({repository:{full_name:repository},action:'opened',
  issue:{number,state:'open',title:privateBody,body:privateBody},...overrides})
const ping = {repository:{full_name:repository},zen:privateBody}
const sign = raw => 'sha256='+createHmac('sha256',secret).update(raw).digest('hex')
const request = (url,{payload=issue(),raw=JSON.stringify(payload),id=randomUUID(),event='issues',signature=sign(raw),type='application/json',method='POST'}={}) =>
  fetch(url,{method,headers:{'content-type':type,'x-hub-signature-256':signature,'x-github-delivery':id,'x-github-event':event},body:raw})

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'crew-webhook-')))
  t.after(() => {
    try {
      if (existsSync(join(root,'.git'))) {
        const rows = execFileSync('git',['worktree','list','--porcelain','-z'],{cwd:root,encoding:'utf8'}).split('\0\0')
        for (const row of rows.slice(1)) {
          const [field] = row.split('\0')
          if (field.startsWith('worktree ')) execFileSync('git',['worktree','remove','--force',field.slice(9)],{cwd:root,stdio:'ignore'})
        }
      }
    } finally { rmSync(root,{recursive:true,force:true}) }
  })
  const directory = join(root,'crew-runs')
  const files = () => readdirSync(join(directory,'webhooks')).filter(name => !name.startsWith('.'))
  const stored = () => files().map(name => JSON.parse(readFileSync(join(directory,'webhooks',name),'utf8')))
  return {root,directory,files,stored}
}
const origin = server => 'http://127.0.0.1:'+server.address().port+'/webhooks/github'
const waitFor = async condition => {
  for (let i=0;i<600;i++) { if (condition()) return; await delay(25) }
  assert.fail('Timed out waiting for fixture evidence')
}

test('record-only receiver validates HMAC, repository, action, delivery, size and raw body; persistent duplicate receipt',async t => {
  const {directory,files,stored} = fixture(t)
  let dispatches = 0
  const start = () => startWebhookServer({directory,config:modeRecord,secret,dispatch:async () => { dispatches++ }})
  let running = await start()
  t.after(() => running.stop())
  const url = origin(running.server), delivery = randomUUID()
  assert.equal(running.server.address().address,'127.0.0.1')
  assert.equal((await request(url,{signature:'sha256='+'0'.repeat(64)})).status,403)
  assert.equal((await request(url,{payload:issue(7,{repository:{full_name:'owner/other'}})})).status,403)
  assert.equal((await request(url,{payload:issue(7,{action:'edited'})})).status,403)
  assert.equal((await request(url,{event:'pull_request'})).status,403)
  assert.equal((await request(url,{raw:'{' } )).status,400)
  assert.equal((await request(url,{id:'../invalid'})).status,400)
  assert.equal((await request(url,{type:'text/plain'})).status,415)
  assert.equal((await request(url,{raw:'x'.repeat(256*1024+1)})).status,413)
  assert.deepEqual(files(),[])
  // Concurrent same-delivery requests create one immutable record.
  const results = await Promise.all([request(url,{id:delivery}),request(url,{id:delivery})])
  assert.deepEqual(results.map(r=>r.status).sort(),[200,202])
  assert.equal((await request(url,{id:delivery,payload:issue(8)})).status,409)
  assert.equal((await request(url,{event:'ping',payload:ping})).status,202)
  await running.idle()
  assert.equal(dispatches,0)
  assert.equal(files().length,2)
  assert.ok(!JSON.stringify(stored()).includes(privateBody))
  assert.ok(!JSON.stringify(stored()).includes(secret))
  await running.stop()
  running = await start()
  assert.equal((await request(origin(running.server),{id:delivery})).status,200)
  assert.equal(files().length,2)
  assert.equal(dispatches,0)
})

test('explicit mapping dispatches one exact issue despite distinct deliveries; pending receipt recovers, claimed failure does not replay',async t => {
  const {directory,files,stored} = fixture(t)
  const calls = []
  let release
  const dispatch = async ({number}) => {
    calls.push(number)
    if (number === 7) await new Promise(resolve => {release = resolve})
    if (number === 9) throw Error(privateBody)
  }
  let running = await startWebhookServer({directory,config:modeInbox,secret,dispatch})
  t.after(() => running.stop())
  const url = origin(running.server)
  assert.equal((await request(url)).status,202)
  await waitFor(() => calls.length === 1)
  // The HTTP response arrives while the downstream pass still has not finished.
  assert.equal((await request(url)).status,202)
  assert.equal((await request(url,{payload:issue(8)})).status,202)
  assert.deepEqual(calls,[7])
  const stopped = running.stop()
  release()
  await stopped
  running = await startWebhookServer({directory,config:modeInbox,secret,dispatch})
  await running.idle()
  assert.deepEqual(calls,[7,8])
  assert.equal((await request(origin(running.server),{payload:issue(9)})).status,202)
  await running.idle()
  assert.deepEqual(calls,[7,8,9])
  assert.ok(stored().some(row=>row.status==='pass-failed'))
  await running.stop()
  running = await startWebhookServer({directory,config:modeInbox,secret,dispatch})
  await running.idle()
  assert.deepEqual(calls,[7,8,9])
  assert.equal((await request(origin(running.server),{payload:issue(9)})).status,202)
  await running.idle()
  assert.deepEqual(calls,[7,8,9])
  assert.equal(files().filter(name=>/^effect-.*(?<!-result)\.json$/.test(name)).length,3)
  assert.ok(!JSON.stringify(stored()).includes(privateBody))
})

test('record-only receipt is not promoted after enabling mapping; automatic or cross-repository policy is invalid',async t => {
  const {directory} = fixture(t)
  const initial = await startWebhookServer({directory,config:modeRecord,secret})
  await request(origin(initial.server))
  await initial.stop()
  const calls = []
  const next = await startWebhookServer({directory,config:modeInbox,secret,dispatch:async data=>calls.push(data.number)})
  t.after(()=>next.stop())
  await next.idle()
  assert.deepEqual(calls,[])
  assert.throws(()=>webhookConfig({...modeInbox,inbox:{...inbox,source:{...inbox.source,repository:'owner/other'}}}),/configuración inválida/)
  assert.throws(()=>webhookConfig({...modeInbox,inbox:{...inbox,task:{...inbox.task,workflow:{mode:'auto'}}}}),/configuración inválida/)
  assert.throws(()=>webhookConfig({...modeRecord,command:['sh']}),/configuración inválida/)
  assert.throws(()=>webhookConfig({...modeRecord,events:['pull_request.opened']}),/configuración inválida/)
})

function gitFixture(t) {
  const f = fixture(t)
  const git = (...args) => execFileSync('git',args,{cwd:f.root,stdio:'ignore'})
  git('init','-q','-b','main')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','fixture')
  git('remote','add','origin','https://github.com/owner/repo.git')
  const bin = join(f.root,'bin')
  mkdirSync(bin)
  const calls = join(f.root,'gh-calls.jsonl'), data = join(f.root,'github.json')
  writeFileSync(join(bin,'gh'),`#!/usr/bin/env node
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({args:process.argv.slice(2),hasWebhookSecret:Object.keys(process.env).some(k=>k.startsWith('CREW_WEBHOOK_'))})+'\\n')
process.stdout.write(fs.readFileSync(${JSON.stringify(data)}))
`,{mode:0o700})
  return {...f,bin,calls,data,git,env:{...process.env,PATH:bin+':'+process.env.PATH,CREW_WEBHOOK_SECRET:secret},
    write:row=>writeFileSync(data,JSON.stringify(row)),
    rows:()=>readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)}
}
const authoritative = (number,overrides={}) => ({number,state:'open',labels:[{name:'crew-ready'}],
  html_url:'https://github.com/owner/repo/issues/'+number,title:'Trusted issue from GitHub',
  body:'## Acceptance criteria\n- Use trusted project policy',...overrides})

test('selected inbox issue uses authoritative single issue endpoint and preserves trusted task policy',t => {
  const f = gitFixture(t), previous = process.env.PATH
  process.env.PATH = f.bin+':'+previous
  t.after(()=>{ process.env.PATH=previous })
  f.write(authoritative(7))
  const one = readInbox(f.root,inbox,'HEAD',{issueNumber:7})
  assert.equal(one.length,1)
  assert.equal(one[0].task.key,'owner/repo#7')
  assert.deepEqual(one[0].task.workflow.criteria,['Use trusted project policy'])
  assert.deepEqual(one[0].task.files,inbox.task.files)
  assert.deepEqual(f.rows()[0].args,['api','--method','GET','--hostname','github.com','repos/owner/repo/issues/7'])
  f.write(authoritative(8))
  assert.throws(()=>readInbox(f.root,inbox,'HEAD',{issueNumber:7}),/la issue de GitHub no coincide/)
  f.write(authoritative(7,{labels:[]}))
  assert.deepEqual(readInbox(f.root,inbox,'HEAD',{issueNumber:7}),[])
  verifyWebhookProject(f.root,webhookConfig(modeInbox))
  f.git('remote','set-url','origin','https://github.com/owner/other.git')
  assert.throws(()=>verifyWebhookProject(f.root,webhookConfig(modeInbox)),/el origin del proyecto no coincide/)
  f.git('remote','set-url','--push','origin','https://github.com/owner/repo.git')
  assert.throws(()=>verifyWebhookProject(f.root,webhookConfig(modeInbox)),/el origin del proyecto no coincide/)
})

test('actual Factory CLI starts loopback receiver; mapped worker reads only the issue with no webhook secret or payload passed',async t => {
  const f = gitFixture(t)
  // No acceptance criteria: the ordinary native inbox must decline to create or launch a task.
  f.write(authoritative(7,{body:'No acceptance criteria'}))
  const config = join(f.root,'webhook.json')
  writeFileSync(config,JSON.stringify(modeInbox))
  const cli = new URL('../bin/crew.js',import.meta.url)
  const child = spawn(process.execPath,[cli.pathname,'webhook',config],{cwd:f.root,env:f.env,stdio:['ignore','pipe','pipe']})
  t.after(()=>{if (child.exitCode===null) child.kill('SIGTERM')})
  let output='',errors=''
  child.stdout.on('data',chunk=>{output+=chunk})
  child.stderr.on('data',chunk=>{errors+=chunk})
  await waitFor(()=>output.includes('/webhooks/github') || child.exitCode!==null)
  assert.match(output,/http:\/\/127\.0\.0\.1:\d+\/webhooks\/github/,errors)
  const url = /http:\/\/127\.0\.0\.1:\d+\/webhooks\/github/.exec(output)[0]
  const id = randomUUID()
  assert.equal((await request(url,{id})).status,202)
  const storage = join(f.root,'.git','crew-runs','webhooks')
  await waitFor(()=>{try{return readdirSync(storage).some(name=>name.endsWith('-result.json'))}catch{return false}})
  assert.deepEqual(f.rows(),[{args:['api','--method','GET','--hostname','github.com','repos/owner/repo/issues/7'],hasWebhookSecret:false}])
  const records = readdirSync(storage).map(name=>readFileSync(join(storage,name),'utf8')).join('')
  assert.ok(!records.includes(privateBody))
  assert.ok(!records.includes(secret))
  assert.equal((await request(url,{id})).status,200)
  assert.equal((await request(url)).status,202)
  await delay(100)
  assert.equal(f.rows().length,1)
  const exited = new Promise(resolve=>child.once('exit',resolve))
  child.kill('SIGTERM')
  assert.equal(await exited,0)
})

test('two listeners sharing the same Git state claim an issue once even with different deliveries',async t => {
  const {directory} = fixture(t), calls = []
  const options = {directory,config:modeInbox,secret,dispatch:async ({number})=>calls.push(number)}
  const first = await startWebhookServer(options), second = await startWebhookServer(options)
  t.after(async()=>{ await first.stop(); await second.stop() })
  const results = await Promise.all([request(origin(first.server)),request(origin(second.server))])
  assert.deepEqual(results.map(r=>r.status),[202,202])
  await Promise.all([first.idle(),second.idle()])
  assert.deepEqual(calls,[7])
})

async function ownerSockets(t,root) {
  // Run the real queue when the environment supports its owner socket. Do not disguise other errors.
  const probe = createServer()
  try {
    await new Promise((resolve,reject) => {
      probe.once('error',reject)
      probe.listen(join(root,'probe.sock'),resolve)
    })
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip('Local sandbox forbids native queue Unix owner sockets')
      return false
    }
    throw error
  }
  await new Promise(resolve=>probe.close(resolve))
  return true
}

test('eligible webhook reserves exactly one native queue run and waits for human plan approval',async t => {
  const f = gitFixture(t)
  if (!await ownerSockets(t,f.root)) return
  mkdirSync(join(f.root,'src'))
  writeFileSync(join(f.root,'src','example.js'),'// baseline\n')
  f.git('add','src/example.js')
  f.git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','source')
  const trace = join(f.root,'agent.jsonl')
  writeFakeCli(join(f.bin,'codex'),`
const fs = require('node:fs')
let prompt = ''
process.stdin.setEncoding('utf8').on('data',text=>prompt+=text)
process.stdin.on('end',()=>{
  fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({planner:process.argv.includes('read-only'),hasSecret:Object.keys(process.env).some(k=>k.startsWith('CREW_WEBHOOK_')),hasPayload:prompt.includes(${JSON.stringify(privateBody)})})+'\\n')
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Update src/example.js\\nUse trusted project policy'}}))
  console.log(JSON.stringify({type:'turn.completed'}))
})
`)
  f.write(authoritative(7))
  const config = join(f.root,'webhook.json')
  writeFileSync(config,JSON.stringify(modeInbox))
  const cli = new URL('../bin/crew.js',import.meta.url).pathname
  let child, output
  async function launch() {
    output = ''
    child = spawn(process.execPath,[cli,'webhook',config],{cwd:f.root,env:f.env,stdio:['ignore','pipe','pipe']})
    child.stdout.on('data',chunk=>{output+=chunk})
    await waitFor(()=>output.includes('/webhooks/github') || child.exitCode!==null)
    return /http:\/\/127\.0\.0\.1:\d+\/webhooks\/github/.exec(output)[0]
  }
  async function stop() {
    if (child?.exitCode===null) {
      const exited = new Promise(resolve=>child.once('exit',resolve))
      child.kill('SIGTERM')
      assert.equal(await exited,0)
    }
  }
  t.after(stop)
  const url = await launch(), id = randomUUID()
  assert.equal((await request(url,{id})).status,202)
  const state = join(f.root,'.git','crew-runs'), storage = join(state,'webhooks')
  await waitFor(()=>{try{return readdirSync(storage).some(name=>name.endsWith('-result.json'))}catch{return false}})
  const runs = () => readdirSync(state).filter(name=>/^queue-[a-f0-9]{40}$/.test(name))
  assert.equal(runs().length,1)
  const run = JSON.parse(readFileSync(join(state,runs()[0],'state.json'),'utf8'))
  assert.equal(run.phase,'awaiting-approval')
  assert.match(run.task.title,/Issue key: owner\/repo#7/)
  assert.deepEqual(run.task.workflow.criteria,['Use trusted project policy'])
  const launches = ()=>readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(launches(),[{planner:true,hasSecret:false,hasPayload:false}])
  assert.equal((await request(url,{id})).status,200)
  assert.equal((await request(url)).status,202)
  await stop()
  const again = await launch()
  assert.equal((await request(again)).status,202)
  await delay(100)
  assert.equal(runs().length,1)
  assert.deepEqual(launches(),[{planner:true,hasSecret:false,hasPayload:false}])
})

test('dispatch reports the failed native pass as nonzero and selects exactly the delivered issue',async t => {
  const f = gitFixture(t), stop = new AbortController(), calls = []
  const input = {root:f.root,directory:f.directory,config:modeInbox,number:7}
  const pass = failed => async (options,config,signal,pin,selection) => {
    calls.push({root:options.root,config,signal,pin,selection})
    return failed
  }
  assert.equal(await dispatchWebhookInbox(input,stop.signal,pass(true)),1)
  assert.equal(await dispatchWebhookInbox(input,stop.signal,pass(false)),0)
  assert.equal(await dispatchWebhookInbox(input,stop.signal,pass(undefined)),0) // no eligible issue
  assert.equal(calls.length,3)
  for (const call of calls) {
    assert.deepEqual(call.selection,{issueNumber:7})
    assert.deepEqual(call.config,inbox)
    assert.equal(call.root,f.root)
    assert.equal(call.pin,undefined)
  }
  stop.abort()
  assert.equal(await dispatchWebhookInbox(input,stop.signal,pass(false)),1)
  assert.equal(calls.length,3)
})

test('eligible webhook native queue failure is durably recorded without retry or model launch',async t => {
  const f = gitFixture(t)
  if (!await ownerSockets(t,f.root)) return
  mkdirSync(join(f.root,'src'))
  writeFileSync(join(f.root,'src','example.js'),'// baseline\n')
  f.git('add','src/example.js')
  f.git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','source')
  f.write(authoritative(7))
  // Reserve the exact branch in advance. Native startRun must fail before calling an agent.
  const oldPath = process.env.PATH
  let entry
  try {
    process.env.PATH = f.bin+':'+oldPath
    ;[entry] = readInbox(f.root,inbox,'HEAD',{issueNumber:7})
  } finally { process.env.PATH = oldPath }
  f.git('branch','crew/'+queueRunId(entry.id,entry.revision))
  const trace = join(f.root,'unexpected-provider')
  writeFakeCli(join(f.bin,'codex'),`require('node:fs').writeFileSync(${JSON.stringify(trace)},'unexpected');process.exit(1)`)
  const config = join(f.root,'webhook.json')
  writeFileSync(config,JSON.stringify(modeInbox))
  const child = spawn(process.execPath,[new URL('../bin/crew.js',import.meta.url).pathname,'webhook',config],
    {cwd:f.root,env:f.env,stdio:['ignore','pipe','pipe']})
  t.after(()=>{if (child.exitCode===null) child.kill('SIGTERM')})
  let output = ''
  child.stdout.on('data',chunk=>{output+=chunk})
  await waitFor(()=>output.includes('/webhooks/github') || child.exitCode!==null)
  const url = /http:\/\/127\.0\.0\.1:\d+\/webhooks\/github/.exec(output)[0]
  assert.equal((await request(url)).status,202)
  const storage = join(f.root,'.git','crew-runs','webhooks')
  let result
  await waitFor(()=>{
    try {
      const name = readdirSync(storage).find(name=>name.endsWith('-result.json'))
      if (name) result = JSON.parse(readFileSync(join(storage,name),'utf8'))
      return !!result
    } catch { return false }
  })
  assert.equal(result.status,'pass-failed')
  assert.equal(existsSync(trace),false)
  assert.equal(f.rows().length,2,'one fixture read plus one authoritative dispatch read')
  assert.equal((await request(url)).status,202)
  await delay(100)
  assert.equal(f.rows().length,2)
  const exited = new Promise(resolve=>child.once('exit',resolve))
  child.kill('SIGTERM')
  assert.equal(await exited,0)
})

test('webhook CLI reports startup problems in Rioplatense Spanish without revealing configuration or secrets',async t => {
  const f = gitFixture(t)
  const outside = fixture(t).root
  const path = join(f.root,privateBody+'.json')
  const cli = new URL('../bin/crew.js',import.meta.url).pathname
  const invoke = (message,env=f.env,cwd=f.root) => {
    const result = spawnSync(process.execPath,[cli,'webhook',path],{cwd,env,encoding:'utf8',timeout:5000})
    assert.ifError(result.error)
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    assert.equal(result.stderr.trim(),message)
    assert.ok(!result.stderr.includes(privateBody))
    assert.ok(!result.stderr.includes(secret))
  }
  invoke('Webhook: no se pudo leer una configuración válida. Revisá el archivo JSON.')
  writeFileSync(path,'{"private":"'+privateBody+'"}')
  invoke('Webhook: no se pudo leer una configuración válida. Revisá el archivo JSON.')
  writeFileSync(path,JSON.stringify(modeRecord))
  const withoutSecret = {...f.env}
  delete withoutSecret.CREW_WEBHOOK_SECRET
  invoke('Webhook: configurá el secreto indicado por secretEnv (entre 32 y 512 bytes).',withoutSecret)
  invoke('Webhook: configurá el secreto indicado por secretEnv (entre 32 y 512 bytes).',
    {...f.env,CREW_WEBHOOK_SECRET:privateBody.slice(0,12)})
  invoke('Webhook: ejecutá el comando dentro de un repositorio Git.',f.env,outside)
  writeFileSync(path,JSON.stringify(modeInbox))
  f.git('remote','set-url','origin','https://'+privateBody+'@github.com/owner/other.git')
  invoke('Webhook: el origin del proyecto no coincide con el repositorio configurado. Revisá las URL de fetch y push.')
  f.git('remote','set-url','origin','https://github.com/owner/repo.git')
  writeFileSync(path,JSON.stringify(modeRecord))
  writeFileSync(join(f.root,'.git','crew-runs'),privateBody)
  invoke('Webhook: no se pudo abrir el directorio privado de estado.')
  rmSync(join(f.root,'.git','crew-runs'))
  const busy = createServer()
  await new Promise(resolve=>busy.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>busy.close(resolve)))
  writeFileSync(path,JSON.stringify({...modeRecord,port:busy.address().port}))
  invoke('Webhook: no se pudo abrir el puerto en loopback. Revisá que esté libre.')
})
