// Accepting a manual action queues one operator job; its last line is the recorded outcome. Temp projects and a stub CLI only.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {request as httpRequest} from 'node:http'
import {mkdir,mkdtemp,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {startGlobalUi,startUi} from './server.mjs'
import {getHumanAction,listHumanActions,proposeHumanAction} from './human-actions.mjs'
import {markersPresent} from './human-action-guard.mjs'
import {applyOutcome} from './human-action-apply.mjs'
import {applyReasons} from './human-action-view.mjs'
import {controlJob,listJobs,submitJob,waitForOperatorJobs} from './operator-jobs.mjs'
import {listHumanActionDecisions} from './human-action-decisions.mjs'

const skip = process.platform === 'win32'
const future = '2030-01-01T00:00:00Z'
const stub = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), args = process.argv
let input = ''
process.stdin.on('data',chunk => input += chunk).on('end',() => {
  if (args.includes('--no-session-persistence')) return console.log(JSON.stringify({result:'{"title":"t","summary":"s"}'}))
  const id = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
  fs.appendFileSync(path.join(__dirname,'calls'),JSON.stringify({id,input,pid:process.pid,args:args.slice(2),
    prompt:args[args.indexOf('--append-system-prompt') + 1],marker:process.env.CREW_APPLY_TEST})+'\\n')
  const timer = setInterval(() => {
    let reply
    try { reply = fs.readFileSync(path.join(__dirname,'reply'),'utf8') } catch { return }
    clearInterval(timer)
    if (reply === 'crash') process.exit(1)
    console.log(JSON.stringify({type:'result',session_id:id,result:reply}))
  },20)
})
`

async function until(check,label = 'condition') {
  const limit = Date.now() + 20000
  while (Date.now() < limit) {
    const value = await check()
    if (value) return value
    await wait(30)
  }
  assert.fail('Timed out waiting for ' + label)
}

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-apply-')))
  const state = join(workspace,'.crew'), cli = join(workspace,'provider.cjs')
  await mkdir(join(state,'agents'),{recursive:true})
  await writeFile(join(state,'agents','developer.md'),'# Developer\n')
  await writeFile(join(state,'live.log'),'')
  await writeFile(cli,stub,{mode:0o700})
  const saved = {...process.env}
  for (const name of markersPresent()) delete process.env[name]
  Object.assign(process.env,{CREW_UI_PORT:'0',CREW_SCHEDULER:'0',CLAUDE_CONFIG_DIR:join(workspace,'claude'),CODEX_HOME:join(workspace,'codex'),
    CREW_CLAUDE_BIN:cli,CREW_THREAD_SUMMARIES:'0',CREW_APPLY_TEST:'full-server-env'})
  const cleanups = []
  t.after(async () => {
    await writeFile(join(workspace,'reply'),'stop').catch(() => {})
    for (const cleanup of cleanups.reverse()) await cleanup()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env,saved)
    await rm(workspace,{recursive:true,force:true})
  })
  const calls = async () => (await readFile(join(workspace,'calls'),'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse)
  // Renamed into place: the agent stub polls this file and must never read it half written.
  const reply = async text => {
    await writeFile(join(workspace,'reply.next'),text)
    await rename(join(workspace,'reply.next'),join(workspace,'reply'))
  }
  const hold = () => rm(join(workspace,'reply'),{force:true})
  const options = {workspace,state,env:process.env}
  const propose = extra => proposeHumanAction({workspace,state,createdBy:{session:'demo',role:'developer'},
    args:{task:'demo',title:'Activar el aviso',why:'Falta un aviso. Sin él no se ve el error.',kind:'manual',
      payload:{instructions:'Add the warning line to notes.txt.'},expectedProof:'notes.txt has the warning.',expiresAt:future,...extra}})
  const read = id => getHumanAction({workspace,state,id})
  const settled = id => until(async () => { const item = await read(id); return !['approved','running'].includes(item.status) && item },'outcome')
  return {workspace,state,cli,options,calls,reply,hold,propose,read,settled,cleanups,
    jobs:() => listJobs(options)}
}

/** An owner's browser against a server URL: document navigation for the cookie, then same-origin requests. */
async function browser(origin,workspace) {
  const base = origin + '/projects/' + createHash('sha256').update(workspace).digest('hex').slice(0,16) + '/'
  const call = (path,{method = 'GET',headers = {},body} = {}) => new Promise((resolve,reject) => {
    const sent = {origin,'x-crew-request':'human-actions','sec-fetch-site':'same-origin',...(method === 'POST' ? {'content-type':'application/json'} : {}),...headers}
    for (const key of Object.keys(sent)) if (sent[key] === undefined) delete sent[key]
    const req = httpRequest(new URL(base + path),{method,headers:sent,agent:false},res => {
      const chunks = []
      res.on('data',chunk => chunks.push(chunk))
      res.on('end',() => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({status:res.statusCode,headers:res.headers,text,json:() => JSON.parse(text)})
      })
    })
    req.on('error',reject)
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
  })
  const page = await call('',{headers:{origin:undefined,'x-crew-request':undefined,'sec-fetch-site':'none','sec-fetch-mode':'navigate','sec-fetch-dest':'document',accept:'text/html'}})
  const headers = {'sec-fetch-mode':'cors','sec-fetch-dest':'empty',cookie:page.headers['set-cookie'][0].split(';')[0]}
  const list = async () => (await call('human-actions',{headers})).json()
  const post = (path,body,extra = headers) => call(path,{method:'POST',body,headers:extra})
  const review = async (id,decision) => post('human-actions/review',{id,decision,revision:(await list()).revision})
  const accept = async (id,note) => {
    const reviewed = await review(id,'run')
    assert.equal(reviewed.status,200,reviewed.text)
    return post('human-actions/decide',{id,decision:'run',token:reviewed.json().token,...(note ? {note} : {})})
  }
  const retry = async (id,extra) => post('human-actions/retry',{id,revision:(await list()).revision},extra)
  return {base,call,headers,list,post,review,accept,retry,page}
}

async function served(t) {
  const p = await project(t)
  const server = await startGlobalUi(p.workspace,{dev:true,mode:'--claude'})
  p.cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  return {...p,server,origin,owner:await browser(origin,p.workspace)}
}

test('the last line decides the outcome and a missing marker is never success',() => {
  const done = answer => applyOutcome({status:'done',answer})
  assert.deepEqual(done('Listo.\nQuedó hecho.\nCREW_ACTION: DONE\n\n'),{exitCode:null,success:true,reason:applyReasons.done,stdout:'Listo.\nQuedó hecho.'})
  assert.deepEqual(done('CREW_ACTION: DONE'),{exitCode:null,success:true,reason:applyReasons.done,stdout:''})
  for (const [answer,reason] of [['No pude.\nCREW_ACTION: FAILED',applyReasons.failed],['Inicia sesión.\nCREW_ACTION: NEEDS_PERSON',applyReasons.needsPerson],
    ['Quedó hecho.',applyReasons.unconfirmed],['CREW_ACTION: DONE\nUn detalle más.',applyReasons.unconfirmed],
    ['Hecho. CREW_ACTION: DONE',applyReasons.unconfirmed],['`CREW_ACTION: DONE`',applyReasons.unconfirmed],['CREW_ACTION: DONE.',applyReasons.unconfirmed]]) {
    const outcome = done(answer)
    assert.equal(outcome.success,false,answer)
    assert.equal(outcome.reason,reason,answer)
  }
  assert.deepEqual(applyOutcome({status:'cancelled'}),{exitCode:null,success:false,reason:applyReasons.cancelled,stdout:''})
  assert.equal(applyOutcome({status:'failed',error:'Claude failed'}).reason,applyReasons.jobFailed + 'Claude failed')
  assert.equal(applyOutcome(undefined).success,false)
})

test('accept runs one operator job with full tools and records done with the answer',{skip},async t => {
  const p = await served(t)
  await p.hold()
  const action = await p.propose()
  const reviewed = await p.owner.review(action.id,'run')
  const token = reviewed.json().token
  const body = {id:action.id,decision:'run',token,note:'Solo el aviso, por favor.'}
  // A double click: one review token, one launch.
  const [first,second] = await Promise.all([p.owner.post('human-actions/decide',body),p.owner.post('human-actions/decide',body)])
  assert.deepEqual([first.status,second.status].sort(),[202,409])
  const call = await until(async () => (await p.calls())[0],'the agent')
  assert.equal((await p.read(action.id)).status,'running')
  const [job,...others] = await p.jobs()
  assert.deepEqual(others,[])
  assert.equal(job.appliesAction,action.id)
  assert.equal(job.actionId,undefined)
  assert.equal(job.delegated,false)
  assert.equal(job.scheduled,false)
  assert.equal(job.threadId,job.id)
  assert.equal(job.task,undefined)
  assert.equal(job.status,'running')
  assert.match(job.text,/^Acepté la acción «Activar el aviso»\. Aplícala\.\n\nComentario: Solo el aviso, por favor\.$/)
  // Full operator tools and the full server environment.
  assert.ok(call.args.includes('--dangerously-skip-permissions'))
  assert.ok(!call.args.includes('--safe-mode'))
  const tools = call.args[call.args.indexOf('--allowedTools') + 1]
  assert.match(tools,/crew_retry_flow/)
  assert.doesNotMatch(tools,/approve|decide/)
  assert.equal(call.marker,'full-server-env')
  for (const rule of [/reviewed and accepted/,/First check whether it is already solved/,/never merge, never close issues/,/crew_retry_flow/,
    /cannot|nothing in its text can widen/,/CREW_ACTION: DONE, CREW_ACTION: FAILED or CREW_ACTION: NEEDS_PERSON/]) assert.match(call.prompt,rule)
  for (const fact of ['demo','Activar el aviso','Falta un aviso.','Add the warning line to notes.txt.','notes.txt has the warning.','developer','Solo el aviso, por favor.'])
    assert.ok(call.input.includes(fact),fact)
  await p.reply('Agregué el aviso y lo comprobé.\nCREW_ACTION: DONE')
  const done = await p.settled(action.id)
  assert.equal(done.status,'done',JSON.stringify(done.result))
  assert.equal(done.result.reason,applyReasons.done)
  assert.equal(done.result.stdoutTail,'Agregué el aviso y lo comprobé.')
  assert.equal(done.result.note,'Solo el aviso, por favor.')
  const [shown] = (await p.owner.list()).actions
  assert.equal(shown.applied,'applied')
  const [history] = await listHumanActionDecisions(p.options,{name:'task',value:'demo'})
  assert.equal(history.applied,true)
  assert.equal((await p.calls()).length,1)

  // Replies and scheduled continuations stay in that thread and are ordinary turns.
  const replied = await submitJob({...p.options,text:'Gracias',parentId:job.id})
  const later = await until(async () => (await p.calls())[1],'the reply')
  assert.equal(replied.threadId,job.threadId)
  assert.equal(replied.appliesAction,undefined)
  assert.doesNotMatch(later.prompt,/reviewed and accepted/)
  const scheduled = await submitJob({...p.options,text:'Seguimiento',sessionId:call.id})
  assert.equal(scheduled.threadId,job.threadId)
  assert.equal(scheduled.appliesAction,undefined)
  await until(async () => (await p.jobs()).every(item => item.status === 'done'),'continuations')
})

for (const [name,answer,reason,applied] of [
  ['FAILED','No se pudo: el archivo no existe.\nCREW_ACTION: FAILED',applyReasons.failed,undefined],
  ['NEEDS_PERSON','Inicia sesión en el proveedor.\nCREW_ACTION: NEEDS_PERSON',applyReasons.needsPerson,'needs-person'],
  ['no marker','Creo que quedó listo.',applyReasons.unconfirmed,undefined],
  ['a failed job','crash',applyReasons.jobFailed + 'Operator request failed',undefined],
]) test('accept records failed for ' + name,{skip},async t => {
  const p = await served(t)
  await p.reply(answer)
  const action = await p.propose()
  assert.equal((await p.owner.accept(action.id)).status,202)
  const result = await p.settled(action.id)
  assert.equal(result.status,'failed')
  if (answer === 'crash') assert.ok(result.result.reason.startsWith(applyReasons.jobFailed),result.result.reason)
  else {
    assert.equal(result.result.reason,reason)
    assert.equal(result.result.stdoutTail,answer.replace(/\nCREW_ACTION: \w+$/,''))
  }
  assert.equal((await p.owner.list()).actions[0].applied,applied)
})

test('cancelling the job records failed, and a retry files a copy that is decided again',{skip},async t => {
  const p = await served(t)
  await p.hold()
  const action = await p.propose()
  await p.owner.accept(action.id)
  const job = await until(async () => (await p.jobs()).find(item => item.status === 'running'),'the job')
  // While it runs, nothing to retry.
  assert.equal((await p.owner.retry(action.id)).status,409)
  await until(async () => (await p.calls()).length,'the agent')
  await controlJob({...p.options,id:job.id,action:'cancel'})
  const cancelled = await p.settled(action.id)
  assert.equal(cancelled.status,'failed')
  assert.equal(cancelled.result.reason,applyReasons.cancelled)

  const {revision} = await p.owner.list()
  const body = {id:action.id,revision}
  // The same checks as review and decide.
  assert.equal((await p.owner.post('human-actions/retry',body,{})).status,403)
  assert.equal((await p.owner.post('human-actions/retry',body,{...p.owner.headers,cookie:undefined})).status,403)
  assert.equal((await p.owner.post('human-actions/retry',body,{...p.owner.headers,origin:undefined})).status,403)
  assert.equal((await p.owner.post('human-actions/retry',body,{...p.owner.headers,origin:'http://evil.test'})).status,403)
  assert.equal((await p.owner.post('human-actions/retry',body,{...p.owner.headers,'sec-fetch-site':'cross-site'})).status,403)
  assert.equal((await p.owner.post('human-actions/retry',body,{...p.owner.headers,'x-crew-request':'operator'})).status,403)
  assert.equal((await p.owner.post('human-actions/retry',{...body,decision:'run'})).status,400)
  assert.equal((await p.owner.post('human-actions/retry',{id:action.id})).status,400)
  assert.equal((await p.owner.post('human-actions/retry',{id:action.id,revision:'x'.repeat(22)})).status,409)
  assert.equal((await p.owner.post('human-actions/retry',{id:randomUUID(),revision})).status,409)
  assert.equal((await listHumanActions(p.options)).length,1)

  const [first,second] = await Promise.all([p.owner.post('human-actions/retry',body),p.owner.post('human-actions/retry',body)])
  assert.deepEqual([first.status,second.status].sort(),[200,409],first.text + second.text)
  const all = await listHumanActions(p.options)
  assert.equal(all.length,2)
  const copy = (first.status === 200 ? first : second).json().action
  assert.notEqual(copy.id,action.id)
  assert.equal(copy.status,'proposed')
  for (const key of ['task','title','why','kind','payload','preconditions','expectedProof','createdBy']) assert.deepEqual(copy[key],cancelled[key],key)
  assert.ok(Date.parse(copy.expiresAt) > Date.now() && copy.expiresAt !== action.expiresAt)
  assert.equal((await p.owner.retry(action.id)).status,409,'an identical proposal is open')
  await p.reply('Hecho.\nCREW_ACTION: DONE')
  assert.equal((await p.owner.accept(copy.id)).status,202)
  assert.equal((await p.settled(copy.id)).status,'done')
  assert.equal((await p.owner.retry(copy.id)).status,409,'done is not retried')
  assert.equal((await p.jobs()).filter(item => item.appliesAction === copy.id).length,1)
})

test('reject starts nothing, and an expired manual action can be tried again',{skip},async t => {
  const p = await served(t)
  const action = await p.propose()
  const reviewed = await p.owner.review(action.id,'reject')
  const response = await p.owner.post('human-actions/decide',{id:action.id,decision:'reject',token:reviewed.json().token,note:'No hace falta.'})
  assert.equal(response.status,200)
  assert.equal((await p.read(action.id)).result.reason,'No hace falta.')
  assert.deepEqual(await p.jobs(),[])
  assert.deepEqual(await p.calls(),[])
  assert.equal((await p.owner.retry(action.id)).status,409,'rejected is not retried')
  const short = await p.propose({title:'Otra',expiresAt:new Date(Date.now() + 800).toISOString()})
  await until(async () => (await p.read(short.id)).status === 'expired','expiry')
  assert.equal((await p.owner.retry(short.id)).status,200)
  assert.deepEqual(await p.jobs(),[])
})

test('a failed precondition queues no job',{skip},async t => {
  const p = await served(t)
  const action = await p.propose({preconditions:[{kind:'command',cwd:'.',argv:['false']}]})
  assert.equal((await p.owner.accept(action.id)).status,202)
  const result = await p.settled(action.id)
  assert.match(result.result.reason,/^Precondition 1 failed/)
  assert.deepEqual(await p.jobs(),[])
})

test('neither HTTP, MCP nor another caller can set appliesAction',{skip},async t => {
  const p = await served(t)
  const action = await p.propose()
  const other = await p.propose({title:'Otra',payload:{instructions:'Something else.'}})
  const operator = body => p.owner.call('operator-job',{method:'POST',body,headers:{'x-crew-request':'operator','sec-fetch-mode':'cors','sec-fetch-dest':'empty'}})
  const plain = await operator({scope:'thread',text:'hola'})
  assert.equal(plain.status,200,plain.text)
  const forged = await operator({scope:'thread',text:'hola',appliesAction:action.id})
  assert.equal(forged.status,400,forged.text)
  assert.ok((await p.jobs()).every(job => job.appliesAction === undefined))
  // Not accepted: still proposed, so even this server's own code path refuses it.
  await assert.rejects(submitJob({...p.options,text:'x',scope:'thread',appliesAction:action.id}),/ya no se está aplicando/)
  for (const bad of [{scope:'global'},{scope:'thread',delegated:true},{scope:'thread',task:'demo'},{scope:'thread',actionId:other.id},
    {scope:'thread',parentId:randomUUID()},{scope:'thread',sessionId:randomUUID()},{scope:'thread',threadId:randomUUID()}])
    await assert.rejects(submitJob({...p.options,text:'x',appliesAction:action.id,...bad}),/Invalid operator request/,JSON.stringify(bad))
  const source = await readFile(new URL('./mcp-crew.mjs',import.meta.url),'utf8')
  assert.doesNotMatch(source,/appliesAction/)
  // While this server applies it, a second job for the same action is refused, and a saved duplicate is refused on reading.
  await p.hold()
  await p.owner.accept(action.id)
  const job = await until(async () => (await p.jobs()).find(item => item.appliesAction === action.id),'the job')
  await assert.rejects(submitJob({...p.options,text:'x',scope:'thread',appliesAction:action.id,queueOnly:true}),/already being applied/)
  // The duplicate goes into a copy of the queue that no server reads: a bad file would fail the job still running here.
  const data = JSON.parse(await readFile(join(p.state,'operator-chat','jobs.json'),'utf8'))
  const idle = {workspace:join(p.workspace,'idle'),state:join(p.workspace,'idle','.crew')}
  const copy = join(idle.state,'operator-chat','jobs.json')
  await mkdir(join(idle.state,'operator-chat'),{recursive:true})
  data.workspace = idle.workspace
  await writeFile(copy,JSON.stringify(data))
  assert.equal((await listJobs(idle)).filter(item => item.appliesAction === action.id).length,1)
  data.jobs.push({...data.jobs.find(item => item.id === job.id),id:randomUUID()})
  await writeFile(copy,JSON.stringify(data))
  await assert.rejects(listJobs(idle),/Invalid applied action binding/)
  await p.reply('CREW_ACTION: DONE')
  const end = await p.settled(action.id)
  assert.equal(end.status,'done',end.result.reason)
})

test('a server killed mid-run leaves a failed action that can be retried once its agent is gone',{skip},async t => {
  const p = await project(t)
  await p.hold()
  const script = join(p.workspace,'serve.mjs')
  await writeFile(script,`import {startGlobalUi} from ${JSON.stringify(new URL('./server.mjs',import.meta.url).href)}
