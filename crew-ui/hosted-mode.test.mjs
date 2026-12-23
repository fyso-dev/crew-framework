import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {request as httpRequest} from 'node:http'
import {createServer as createSocketServer} from 'node:net'
import {tmpdir,userInfo} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'
import {templateVersion} from './flows.mjs'
import {markersPresent} from './human-action-guard.mjs'
import {getHumanAction,proposeHumanAction} from './human-actions.mjs'
import {hostedConfig,listenHosted} from './request-boundary.mjs'
import {startGlobalUi,startUi} from './server.mjs'

const skip = process.platform === 'win32'
const host = 'crew.localhost:8080'
const origin = 'http://' + host
const hostedKeys = ['CREW_UI_SOCKET','CREW_UI_ORIGIN','CREW_UI_ADMIN_GROUP','CREW_UI_APPROVALS']
const sha = text => createHash('sha256').update(text).digest('hex')

/** A private project, with the environment restored afterwards and no agent markers, as the real hosted server runs. */
async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'ch-')))
  const state = join(workspace,'.crew')
  const previous = {...process.env}
  for (const name of [...markersPresent(),...hostedKeys,'CREW_UI_PORT','CREW_LAUNCH_ADAPTERS','CREW_STATE_ROOT']) delete process.env[name]
  Object.assign(process.env,{CREW_SCHEDULER:'0',CREW_THREAD_SUMMARIES:'0',CLAUDE_CONFIG_DIR:join(workspace,'claude'),CODEX_HOME:join(workspace,'codex')})
  const servers = []
  t.after(async () => {
    for (const server of servers) {
      if (server.drain) await server.drain()
      else { server.closeAllConnections(); await new Promise(done => server.close(done)) }
    }
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env,previous)
    await rm(workspace,{recursive:true,force:true})
  })
  await mkdir(join(state,'agents'),{recursive:true})
  await writeFile(join(state,'agents','developer.md'),'# Developer\n')
  await writeFile(join(state,'live.log'),'')
  return {workspace,state,servers,socket:join(workspace,'ui.sock')}
}

const hostedEnv = (socket,extra = {}) => Object.assign(process.env,
  {CREW_UI_SOCKET:socket,CREW_UI_ORIGIN:origin,CREW_UI_ADMIN_GROUP:'crew-admins',...extra})

