import assert from 'node:assert/strict'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import fsPromises,{appendFile,chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises'
import {syncBuiltinESMExports} from 'node:module'
import {request as httpRequest} from 'node:http'
import {connect,createServer as createSocketServer} from 'node:net'
import {once} from 'node:events'
import {tmpdir,userInfo} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {waitForLaunchCleanup} from '../tests/fixtures/launch-drain.mjs'
import {flowViews,requireDecidableDesigns,saveFlow,templateVersion} from './flows.mjs'
import {markersPresent} from './human-action-guard.mjs'
import {getHumanAction,proposeHumanAction} from './human-actions.mjs'
import {hostedConfig,listenHosted,safeSocketParent} from './request-boundary.mjs'
import {startGlobalUi,startUi} from './server.mjs'

const skip = process.platform === 'win32'
// The fixtures replace HOME, which version-manager shims such as the one for caddy depend on.
const ownerEnv = {...process.env}
const host = 'crew.localhost:8080'
const origin = 'http://' + host
const hostedKeys = ['CREW_UI_SOCKET','CREW_UI_ORIGIN','CREW_UI_ADMIN_GROUP','CREW_UI_ADMIN_USERS','CREW_UI_APPROVALS']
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

const hostedEnv = (socket,extra = {}) => {
  Object.assign(process.env,{CREW_UI_SOCKET:socket,CREW_UI_ORIGIN:origin,CREW_UI_ADMIN_GROUP:'crew-admins'})
  // An undefined setting is left unset, not stored as the text "undefined".
  for (const [key,value] of Object.entries(extra)) if (value === undefined) delete process.env[key]; else process.env[key] = value
}

/** Requests as the gateway forwards them. An undefined header is not sent; an array is sent repeated. */
function caller(socketPath, defaults = {}) {
  return (path,{method = 'GET',headers = {},body} = {}) => new Promise((resolve,reject) => {
    const sent = {host,'remote-user':'alice','remote-groups':'org,crew-admins','x-forwarded-for':'127.0.0.1',
      'x-forwarded-host':host,'x-forwarded-proto':'http',...(method === 'GET' ? {} : {origin}),...defaults,...headers}
    for (const key of Object.keys(sent)) if (sent[key] === undefined) delete sent[key]
    send({socketPath,path,method,headers:sent},body).then(resolve,reject)
  })
}

const send = (options,body) => new Promise((resolve,reject) => {
  const req = httpRequest(options,res => {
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
  assert.deepEqual(hostedConfig(base),{socket:'/run/crew/ui.sock',origin,host,adminGroup:'crew-admins',adminUsers:[],approvals:false})
  assert.equal(hostedConfig({...base,CREW_UI_APPROVALS:'1'}).approvals,true)
  assert.equal(hostedConfig({...base,CREW_UI_APPROVALS:'0'}).approvals,false)
  for (const env of [
    {CREW_UI_SOCKET:base.CREW_UI_SOCKET},{CREW_UI_ORIGIN:origin},{...base,CREW_UI_SOCKET:''},{...base,CREW_UI_SOCKET:'ui.sock'},
    {...base,CREW_UI_PORT:'0'},{...base,CREW_UI_PORT:''},{...base,CREW_UI_ADMIN_GROUP:undefined},{...base,CREW_UI_ADMIN_GROUP:''},
    {...base,CREW_UI_ADMIN_GROUP:'a,b'},{...base,CREW_UI_APPROVALS:'yes'},
  ]) assert.throws(() => hostedConfig(env),JSON.stringify(env))
})

test('only an origin that browsers treat as a secure context is accepted',() => {
  const base = {CREW_UI_SOCKET:'/run/crew/ui.sock',CREW_UI_ADMIN_GROUP:'crew-admins'}
  for (const value of ['https://crew.example.test','https://crew.example.test:8443','https://192.0.2.1','https://localhost',
    'http://localhost','http://localhost:8080','http://crew.localhost','http://a.crew.localhost:8080'])
    assert.equal(hostedConfig({...base,CREW_UI_ORIGIN:value}).origin,value)
  for (const value of ['http://crew.example.test','http://localhost.evil.test','http://evil-localhost','http://crewlocalhost',
    'http://crew.localhost.','http://.localhost','http://127.0.0.1','http://127.0.0.1:8080','http://[::1]:8080','http://0.0.0.0',
    'crew.localhost',origin + '/',origin + '/crew',origin + '?a=1','https://crew.example.test/','ftp://crew.localhost',
    'ws://crew.localhost','http://crew.localhost:80','https://crew.example.test:443','HTTP://CREW.localhost',
    'http://Crew.localhost','HTTPS://crew.example.test','null','',undefined])
    assert.throws(() => hostedConfig({...base,CREW_UI_ORIGIN:value}),error => {
      assert.ok(error.message.includes(JSON.stringify(value) ?? 'undefined'),error.message)
      assert.match(error.message,/https:\/\/.*http:\/\/.*localhost/)
      return true
    },String(value))
  // Credentials are refused, and the message names the origin without repeating them.
  for (const value of ['http://owner:hunter2@crew.localhost','https://owner:hunter2@crew.example.test','http://hunter2@crew.localhost'])
    assert.throws(() => hostedConfig({...base,CREW_UI_ORIGIN:value}),
      error => !error.message.includes('hunter2') && /crew\.(localhost|example)/.test(error.message),value)
})

test('every partial hosted configuration refuses to start',() => {
  const all = {CREW_UI_SOCKET:'/run/crew/ui.sock',CREW_UI_ORIGIN:origin,CREW_UI_ADMIN_GROUP:'crew-admins',
    CREW_UI_ADMIN_USERS:'alice',CREW_UI_APPROVALS:'0'}
  const names = Object.keys(all)
  for (let mask = 1; mask < 1 << names.length; mask++) {
    const env = Object.fromEntries(names.filter((_,index) => mask & 1 << index).map(name => [name,all[name]]))
    if (env.CREW_UI_SOCKET && env.CREW_UI_ORIGIN && (env.CREW_UI_ADMIN_GROUP || env.CREW_UI_ADMIN_USERS))
      assert.ok(hostedConfig(env),JSON.stringify(env))
    else assert.throws(() => hostedConfig(env),JSON.stringify(env))
  }
  for (const name of names) assert.throws(() => hostedConfig({[name]:''}),name)
})

test('administrators are named by user, by group or both',() => {
  const base = {CREW_UI_SOCKET:'/run/crew/ui.sock',CREW_UI_ORIGIN:origin}
  assert.deepEqual(hostedConfig({...base,CREW_UI_ADMIN_USERS:'alice'}).adminUsers,['alice'])
  assert.equal(hostedConfig({...base,CREW_UI_ADMIN_USERS:'alice'}).adminGroup,undefined)
  assert.deepEqual(hostedConfig({...base,CREW_UI_ADMIN_USERS:'alice,biz|sub-1,Alice',CREW_UI_ADMIN_GROUP:'admins'}).adminUsers,
    ['alice','biz|sub-1','Alice'])
  for (const users of ['',',','alice,',',alice','alice,,bob','alice,alice','*','al*','alice,?','alice, bob',' alice','a'.repeat(255),'jos\u00e9'])
    for (const extra of [{},{CREW_UI_ADMIN_GROUP:'admins'}])
      assert.throws(() => hostedConfig({...base,...extra,CREW_UI_ADMIN_USERS:users}),/CREW_UI_ADMIN_USERS/,JSON.stringify(users))
  assert.throws(() => hostedConfig({...base,CREW_UI_ADMIN_USERS:'alice',CREW_UI_ADMIN_GROUP:''}),/CREW_UI_ADMIN_GROUP/)
  assert.throws(() => hostedConfig(base),/CREW_UI_ADMIN_USERS.*CREW_UI_ADMIN_GROUP/)
})

test('a listed user is admitted with or without groups, and others still need the group',{skip},async t => {
  for (const [name,env,admitted,refused] of [
    ['users only',{CREW_UI_ADMIN_USERS:'alice,carol',CREW_UI_ADMIN_GROUP:undefined},
      [{'remote-groups':undefined},{'remote-groups':'org'},{'remote-user':'carol','remote-groups':undefined}],
      [{'remote-user':'bob'},{'remote-user':'Alice'},{'remote-user':'alic'},{'remote-user':'alice,carol'},{'remote-user':undefined},
        {'remote-user':['alice','alice']},{'remote-groups':['org','org']}]],
    ['users and group',{CREW_UI_ADMIN_USERS:'carol'},
      [{'remote-user':'carol','remote-groups':undefined},{'remote-user':'bob'}],
      [{'remote-user':'bob','remote-groups':undefined},{'remote-user':'bob','remote-groups':'org'},
        {'remote-user':'carol','remote-groups':['crew-admins','crew-admins']}]],
  ]) await t.test(name,async t => {
    const p = await project(t)
    hostedEnv(p.socket,env)
    p.servers.push(await startUi(join(p.state,'live.log'),{mode:'--claude'}))
    const call = caller(p.socket)
    assert.equal(process.env.CREW_UI_ADMIN_USERS,undefined)
    for (const headers of admitted) assert.equal((await call('/events',{headers})).status,200,JSON.stringify(headers))
    for (const headers of refused) assert.equal((await call('/events',{headers})).status,403,JSON.stringify(headers))
    // The diagram library of a plan is a read like any other.
    assert.equal((await call('/vendor/mermaid.min.js',{headers:admitted[0]})).status,200)
    assert.equal((await call('/vendor/mermaid.min.js',{headers:refused[0]})).status,403)
  })
})

// The processes that start a design outside the server never see its settings: they read what it recorded.
test('a hosted server records for the project whether it takes browser decisions',{skip},async t => {
  const closed = await single(t,{CREW_UI_APPROVALS:'0'})
  await assert.rejects(requireDecidableDesigns(closed.state),/CREW_UI_APPROVALS=1/)
  await new Promise(done => closed.server.close(done))
  closed.servers.length = 0
  // It outlives the server: until one that takes decisions starts, nobody could decide a design.
  await assert.rejects(requireDecidableDesigns(closed.state),/CREW_UI_APPROVALS=1/)
  hostedEnv(closed.socket,{CREW_UI_APPROVALS:'1'})
  closed.servers.push(await startUi(join(closed.state,'live.log'),{mode:'--claude'}))
  await requireDecidableDesigns(closed.state)
})

test('a server closed as soon as it listens leaves nothing of its start to fail',async t => {
  const p = await project(t)
  process.env.CREW_UI_PORT = '0'
  const server = await startUi(join(p.state,'live.log'),{mode:'--claude'})
  await once(server,'listening')
  await new Promise(done => server.close(done))
  // An unhandled failure of the rest of the start would fail this test.
  await new Promise(done => setTimeout(done,200))
})

test('a project added while the server is still starting gets one scheduler',async t => {
  const p = await project(t)
  const other = join(p.workspace,'other')
  await mkdir(join(other,'.crew'),{recursive:true})
  const free = createSocketServer()
  await new Promise(done => free.listen(0,'127.0.0.1',done))
  const {port} = free.address()
  await new Promise(done => free.close(done))
  Object.assign(process.env,{CREW_UI_PORT:String(port), CREW_SCHEDULER:'1'})

  // Each project's record of browser decisions waits to be let through, so two calls are certainly inside together.
  const held = [], remove = fsPromises.rm
  t.mock.method(fsPromises,'rm',(path,options) => String(path).endsWith('browser-decisions-off.json')
    ? new Promise(done => held.push({path:String(path), done})).then(() => remove(path,options))
    : remove(path,options))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const waiting = async count => {
    for (const deadline = Date.now() + 10000; held.length < count && Date.now() < deadline;)
      await new Promise(done => setTimeout(done,10))
    assert.equal(held.length,count)
  }
  let schedulers = 0
  const every = globalThis.setInterval
  t.mock.method(globalThis,'setInterval',(work,ms,...rest) => {
    if (ms === 5000 && work.name === 'tick') schedulers++
    return every(work,ms,...rest)
  })

  const starting = startGlobalUi(p.workspace,{mode:'--claude'})
  await waiting(1)
  const local = '127.0.0.1:'+port
  const added = send({port,host:'127.0.0.1',path:'/projects',method:'POST',headers:{host:local, origin:'http://'+local,
    'x-crew-request':'add-project', 'content-type':'application/json'}},{path:other})
  await waiting(2)
  held[0].done()
  // The start reaches the added project while the request that added it is still on it.
  await waiting(3)
  held[1].done(); held[2].done()
  p.servers.push(await starting)
  assert.equal((await added).status,200)
  assert.equal(schedulers,2)
})

test('the socket is private, replaces only its own stale file and refuses unsafe places',{skip},async t => {
  const {workspace} = await project(t)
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

/** A socket file that a killed process of this user left behind. */
function leaveStaleSocket(path) {
  assert.throws(() => execFileSync(process.execPath,['-e',
    'process.umask(0o177);require("net").createServer().listen(process.argv[1],()=>process.kill(process.pid,"SIGKILL"))',path],{stdio:'ignore'}))
}

test('a stale socket is replaced, and a file or an unsafe parent is left alone',{skip},async t => {
  const {workspace} = await project(t)
  const listen = async path => {
    const server = createSocketServer()
    await listenHosted(server,{socket:path})
    await new Promise(done => server.close(done))
  }
  const path = join(workspace,'ui.sock')
  leaveStaleSocket(path)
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
  // A sticky directory is shared safely only when root owns it, and a link of this user can be repointed.
  await chmod(open,0o1777)
  assert.equal((await stat(open)).mode & 0o1000,0o1000)
  await assert.rejects(listen(join(open,'ui.sock')),/parent/)
  await symlink(workspace,join(workspace,'alias'))
  await assert.rejects(listen(join(workspace,'alias','other.sock')),/parent/)
  await symlink('/tmp',join(workspace,'tmp-alias'))
  await assert.rejects(listen(join(workspace,'tmp-alias','crew-test.sock')),/parent/)
  await assert.rejects(listen(join(workspace,'missing','ui.sock')),/parent/)
  await assert.rejects(listen(join(workspace,'x'.repeat(120))),/too long/)
})

test('the socket may sit directly in /tmp, the sticky directory of root',{skip},async t => {
  const path = '/tmp/crew-test-' + randomUUID() + '.sock'
  t.after(() => rm(path,{force:true}))
  leaveStaleSocket(path)
  const server = createSocketServer()
  await listenHosted(server,{socket:path})
  const found = await lstat(path)
  assert.equal(found.isSocket(),true)
  assert.equal(found.mode & 0o777,0o600)
  await assert.rejects(listenHosted(createSocketServer(),{socket:path}),/in use/)
  await new Promise(done => server.close(done))
  await assert.rejects(lstat(path),{code:'ENOENT'})
  await writeFile(path,'keep',{mode:0o600})
  await assert.rejects(listenHosted(createSocketServer(),{socket:path}),/socket/)
  assert.equal(await readFile(path,'utf8'),'keep')
})

// Owners other than this user need root to create, so the rule is checked on the metadata it reads.
test('only a private directory of this user or a sticky directory of root may hold the socket',() => {
  const entry = (kind,uid,mode) => ({uid,mode,isDirectory:() => kind === 'directory',isSymbolicLink:() => kind === 'link'})
  const dir = (uid,mode) => entry('directory',uid,mode), link = uid => entry('link',uid,0o755)
  const safe = (found,target) => safeSocketParent(found,target,501)
  for (const [name,found,target = found] of [
    ['own private',dir(501,0o700)],['own readable',dir(501,0o755)],['sticky root',dir(0,0o1777)],
    ['root link to sticky root',link(0),dir(0,0o1777)],
  ]) assert.equal(safe(found,target),true,name)
  for (const [name,found,target = found] of [
    ['world-writable without the sticky bit',dir(0,0o777)],['root directory without the sticky bit',dir(0,0o755)],
    ['own directory others can write',dir(501,0o770)],['own sticky world-writable directory',dir(501,0o1777)],
    ['another user',dir(502,0o700)],['sticky directory of another user',dir(502,0o1777)],
    ['own link to a sticky root directory',link(501),dir(0,0o1777)],['link of another user',link(502),dir(0,0o1777)],
    ['root link to a private directory',link(0),dir(501,0o700)],['root link to a plain root directory',link(0),dir(0,0o755)],
    ['not a directory',entry('file',0,0o1777)],['missing',null],
  ]) assert.equal(safe(found,target),false,name)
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
  const reads = ['/',route,route + 'events',route + 'catalog',route + 'board-report',route + 'costs',route + 'human-actions',
    route + 'operator-updates',route + 'operator-chat','/unknown']
  const writes = ['/projects',...['human-actions/decide','human-actions/review','human-actions/terminal','flow-approval','flow-factory',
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
    ['/flow-factory',{task:'demo',attemptId:randomUUID(),id:'demo',digest:'a'.repeat(64),decision:'approve'},'approval'],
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
    ['command',command('true'),'done'],
    ['failed command',command('false'),'failed'],
  ]) {
    const {id} = await proposeHumanAction({workspace,state,createdBy:{session:'demo',role:'developer'},
      args:{task:'demo',title:name,why:'Verify a fixture.',expectedProof:'Seen.',expiresAt:'2030-01-01T00:00:00Z',...args}})
    const {revision} = (await call('/human-actions',{headers})).json()
    const reviewed = await call('/human-actions/review',{method:'POST',body:{id,decision:'run',revision},headers})
    assert.equal(reviewed.status,200,reviewed.text)
    const decided = await call('/human-actions/decide',{method:'POST',body:{id,decision:'run',token:reviewed.json().token},headers})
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

/** A git project with one flow waiting for a person's approval. */
async function approvalFixture({workspace,state}) {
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
  return {task,requestId,attemptId}
}

test('a flow approval needs this person’s session, records the person and cannot be replayed',{skip},async t => {
  const p = await project(t)
  const {workspace,state} = p
  const {task,requestId,attemptId} = await approvalFixture(p)
  hostedEnv(p.socket,{CREW_UI_APPROVALS:'1'})
  p.servers.push(await startGlobalUi(workspace,{dev:true,mode:'--claude'}))
  const call = caller(p.socket)
  const route = '/projects/' + sha(workspace).slice(0,16) + '/'
  const set = (await call(route,{headers:navigate})).headers['set-cookie'][0]
  assert.match(set,new RegExp('; Path=' + route + '; HttpOnly'))
  const cookie = set.split(';')[0]
  const approve = headers => call(route + 'flow-approval',{method:'POST',body:{task,requestId,attemptId,decision:'authorize',comment:'ok'},
    headers:{...json,...fetched,'x-crew-request':'approval',...headers}})
  assert.equal((await approve({})).status,403)
  assert.equal((await approve({cookie,'remote-user':'bob'})).status,403)
  assert.equal((await approve({cookie,'x-crew-agent':'reviewer'})).status,403)
  assert.equal((await approve({cookie,'x-forwarded-user':'alice'})).status,403)
  assert.equal((await approve({cookie,forwarded:'for=127.0.0.1'})).status,403)
  const approved = await approve({cookie})
  assert.equal(approved.status,200,approved.text)
  assert.equal((await approve({cookie})).status,409)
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

// A version-manager shim with no caddy selected counts as absent too.
const noCaddy = spawnSync('caddy',['version'],{env:ownerEnv}).status !== 0

/** The real gateway with its default X-Forwarded-* headers, signing every request in as one user. */
async function gateway({workspace,socket,servers}) {
  const probe = createSocketServer()
  await new Promise(done => probe.listen(0,'127.0.0.1',done))
  const {port} = probe.address()
  await new Promise(done => probe.close(done))
  const config = join(workspace,'Caddyfile')
  await writeFile(config,`{
  admin off
  auto_https off
  persist_config off
  storage file_system ${JSON.stringify(join(workspace,'caddy'))}
}
http://crew.localhost:${port} {
  bind 127.0.0.1
  reverse_proxy ${JSON.stringify('unix/' + socket)} {
    header_up Remote-User alice
    header_up -Remote-Groups
  }
}
`)
  const start = async () => {
    const child = spawn('caddy',['run','--config',config,'--adapter','caddyfile'],{env:ownerEnv,stdio:['ignore','ignore','pipe']})
    let log = '', exited = false
    child.stderr.on('data',chunk => { log += chunk })
    const exit = new Promise(done => child.once('close',() => { exited = true; done() }))
    // First in line: the proxy stops before the server behind it closes and the workspace goes.
    servers.unshift({drain:async () => { child.kill(); await exit }})
    for (let attempt = 0; attempt < 200 && !exited; attempt++) {
      if (await new Promise(done => {
        const client = connect(port,'127.0.0.1')
        client.once('connect',() => { client.destroy(); done(true) })
        client.once('error',() => done(false))
      })) return
      await new Promise(done => setTimeout(done,50))
    }
    throw Error('Caddy did not start: ' + log)
  }
  return {port,start}
}

test('a real Caddy in front of the socket serves the page, reads, events, writes and enabled decisions',
  {skip:skip || (noCaddy && 'caddy is not available')},async t => {
    const p = await project(t)
    const {workspace,state,socket} = p
    const {task,requestId,attemptId} = await approvalFixture(p)
    // A flow owns its task's status, so the permitted write uses a second, ordinary session.
    await appendFile(join(state,'live.log'),new Date().toISOString() + '  demo  developer  say  MODEL sonnet MESSAGE fixture\n')
    const {port,start} = await gateway(p)
    const publicHost = 'crew.localhost:' + port, publicOrigin = 'http://' + publicHost
    hostedEnv(socket,{CREW_UI_ORIGIN:publicOrigin,CREW_UI_ADMIN_USERS:'alice',CREW_UI_ADMIN_GROUP:undefined,CREW_UI_APPROVALS:'1'})
    p.servers.push(await startGlobalUi(workspace,{dev:true,mode:'--claude'}))
    await start()
    // The browser sends no identity or forwarding header of its own: Caddy adds them.
    const call = (path,{method = 'GET',headers = {},body} = {}) => send({host:'127.0.0.1',port,path,method,
      headers:{host:publicHost,...(method === 'GET' ? {} : {origin:publicOrigin}),...headers}},body)
    const route = '/projects/' + sha(workspace).slice(0,16) + '/'
    const page = await call(route,{headers:navigate})
    assert.equal(page.status,200,page.text)
    assert.match(page.text,/<title>Crew/)
    const cookie = page.headers['set-cookie'][0].split(';')[0]
    assert.equal((await call(route + 'catalog')).status,200)
    const events = await call(route + 'events',{headers:{'sec-fetch-site':'same-origin'}})
    assert.equal(events.status,200)
    assert.deepEqual(events.json().events.map(event => event.session).sort(),['demo',task])
    const written = await call(route + 'task-status',{method:'POST',body:{session:'demo',status:'review'},
      headers:{...json,...fetched,'x-crew-request':'project-session'}})
    assert.equal(written.status,200,written.text)
    const approved = await call(route + 'flow-approval',{method:'POST',body:{task,requestId,attemptId,decision:'authorize',comment:'ok'},
      headers:{...json,...fetched,'x-crew-request':'approval',cookie}})
    assert.equal(approved.status,200,approved.text)
    const [entry] = JSON.parse(await readFile(join(state,'approvals',task + '.json'),'utf8'))
    assert.equal(entry.person,'alice')
    const {id} = await manualAction({workspace,state})
    const headers = {...json,...fetched,'x-crew-request':'human-actions',origin:publicOrigin,cookie}
    const list = (await call(route + 'human-actions',{headers})).json()
    assert.equal(list.decisionAvailable,true)
    const reviewed = await call(route + 'human-actions/review',{method:'POST',body:{id,decision:'reject',revision:list.revision},headers})
    assert.equal(reviewed.status,200,reviewed.text)
    const decided = await call(route + 'human-actions/decide',{method:'POST',body:{id,decision:'reject',token:reviewed.json().token},headers})
    assert.equal(decided.status,200,decided.text)
    assert.deepEqual((await getHumanAction({workspace,state,id})).result.actor,{user:'alice',uid:null})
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
  const call = (path,{method = 'GET',headers = {},body} = {}) => send({host:'127.0.0.1',port,path,method,
    headers:{'remote-user':'mallory','remote-groups':'crew-admins',...headers}},body)
  assert.equal((await call('/',{headers:{host}})).status,403)
  const headers = {origin:'http://' + local,'x-crew-request':'human-actions',...json,...fetched}
  assert.equal((await call('/human-actions',{headers:{...headers,origin}})).status,403)
  const {id} = await manualAction({workspace,state})
  const page = await call('/',{headers:navigate})
  const set = page.headers['set-cookie'][0]
  assert.match(set,/; Path=\/human-actions; HttpOnly; SameSite=Strict$/)
  const cookie = set.split(';')[0]
  const list = (await call('/human-actions',{headers:{...headers,cookie}})).json()
  const reviewed = await call('/human-actions/review',{method:'POST',body:{id,decision:'reject',revision:list.revision},headers:{...headers,cookie}})
  const decided = await call('/human-actions/decide',{method:'POST',headers:{...headers,cookie},
    body:{id,decision:'reject',token:reviewed.json().token}})
  assert.equal(decided.status,200,decided.text)
  assert.equal((await getHumanAction({workspace,state,id})).result.actor.user,userInfo().username.slice(0,64))
})

test('a run reserved through crew mcp is started by the hosted server scheduler',{skip,timeout:90000},async t => {
  const p = await project(t)
  const {workspace,state} = p
  const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CREW_')))
  execFileSync(process.execPath,[cli,'init'],{cwd:workspace,env:cleanEnv,stdio:'pipe'})
  await saveFlow({workspace,state,flow:'delivery',mode:'create',after:[],steps:[{status:'dev',agent:'developer'}]})
  const engine = await mockDagu(t,state)
  // A stub worker that records its launch and stays alive until the gate appears.
  const fake = join(workspace,'claude-stub'), log = join(workspace,'claude.log'), gate = join(workspace,'gate')
  await writeFile(fake,`#!${process.execPath}
const fs = require('fs')
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({session:process.env.CREW_SESSION,agent:process.env.CREW_AGENT})+'\\n')
process.stdin.resume()
setInterval(() => { if (fs.existsSync(${JSON.stringify(gate)})) process.exit(0) },25)
`,{mode:0o755})
  // The mock stands in for an external Dagu, whose settings only the UI process has.
  const home = join(state,'scheduler','dagu')
  const {port,password} = JSON.parse(await readFile(join(home,'connection.json'),'utf8'))
  await rm(home,{recursive:true})
  Object.assign(process.env,{CREW_SCHEDULER:'1',CREW_CLAUDE_BIN:fake,
    CREW_DAGU_URL:'http://127.0.0.1:'+port,CREW_DAGU_USERNAME:'crew',CREW_DAGU_PASSWORD:password})
  hostedEnv(p.socket)
  p.servers.push(await startUi(join(state,'live.log'),{mode:'--claude'}))
  const client = spawn(process.execPath,[cli,'mcp','--state-root',workspace],{env:cleanEnv,stdio:['pipe','pipe','inherit']})
  try {
    const replies = createInterface({input:client.stdout})[Symbol.asyncIterator]()
    client.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'crew_start_flow',arguments:{flow:'delivery',task:'sample-1',prompt:'Do it'}}})+'\n')
    const {result} = JSON.parse((await replies.next()).value)
    assert.equal(result.isError,undefined,result.content[0].text)
    assert.equal(JSON.parse(result.content[0].text).status,'starting')

    // Nothing in this test advances the flow: only the server's own scheduler can.
    let launched = ''
    for (const deadline = Date.now() + 45000; !launched.includes('\n') && Date.now() < deadline;
      await new Promise(done => setTimeout(done,100))) launched = await readFile(log,'utf8').catch(() => '')
    assert.ok(launched,'the scheduler launched no worker')
    assert.deepEqual(JSON.parse(launched.split('\n')[0]),{session:'sample-1',agent:'developer'})
    assert.equal(engine.starts.length,1)
    const [view] = await flowViews(state)
    assert.notEqual(view.status,'starting')
    assert.equal(view.timeline[0].source,'outside-agent')
  } finally {
    client.kill('SIGKILL')
    await writeFile(gate,'')
    await waitForLaunchCleanup(state)
  }
})

test('the page learns why it cannot decide, and only a same-origin navigation mints the decision cookie',{skip},async t => {
  const off = await single(t)
  await manualAction(off)
  const refused = (await off.call('/human-actions',{headers:human('a=b')})).json()
  assert.deepEqual([refused.approvalsDisabled,refused.decisionAvailable],[true,false])

  const {call} = await single(t,{CREW_UI_APPROVALS:'1'})
  // A login redirect or a link from another subdomain mints nothing; the navigation the page's button makes does.
  for (const site of ['cross-site','same-site'])
    assert.equal((await call('/',{headers:{...navigate,'sec-fetch-site':site}})).headers['set-cookie'],undefined,site)
  const list = (await call('/human-actions',{headers:human('a=b')})).json()
  assert.deepEqual([list.approvalsDisabled,list.decisionAvailable],[false,false])
  const page = await call('/',{headers:{...navigate,'sec-fetch-site':'same-origin'}})
  const cookie = page.headers['set-cookie'][0].split(';')[0]
  assert.equal((await call('/human-actions',{headers:human(cookie)})).json().decisionAvailable,true)
  // The server does not serve a query on the page path: the button must never request one.
  assert.notEqual((await call('/?reload',{headers:{...navigate,'sec-fetch-site':'same-origin'}})).status,200)
})