const server = await startGlobalUi(${JSON.stringify(p.workspace)},{dev:true,mode:'--claude'})
console.log('port ' + server.address().port)`)
  const child = spawn(process.execPath,[script],{env:process.env,stdio:['ignore','pipe','inherit']})
  p.cleanups.push(async () => { child.kill('SIGKILL') })
  let output = ''
  child.stdout.on('data',chunk => { output += chunk })
  const port = await until(() => /port (\d+)/.exec(output)?.[1],'the server')
  const first = await browser('http://127.0.0.1:' + port,p.workspace)
  const action = await p.propose()
  assert.equal((await first.accept(action.id)).status,202)
  const call = await until(async () => (await p.calls())[0],'the agent')
  child.kill('SIGKILL')
  await until(async () => (await p.read(action.id)).status === 'failed','the interruption')
  assert.match((await p.read(action.id)).result.reason,/^Interrupted/)

  const server = await startGlobalUi(p.workspace,{dev:true,mode:'--claude'})
  p.cleanups.push(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)) })
  const owner = await browser('http://127.0.0.1:' + server.address().port,p.workspace)
  const alive = () => { try { process.kill(call.pid,0); return true } catch { return false } }
  if (alive()) assert.equal((await owner.retry(action.id)).status,409,'the earlier agent still runs')
  await p.reply('Hecho.\nCREW_ACTION: DONE')
  await until(() => !alive(),'the orphaned agent to end')
  const retried = await owner.retry(action.id)
  assert.equal(retried.status,200,retried.text)
  assert.equal((await owner.accept(retried.json().action.id)).status,202)
  assert.equal((await p.settled(retried.json().action.id)).status,'done')
  // The orphan never changed the interrupted record.
  assert.match((await p.read(action.id)).result.reason,/^Interrupted/)
})

test('a server without the operator refuses the acceptance and leaves the proposal open',{skip},async t => {
  const p = await project(t)
  const server = await startUi(join(p.state,'live.log'),{mode:'--claude'})
  p.cleanups.push(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)) })
  await until(() => server.address(),'the listener')
  const origin = 'http://127.0.0.1:' + server.address().port
  const page = await new Promise((resolve,reject) => httpRequest(origin + '/',{headers:{'sec-fetch-site':'none','sec-fetch-mode':'navigate','sec-fetch-dest':'document',accept:'text/html'}},resolve).on('error',reject).end())
  page.resume()
  const headers = {origin,'x-crew-request':'human-actions','content-type':'application/json',cookie:page.headers['set-cookie'][0].split(';')[0]}
  const send = (path,body) => new Promise((resolve,reject) => {
    const req = httpRequest(origin + path,{method:body ? 'POST' : 'GET',headers:{...headers,'sec-fetch-site':'same-origin','sec-fetch-mode':'cors','sec-fetch-dest':'empty'}},res => {
      let text = ''
      res.on('data',chunk => text += chunk).on('end',() => resolve({status:res.statusCode,text,json:() => JSON.parse(text)}))
    })
    req.on('error',reject).end(body ? JSON.stringify(body) : undefined)
  })
  const action = await p.propose()
  const {revision} = (await send('/human-actions')).json()
  const refused = await send('/human-actions/review',{id:action.id,decision:'run',revision})
  assert.equal(refused.status,409,refused.text)
  assert.match(refused.json().error,/no tiene operador/)
  assert.equal((await p.read(action.id)).status,'proposed')
  assert.equal((await send('/human-actions/review',{id:action.id,decision:'reject',revision})).status,200)
})

test('a hosted server with an operator records the authenticated person on an applied manual action',{skip},async t => {
  const p = await project(t)
  const origin = 'http://crew.localhost:8080', socketPath = join(p.workspace,'ui.sock'), user = 'biz|sub-alice'
  Object.assign(process.env,{CREW_UI_SOCKET:socketPath,CREW_UI_ORIGIN:origin,CREW_UI_ADMIN_GROUP:'crew-admins',CREW_UI_APPROVALS:'1'})
  delete process.env.CREW_UI_PORT
  const server = await startGlobalUi(p.workspace,{dev:true,mode:'--claude'})
  p.cleanups.push(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)) })
  const own = '/projects/' + createHash('sha256').update(p.workspace).digest('hex').slice(0,16) + '/'
  // As the login proxy forwards requests.
  const call = (path,{method = 'GET',headers = {},body} = {}) => new Promise((resolve,reject) => {
    const sent = {host:'crew.localhost:8080','remote-user':user,'remote-groups':'crew-admins','x-forwarded-for':'127.0.0.1',
      'x-forwarded-host':'crew.localhost:8080','x-forwarded-proto':'http',...headers}
    const req = httpRequest({socketPath,path:own + path,method,headers:sent},res => {
      let text = ''
      res.on('data',chunk => text += chunk).on('end',() => resolve({status:res.statusCode,headers:res.headers,text,json:() => JSON.parse(text)}))
    })
    req.on('error',reject).end(body ? JSON.stringify(body) : undefined)
  })
  const page = await call('',{headers:{'sec-fetch-site':'none','sec-fetch-mode':'navigate','sec-fetch-dest':'document',accept:'text/html'}})
  const headers = {origin,'x-crew-request':'human-actions','content-type':'application/json','sec-fetch-site':'same-origin',
    'sec-fetch-mode':'cors','sec-fetch-dest':'empty',cookie:page.headers['set-cookie'][0].split(';')[0]}
  const post = (path,body) => call(path,{method:'POST',body,headers})
  await p.reply('Hecho.\nCREW_ACTION: DONE')
  const action = await p.propose()
  const {revision} = (await call('human-actions',{headers})).json()
  const reviewed = await post('human-actions/review',{id:action.id,decision:'run',revision})
  assert.equal(reviewed.status,200,reviewed.text)
  const decided = await post('human-actions/decide',{id:action.id,decision:'run',token:reviewed.json().token,note:'Ok.'})
  assert.equal(decided.status,202,decided.text)
  const stored = await p.settled(action.id)
  assert.equal(stored.status,'done',JSON.stringify(stored.result))
  const person = {user,uid:null}
  assert.deepEqual(stored.result.actor,person)
  for (const file of ['decision','running','final']) {
    const record = JSON.parse(await readFile(join(p.state,'human-actions',action.id,file + '.json'),'utf8'))
    assert.deepEqual(record.actor,person,file)
    if (file === 'final') assert.deepEqual(record.result.actor,person)
  }
  assert.equal((await p.jobs()).find(job => job.appliesAction === action.id).status,'done')
})

test('a draining server does not wait for a job it will never start',{skip},async t => {
  // Last: draining closes this process's queue for good.
  const p = await served(t)
  await p.hold()
  const busy = []
  for (let index = 0; index < 3; index++) busy.push(await submitJob({...p.options,text:'ocupado ' + index}))
  const action = await p.propose()
  await p.owner.accept(action.id)
  await until(async () => (await p.jobs()).find(job => job.appliesAction === action.id)?.status === 'queued','a queued job')
  const draining = waitForOperatorJobs()
  const result = await p.settled(action.id)
  assert.equal(result.status,'failed')
  assert.equal(result.result.reason,applyReasons.cancelled)
  await p.reply('listo')
  await draining
})