/** Requests as the gateway forwards them. An undefined header is not sent; an array is sent repeated. */
function caller(socketPath, defaults = {}) {
  return (path,{method = 'GET',headers = {},body} = {}) => new Promise((resolve,reject) => {
    const sent = {host,'remote-user':'alice','remote-groups':'org,crew-admins','x-forwarded-for':'127.0.0.1',
      'x-forwarded-host':host,'x-forwarded-proto':'http',...(method === 'GET' ? {} : {origin}),...defaults,...headers}
    for (const key of Object.keys(sent)) if (sent[key] === undefined) delete sent[key]
    const req = httpRequest({socketPath,path,method,headers:sent},res => {
      const chunks = []
      res.on('data',chunk => chunks.push(chunk))
      res.on('end',() => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({status:res.statusCode,headers:res.headers,text,json:() => JSON.parse(text)})
      })
    })
    req.on('error',reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

async function single(t,env = {},options = {mode:'--claude'}) {
  const p = await project(t)
  hostedEnv(p.socket,env)
  const server = await startUi(join(p.state,'live.log'),options)
  p.servers.push(server)
  return {...p,server,call:caller(p.socket)}
}

const navigate = {'sec-fetch-site':'none','sec-fetch-mode':'navigate','sec-fetch-dest':'document',accept:'text/html'}
const fetched = {'sec-fetch-site':'same-origin','sec-fetch-mode':'cors','sec-fetch-dest':'empty'}
const json = {'content-type':'application/json'}

test('without hosted settings the server stays on loopback, and partial or unsafe settings are refused', () => {
  const base = {CREW_UI_SOCKET:'/run/crew/ui.sock',CREW_UI_ORIGIN:origin,CREW_UI_ADMIN_GROUP:'crew-admins'}
  assert.equal(hostedConfig({}),null)
  assert.equal(hostedConfig({CREW_UI_PORT:'55124'}),null)
  assert.deepEqual(hostedConfig(base),{socket:'/run/crew/ui.sock',origin,host,adminGroup:'crew-admins',approvals:false})
  assert.equal(hostedConfig({...base,CREW_UI_APPROVALS:'1'}).approvals,true)
  assert.equal(hostedConfig({...base,CREW_UI_APPROVALS:'0'}).approvals,false)
  for (const env of [
    {CREW_UI_SOCKET:base.CREW_UI_SOCKET},{CREW_UI_ORIGIN:origin},{...base,CREW_UI_SOCKET:''},{...base,CREW_UI_SOCKET:'ui.sock'},
    {...base,CREW_UI_PORT:'0'},{...base,CREW_UI_PORT:''},{...base,CREW_UI_ADMIN_GROUP:undefined},{...base,CREW_UI_ADMIN_GROUP:''},
    {...base,CREW_UI_ADMIN_GROUP:'a,b'},{...base,CREW_UI_APPROVALS:'yes'},
    ...['crew.localhost',origin + '/',origin + '/crew',origin + '?a=1','ftp://crew.localhost','http://user@crew.localhost',
      'http://crew.localhost:80','HTTP://CREW.localhost','null',''].map(value => ({...base,CREW_UI_ORIGIN:value})),
  ]) assert.throws(() => hostedConfig(env),JSON.stringify(env))
})

test('the socket is private, replaces only its own stale file and refuses unsafe places',{skip},async t => {
  const {workspace,servers} = await project(t)
  const listen = async path => {
    const server = createSocketServer()
    await listenHosted(server,{socket:path})
    return server
  }
  const close = server => new Promise(done => server.close(done))
  const path = join(workspace,'ui.sock')
  const first = await listen(path)
  assert.equal((await lstat(path)).mode & 0o777,0o600)
  await assert.rejects(listen(path),/in use/)
  assert.equal((await lstat(path)).isSocket(),true)
  await close(first)
  await assert.rejects(lstat(path),{code:'ENOENT'})
})

test('a stale socket is replaced, and a file or an unsafe parent is left alone',{skip},async t => {
  const {workspace} = await project(t)
  const listen = async path => {
    const server = createSocketServer()
    await listenHosted(server,{socket:path})
    await new Promise(done => server.close(done))
  }
  const path = join(workspace,'ui.sock')
  assert.throws(() => execFileSync(process.execPath,['-e',
    'process.umask(0o177);require("net").createServer().listen(process.argv[1],()=>process.kill(process.pid,"SIGKILL"))',path],{stdio:'ignore'}))
  assert.equal((await lstat(path)).isSocket(),true)
  await listen(path)

  const file = join(workspace,'file.sock')
  await writeFile(file,'keep',{mode:0o600})
  await assert.rejects(listen(file),/socket/)
  assert.equal(await readFile(file,'utf8'),'keep')
  await symlink(file,join(workspace,'link.sock'))
  await assert.rejects(listen(join(workspace,'link.sock')),/socket/)

  const open = join(workspace,'open')
  await mkdir(open)
  await chmod(open,0o777)
  await assert.rejects(listen(join(open,'ui.sock')),/parent/)
  await symlink(workspace,join(workspace,'alias'))
  await assert.rejects(listen(join(workspace,'alias','other.sock')),/parent/)
  await assert.rejects(listen(join(workspace,'missing','ui.sock')),/parent/)
  await assert.rejects(listen(join(workspace,'x'.repeat(120))),/too long/)
})

test('hosted mode serves only the socket, keeps its settings from child processes and removes it on close',{skip},async t => {
  const {server,socket,call} = await single(t)
  assert.equal(server.address(),socket)
  assert.equal((await lstat(socket)).mode & 0o777,0o600)
  for (const key of hostedKeys) assert.equal(process.env[key],undefined,key)
  assert.equal((await call('/',{headers:navigate})).status,200)
  server.closeAllConnections()
  await new Promise(done => server.close(done))
  await assert.rejects(lstat(socket),{code:'ENOENT'})
})

test('hosted mode refuses to start beside a TCP port',{skip},async t => {
  const p = await project(t)
  hostedEnv(p.socket,{CREW_UI_PORT:'0'})
  await assert.rejects(startUi(join(p.state,'live.log'),{mode:'--claude'}),/CREW_UI_PORT/)
  await assert.rejects(startGlobalUi(p.workspace,{mode:'--claude'}),/CREW_UI_PORT/)
  await assert.rejects(lstat(p.socket),{code:'ENOENT'})
})

test('every route needs one admin identity, the public host and the public origin on writes',{skip},async t => {
  const p = await project(t)
  hostedEnv(p.socket)
  p.servers.push(await startGlobalUi(p.workspace,{dev:true,mode:'--claude'}))
  const call = caller(p.socket)
  const route = '/projects/' + sha(p.workspace).slice(0,16) + '/'
  const reads = ['/',route,route + 'events',route + 'catalog',route + 'board-report',route + 'human-actions',
    route + 'operator-updates',route + 'operator-chat','/unknown']
  const writes = ['/projects',...['human-actions/decide','human-actions/review','human-actions/terminal','flow-approval',
    'board-decision','operator-job','scheduler-control'].map(path => route + path)]
  const refused = [
    {'remote-user':undefined},{'remote-user':''},{'remote-user':'  '},{'remote-user':['alice','alice']},
    {'remote-user':['alice','bob']},{'remote-user':'a'.repeat(255)},
    {'remote-groups':undefined},{'remote-groups':''},{'remote-groups':'org'},{'remote-groups':'crew-admins-not'},
    {'remote-groups':['crew-admins','crew-admins']},
    {host:'127.0.0.1:8080'},{host:'crew.localhost'},{host:'evil.localhost:8080'},
  ]
  for (const headers of refused) {
    for (const path of reads) assert.equal((await call(path,{headers})).status,403,JSON.stringify([path,headers]))
    for (const path of writes) assert.equal((await call(path,{method:'POST',headers})).status,403,JSON.stringify([path,headers]))
  }
  for (const wrong of [undefined,'http://127.0.0.1:8080','https://' + host,origin + '/','null',[origin,origin]]) {
    for (const path of writes)
      assert.equal((await call(path,{method:'POST',headers:{origin:wrong,...json}})).status,403,JSON.stringify([path,wrong]))
  }
})

test('an administrator loads the page, reads events and performs permitted writes',{skip},async t => {
  const {state,call} = await single(t)
  await writeFile(join(state,'live.log'),new Date().toISOString() + '  demo  developer  say  MODEL sonnet MESSAGE fixture\n')
  const page = await call('/',{headers:navigate})
  assert.equal(page.status,200)
  assert.match(page.text,/<title>Crew/)
  const events = await call('/events',{headers:{'sec-fetch-site':'same-origin'}})
  assert.equal(events.status,200)
  assert.equal(events.json().events[0].session,'demo')
  assert.equal((await call('/catalog')).status,200)
  assert.equal((await call('/human-actions',{headers:{origin,'x-crew-request':'human-actions',...fetched}})).status,200)
  const status = await call('/task-status',{method:'POST',body:{session:'demo',status:'review'},
    headers:{...json,...fetched,'x-crew-request':'project-session'}})
  assert.equal(status.status,200,status.text)
  const inspected = await call('/task-inspection/delivery?task=demo',{method:'POST',headers:{'x-crew-request':'task-inspection',...fetched}})
  assert.equal(inspected.status,200,inspected.text)
  // The same-origin and request-marker checks stay in force.
  assert.equal((await call('/events',{headers:{'sec-fetch-site':'cross-site'}})).status,403)
  assert.equal((await call('/task-status',{method:'POST',body:{session:'demo',status:'review'},headers:json})).status,403)
})

// Browsers on a plain HTTP domain other than localhost send no Sec-Fetch-* headers and have no crypto.randomUUID.
test('without fetch metadata or a secure context, the page, reads and permitted writes work; inspection and decisions do not',{skip},async t => {
  const {workspace,state,call} = await single(t,{CREW_UI_APPROVALS:'1'})
  await writeFile(join(state,'live.log'),new Date().toISOString() + '  demo  developer  say  MODEL sonnet MESSAGE fixture\n')
  await chmod(join(state,'live.log'),0o600)
  const page = await call('/',{headers:{accept:'text/html'}})
  assert.equal(page.status,200)
  assert.equal(page.headers['set-cookie'],undefined)
  assert.equal((await call('/events')).status,200)
  assert.equal((await call('/catalog')).status,200)
  assert.equal((await call('/task-status',{method:'POST',body:{session:'demo',status:'review'},
    headers:{...json,'x-crew-request':'project-session'}})).status,200)

  // The page's own submit handler, in a browser that has crypto.getRandomValues but not randomUUID.
  const script = page.text.slice(page.text.indexOf('supervisorForm.onsubmit'),page.text.indexOf('const number = new Intl'))
  const sent = [], supervisorForm = {}, question = {draft:'Is it ready?',revision:0,retries:new Map()}
  runInNewContext(script,{supervisorForm,questionTicket:'demo',questionsByTicket:new Map([['demo',question]]),
    supervisorDraft:{value:question.draft},renderQuestions() {},crypto:{getRandomValues:array => crypto.getRandomValues(array)},
    requestQuestions:async (path,{method,headers,body}) => {
      const response = await call('/' + path,{method,body:JSON.parse(body),
        headers:{'content-type':headers['Content-Type'],'x-crew-request':headers['X-Crew-Request']}})
      sent.push(response)
      if (response.status !== 200) throw Error(response.text)
      return response.json().questions
    }})
  await supervisorForm.onsubmit({preventDefault() {}})
  assert.equal(question.sendError,'')
  assert.equal(sent[0]?.status,200)
  assert.equal((await call('/questions?ticket=demo')).json().questions[0].text,'Is it ready?')

  await manualAction({workspace,state})
  assert.equal((await call('/human-actions',{headers:{'x-crew-request':'human-actions'}})).status,403)
  assert.equal((await call('/task-inspection/delivery?task=demo',{method:'POST',headers:{'x-crew-request':'task-inspection'}})).status,403)
})

test('other projects cannot be added or opened in hosted mode',{skip},async t => {
  const p = await project(t)
  const other = join(p.workspace,'other')
  await mkdir(join(other,'.crew'),{recursive:true})
  await writeFile(join(other,'.crew','live.log'),'')
  await writeFile(join(p.state,'global-projects.json'),JSON.stringify([other]),{mode:0o600})
  hostedEnv(p.socket)
  p.servers.push(await startGlobalUi(p.workspace,{dev:true,mode:'--claude'}))
  const call = caller(p.socket)
  const own = '/projects/' + sha(p.workspace).slice(0,16) + '/'
  assert.equal((await call('/')).headers.location,own)
  const page = await call(own,{headers:navigate})
  assert.equal(page.status,200)
  assert.doesNotMatch(page.text,/id="crew-add-project"|class="project-picker"/)
  assert.equal((await call('/projects/' + sha(other).slice(0,16) + '/')).status,404)
  const added = await call('/projects',{method:'POST',body:{path:other},headers:{...json,'x-crew-request':'add-project'}})
  assert.equal(added.status,403)
})

async function manualAction({workspace,state}) {
  return proposeHumanAction({workspace,state,createdBy:{session:'demo',role:'developer'},args:{task:'demo',title:'Action',
    why:'Verify a fixture.',kind:'manual',payload:{instructions:'Read the fixture.'},expectedProof:'Seen.',expiresAt:'2030-01-01T00:00:00Z'}})
}
const human = (cookie,user) => ({origin,'x-crew-request':'human-actions',...json,...fetched,cookie,
  ...(user ? {'remote-user':user} : {})})

test('browser approvals are off by default: nothing can be decided from the browser',{skip},async t => {
  const {workspace,state,call} = await single(t)
  const {id} = await manualAction({workspace,state})
  const page = await call('/',{headers:navigate})
  assert.equal(page.headers['set-cookie'],undefined)
  const list = (await call('/human-actions',{headers:human('a=b')})).json()
  assert.equal(list.decisionAvailable,false)
  for (const [path,body,marker] of [
    ['/human-actions/review',{id,decision:'run',revision:list.revision},'human-actions'],
    ['/human-actions/decide',{id,decision:'run',token:'a'.repeat(43)},'human-actions'],
    ['/flow-approval',{task:'demo',requestId:randomUUID(),attemptId:randomUUID(),decision:'authorize'},'approval'],
    ['/board-decision',{revision:'a'.repeat(64),ids:['PVTI_fixture'],decision:'approve'},'approval'],
  ]) {
    const response = await call(path,{method:'POST',body,headers:{...json,...fetched,'x-crew-request':marker}})
    assert.equal(response.status,403,path)
    assert.match(response.json().error,/desactivadas/,path)
  }
  assert.equal((await getHumanAction({workspace,state,id})).status,'proposed')
})

test('an enabled decision records the person and refuses another person and a replay',{skip},async t => {
  const {workspace,state,call} = await single(t,{CREW_UI_APPROVALS:'1'})
  const {id} = await manualAction({workspace,state})
  const user = 'biz|sub-' + 'a'.repeat(100)
  const page = await call('/',{headers:{...navigate,'remote-user':user}})
  const set = page.headers['set-cookie'][0]
  assert.match(set,/; Path=\/; HttpOnly; SameSite=Strict$/)
  const cookie = set.split(';')[0]
  const list = who => call('/human-actions',{headers:human(cookie,who)})
  assert.equal((await list('bob')).json().decisionAvailable,false)
  const mine = (await list(user)).json()
  assert.equal(mine.decisionAvailable,true)
  const body = {id,decision:'reject',revision:mine.revision}
  assert.equal((await call('/human-actions/review',{method:'POST',body,headers:human(cookie,'bob')})).status,403)
  const reviewed = await call('/human-actions/review',{method:'POST',body,headers:human(cookie,user)})
  assert.equal(reviewed.status,200,reviewed.text)
  const decision = {id,decision:'reject',token:reviewed.json().token,note:'No.'}
  assert.equal((await call('/human-actions/decide',{method:'POST',body:decision,headers:human(cookie,'bob')})).status,403)
  const bobCookie = (await call('/',{headers:{...navigate,'remote-user':'bob'}})).headers['set-cookie'][0].split(';')[0]
  assert.equal((await call('/human-actions/decide',{method:'POST',body:decision,headers:human(bobCookie,'bob')})).status,409)
  const decided = await call('/human-actions/decide',{method:'POST',body:decision,headers:human(cookie,user)})
  assert.equal(decided.status,200,decided.text)
  assert.equal(decided.json().action.status,'rejected')
  assert.equal((await call('/human-actions/decide',{method:'POST',body:decision,headers:human(cookie,user)})).status,409)
  const stored = await getHumanAction({workspace,state,id})
  assert.deepEqual(stored.result.actor,{user,uid:null})
  const history = await call('/human-actions/decisions?task=demo',{headers:{'x-crew-request':'human-actions',...fetched}})
  assert.equal(history.json().decisions[0].actor.user,user)
})

test('an approved action records the person in every record and in its result',{skip},async t => {
  const {workspace,state,call} = await single(t,{CREW_UI_APPROVALS:'1'})
  const user = 'biz|sub-alice'
  const cookie = (await call('/',{headers:{...navigate,'remote-user':user}})).headers['set-cookie'][0].split(';')[0]
  const headers = human(cookie,user)
  const command = program => ({kind:'command',payload:{argv:[program],cwd:'.'}})
  for (const [name,args,status] of [
    ['manual',{kind:'manual',payload:{instructions:'Read the fixture.'}},'done'],
    ['command',command('true'),'done'],
    ['failed command',command('false'),'failed'],
  ]) {
    const {id} = await proposeHumanAction({workspace,state,createdBy:{session:'demo',role:'developer'},
      args:{task:'demo',title:name,why:'Verify a fixture.',expectedProof:'Seen.',expiresAt:'2030-01-01T00:00:00Z',...args}})
    const {revision} = (await call('/human-actions',{headers})).json()
    const reviewed = await call('/human-actions/review',{method:'POST',body:{id,decision:'run',revision},headers})
    assert.equal(reviewed.status,200,reviewed.text)
    const note = name === 'manual' ? {note:'Read.'} : {}
    const decided = await call('/human-actions/decide',{method:'POST',body:{id,decision:'run',token:reviewed.json().token,...note},headers})
    assert.equal(decided.status,202,decided.text)
    let stored = await getHumanAction({workspace,state,id})
    for (let attempt = 0; attempt < 500 && ['approved','running'].includes(stored.status); attempt++) {
      await new Promise(done => setTimeout(done,10))
      stored = await getHumanAction({workspace,state,id})
    }
    assert.equal(stored.status,status,name + ' ' + JSON.stringify(stored.result))
    const person = {user,uid:null}
    for (const file of ['decision','running','final']) {
      const record = JSON.parse(await readFile(join(state,'human-actions',id,file + '.json'),'utf8'))
      assert.deepEqual(record.actor,person,name + ' ' + file)
      if (file === 'final') assert.deepEqual(record.result.actor,person,name + ' result')
    }
    assert.deepEqual(stored.result.actor,person,name)
  }
})

test('an https origin marks the decision cookie Secure',{skip},async t => {
  const {call} = await single(t,{CREW_UI_APPROVALS:'1',CREW_UI_ORIGIN:'https://crew.example.test'})
  const page = await call('/',{headers:{...navigate,host:'crew.example.test'}})
  assert.match(page.headers['set-cookie'][0],/; HttpOnly; SameSite=Strict; Secure$/)
})

test('a flow approval needs this person’s session, records the person and cannot be replayed',{skip},async t => {
  const p = await project(t)
  const {workspace,state} = p
  for (const name of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_OBJECT_DIRECTORY']) delete process.env[name]
  Object.assign(process.env,{HOME:workspace,GIT_CONFIG_NOSYSTEM:'1'})
  const git = (...args) => execFileSync('git',args,{cwd:workspace,encoding:'utf8'}).trim()
  git('init','-q','-b','feature')
  git('remote','add','origin','https://github.com/example/demo.git')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','fixture')
  const commit = git('rev-parse','HEAD')
  await mkdir(join(state,'flows'),{recursive:true})
  await mkdir(join(state,'operator-chat'),{recursive:true})
  const put = (path,data) => writeFile(join(state,path),JSON.stringify(data))
  const policy = {strict:true,approvalActions:['push'],requireBoard:false,allowStandalone:true}
  const steps = [{status:'review',agent:'reviewer'}]
  const task = 'sample-1', requestId = randomUUID(), attemptId = randomUUID(), at = new Date().toISOString()
  await put('workflow.json',{flowPolicy:policy})
  await put('operator-chat/task-status.json',{version:1,tasks:{[task]:'review'}})
  await writeFile(join(state,'agents/reviewer.md'),'# Fixture')
  await put('flows.json',{delivery:{steps,after:[]}})
  await writeFile(join(state,'live.log'),at + '  ' + task + '  reviewer  say  MODEL sonnet MESSAGE fixture\n')
  const approval = {action:'push',target:'example/demo:feature',summary:'Verify',risk:'External change',commit,requestId,attemptId,at}
  await put('flows/' + task + '.json',{task,flow:'delivery',steps,after:[],version:templateVersion(steps,[]),policy,step:1,session:task,
    model:'sonnet',prompt:'Fixture only',sessionId:randomUUID(),jobId:attemptId,status:'approval',approval,
    createdAt:at,updatedAt:at,timeline:[{at,event:'approval-requested',session:task,step:1,agent:'reviewer',jobId:attemptId}]})
  hostedEnv(p.socket,{CREW_UI_APPROVALS:'1'})
  p.servers.push(await startGlobalUi(workspace,{dev:true,mode:'--claude'}))
  const call = caller(p.socket)
  const route = '/projects/' + sha(workspace).slice(0,16) + '/'
  const set = (await call(route,{headers:navigate})).headers['set-cookie'][0]
  assert.match(set,new RegExp('; Path=' + route + '; HttpOnly'))
  const cookie = set.split(';')[0]
  const send = headers => call(route + 'flow-approval',{method:'POST',body:{task,requestId,attemptId,decision:'authorize',comment:'ok'},
    headers:{...json,...fetched,'x-crew-request':'approval',...headers}})
  assert.equal((await send({})).status,403)
  assert.equal((await send({cookie,'remote-user':'bob'})).status,403)
  assert.equal((await send({cookie,'x-crew-agent':'reviewer'})).status,403)
  const approved = await send({cookie})
  assert.equal(approved.status,200,approved.text)
  assert.equal((await send({cookie})).status,409)
  const [entry] = JSON.parse(await readFile(join(state,'approvals',task + '.json'),'utf8'))
  assert.equal(entry.person,'alice')
  assert.equal(entry.by,'local-ui')
})

test('a board decision records the person',{skip},async t => {
  const p = await project(t)
  const {workspace,state} = p
  const bin = join(workspace,'bin')
  const fixtureFile = join(workspace,'github.json')
  await mkdir(bin)
  await writeFile(join(bin,'gh'),`#!${process.execPath}
process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(fixtureFile)},'utf8'))
`,{mode:0o700})
  const pageInfo = {hasNextPage:false,endCursor:null}, updatedAt = '2026-12-01T12:00:00Z'
  const row = {id:'PVTI_fixture',isArchived:false,updatedAt,linked:null,status:{__typename:'ProjectV2ItemFieldSingleSelectValue',name:'Open'},
    content:{__typename:'Issue',id:'I_fixture',state:'OPEN',number:1,title:'ETP-1 Open issue',url:'https://github.com/example/demo/issues/1',
      createdAt:updatedAt,body:'',repository:{nameWithOwner:'example/demo'},assignees:{pageInfo,nodes:[{login:'owner'}]},
      closedByPullRequestsReferences:{pageInfo,nodes:[]},comments:{nodes:[],pageInfo:{hasPreviousPage:false,startCursor:null}}}}
  await writeFile(fixtureFile,JSON.stringify({data:{repositoryOwner:{login:'example',projectV2:{id:'PVT_fixture',number:3,closed:false,
    statusDefinition:{__typename:'ProjectV2SingleSelectField'},items:{totalCount:1,pageInfo,nodes:[row]}}}}}))
  await writeFile(join(state,'board-monitor.json'),JSON.stringify({owner:'example',number:3,assignee:'owner',ticketPrefix:'ETP'}))
  process.env.PATH = bin + ':' + process.env.PATH
  hostedEnv(p.socket,{CREW_UI_APPROVALS:'1'})
  p.servers.push(await startUi(join(state,'live.log'),{mode:'--claude'}))
  const call = caller(p.socket)
  const cookie = (await call('/',{headers:navigate})).headers['set-cookie'][0].split(';')[0]
  const post = (path,body,marker,headers = {}) => call('/' + path,{method:'POST',body,
    headers:{...json,...fetched,'x-crew-request':marker,cookie,...headers}})
  const report = (await post('board-refresh',{},'project-session')).json()
  const decision = {revision:report.revision,ids:['PVTI_fixture'],decision:'reject'}
  assert.equal((await post('board-decision',decision,'approval',{'remote-user':'bob'})).status,403)
  const decided = await post('board-decision',decision,'approval')
  assert.equal(decided.status,200,decided.text)
  const text = await readFile(join(state,'board-state.md'),'utf8')
  assert.match(text,/Confirmation · Operator UI · [^\n]+ · alice/)
  const marker = /<!-- crew-board-decision ([\w-]+) -->/.exec(text)[1]
  assert.equal(JSON.parse(Buffer.from(marker,'base64url')).by,'alice')
})

test('identity headers sent over TCP change nothing',{skip},async t => {
  const p = await project(t)
  const {workspace,state} = p
  process.env.CREW_UI_PORT = '0'
  const server = await startUi(join(state,'live.log'),{mode:'--claude'})
  p.servers.push(server)
  await new Promise(done => server.listening ? done() : server.once('listening',done))
  const port = server.address().port
  const local = '127.0.0.1:' + port
  const call = (path,{method = 'GET',headers = {},body} = {}) => new Promise((resolve,reject) => {
    const req = httpRequest({host:'127.0.0.1',port,path,method,headers:{'remote-user':'mallory','remote-groups':'crew-admins',...headers}},res => {
      const chunks = []
      res.on('data',chunk => chunks.push(chunk))
      res.on('end',() => resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString('utf8')}))
    })
    req.on('error',reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
  assert.equal((await call('/',{headers:{host}})).status,403)
  const headers = {origin:'http://' + local,'x-crew-request':'human-actions',...json,...fetched}
  assert.equal((await call('/human-actions',{headers:{...headers,origin}})).status,403)
  const {id} = await manualAction({workspace,state})
  const page = await call('/',{headers:navigate})
  const set = page.headers['set-cookie'][0]
  assert.match(set,/; Path=\/human-actions; HttpOnly; SameSite=Strict$/)
  const cookie = set.split(';')[0]
  const list = JSON.parse((await call('/human-actions',{headers:{...headers,cookie}})).text)
  const reviewed = await call('/human-actions/review',{method:'POST',body:{id,decision:'reject',revision:list.revision},headers:{...headers,cookie}})
  const decided = await call('/human-actions/decide',{method:'POST',headers:{...headers,cookie},
    body:{id,decision:'reject',token:JSON.parse(reviewed.text).token}})
  assert.equal(decided.status,200,decided.text)
  assert.equal((await getHumanAction({workspace,state,id})).result.actor.user,userInfo().username.slice(0,64))
})
