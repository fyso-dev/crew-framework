// The design routes of the page. The tracker is an in-memory origin, Dagu is the fixture and the scheduler is off: the
// only dispatch is the fake one in this file, so no test reaches Jira, GitHub or a model.
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {designMessage} from './design-messages.mjs'
import {advanceFlows, recordBrowserDecisions, startFlow} from './flows.mjs'
import {markersPresent} from './human-action-guard.mjs'
import {issueError} from './issue-origin.mjs'
import {archiveFlowLaunchRecord, readLaunchRecord, writeLaunchRecord} from './operator.mjs'
import {listJobs, runDue} from './scheduler.mjs'
import {newTask} from './new-task.mjs'
import {createAdapterRegistry} from './launch-adapters.mjs'
import {startGlobalUi} from './server.mjs'

// The Dagu fixture replaces the global fetch; the page's requests use the real one.
const web = globalThis.fetch
const task = 'ETP-7001'
const browser = 'Mozilla/5.0 (Macintosh) Chrome/140'
const designed = {extends:'design', stages:['design','dev','review'], after:[]}
const plan = '---\ntitle: Limit per company\ntype: Story\n---\n## Goal\n\nA limit per company.\n'
const offer = 'The plan is complete.\nCREW_PLAN_READY: {"summary":"Limit per company"}\nCREW_RESULT: WAIT_HUMAN\n'
const question = 'How many attempts are allowed?\nCREW_RESULT: WAIT_HUMAN\n'
const json = async path => JSON.parse(await readFile(path,'utf8'))

// What issue-origin.mjs offers, over a map. `control` breaks it.
function fakeOrigin(project = 'ETP') {
  const issues = new Map(), calls = {create:[], publish:0, read:0}
  const control = {}
  let next = 7001
  const get = key => {
    const item = issues.get(key)
    if (!item) throw issueError('not_found','The Jira issue or project was not found')
    return {key, url:'https://jira.example.test/browse/'+key, title:item.title, body:item.body, type:'Task', labels:[],
      parent:null, updated:'r1'}
  }
  return {issues, calls, control,
    async check() { if (control.check) throw control.check() },
    parse(input) {
      const key = String(input).trim()
      if (!key.startsWith(project+'-')) throw issueError('not_found','Not an issue of project '+project)
      return key
    },
    taskKey:key => key,
    isAsCreated:(body, text) => body === text,
    async read(key) { calls.read++; if (control.read) throw control.read(); return get(key) },
    async create(issue) {
      calls.create.push(issue)
      if (control.delay) await delay(control.delay)
      const key = project+'-'+next++
      issues.set(key,issue)
      if (control.lose) throw control.lose()
      return key
    },
    async publish(key) { calls.publish++; if (control.publish) throw control.publish(); return get(key) },
  }
}

// `hosted` serves on a private socket behind a login proxy, with its CREW_UI_APPROVALS value.
// `declared` leaves on record that an earlier server took no decisions.
async function fixture(t, {started = true, adapter, hosted, declared} = {}) {
  // A socket path has room for few characters.
  const workspace = await realpath(await mkdtemp(join(tmpdir(),hosted === undefined ? 'crew-design-http-' : 'cd-')))
  const state = join(workspace,'.crew')
  const previous = {...process.env}
  Object.assign(process.env,{CREW_UI_PORT:'0',CREW_SCHEDULER:'0',HOME:workspace, GIT_CONFIG_NOSYSTEM:'1',
    CLAUDE_CONFIG_DIR:join(workspace,'claude'), CODEX_HOME:join(workspace,'codex')})
  delete process.env.CREW_LAUNCH_ADAPTERS
  const publicHost = 'crew.localhost:8080'
  const socket = join(workspace,'ui.sock')
  if (hosted !== undefined) {
    // The real hosted server runs without agent markers, and listens only on its socket.
    for (const name of [...markersPresent(),'CREW_UI_PORT']) delete process.env[name]
    Object.assign(process.env,{CREW_UI_SOCKET:socket, CREW_UI_ORIGIN:'http://'+publicHost,
      CREW_UI_ADMIN_USERS:'alice,bob', CREW_UI_APPROVALS:hosted})
  }
  let server
  t.after(async () => {
    if (server) await server.drain()
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env,previous)
    await rm(workspace,{recursive:true,force:true})
  })
  for (const folder of ['agents','operator-chat']) await mkdir(join(state,folder),{recursive:true})
  for (const role of ['developer','reviewer','qa']) await writeFile(join(state,'agents',role+'.md'),'# Fixture')
  const dagu = await mockDagu(t,state)
  if (adapter) {
    const module = join(workspace,'adapter.mjs')
    await writeFile(module,adapter)
    process.env.CREW_LAUNCH_ADAPTERS = module
  }
  const config = join(state,'config.json')
  const current = await json(config).catch(() => ({}))
  await writeFile(config,JSON.stringify({...current, issues:{provider:'jira',project:'ETP'}}))
  await writeFile(join(state,'flows.json'),JSON.stringify({planned:designed}))
  const origin = fakeOrigin()
  const claudeRoot = join(workspace,'claude','projects')
  await mkdir(join(claudeRoot,'fixture'),{recursive:true})
  const issue = {key:task, url:'https://jira.example.test/browse/'+task, created:true,
    requirement:'.crew/design/'+task+'/requirement.md'}
  origin.issues.set(task,{title:'We need a limit', body:'We need a limit on attempts.'})

  // Real claims, verification, queue and receipts. Only the provider boundary is replaced.
  const tick = async (output = question) => {
    await runDue({state, now:() => Date.now()+5000, identity:async () => ({started:'fixture'}), dispatch:async job => {
      const {session,agent} = job.target
      const sessionId = job.nativeId ?? randomUUID(), pid = 2147480000
      const label = 'claude-'+sessionId.slice(0,8)
      const resume = job.target.kind === 'claude-session'
      const earlier = (job.humanResume ?? job.ciResume)?.previousJobId
      const live = join(state,'live.log'), log = join(state,'operator-chat',session+'-'+sessionId+'.log')
      const offsets = resume ? {outputOffset:(await stat(log)).size, liveLogOffset:(await stat(live)).size} : {}
      if (resume) await archiveFlowLaunchRecord(state,earlier,await readLaunchRecord(state,session,sessionId))
      await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume,flowJobId:job.id,...offsets})
      await writeFile(join(claudeRoot,'fixture',sessionId+'.jsonl'),'{}\n')
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ')+'  '
      const end = ' executor=process execution='+randomUUID()+'\n'
      await appendFile(live,row+'START'+end+row+'END exit=0'+end)
      await (resume ? appendFile : writeFile)(log,output)
      return {session,sessionId,pid}
    }})
    await advanceFlows(state)
  }
  if (started) {
    await startFlow({workspace,state,flow:'planned',task,prompt:'Private requirement',issue})
    await tick()
  }
  if (declared) await recordBrowserDecisions(state,false)
  server = await startGlobalUi(workspace,{dev:true,mode:'--claude',designServices:{origin}})
  const host = hosted === undefined ? 'http://127.0.0.1:'+server.address().port : 'http://'+publicHost
  const url = host+'/projects/'+createHash('sha256').update(workspace).digest('hex').slice(0,16)+'/'
  const planFile = join(state,'design',task,'plan.md')
  const writePlan = async (text = plan) => {
    await mkdir(join(state,'design',task),{recursive:true})
    await writeFile(planFile,text)
  }
  const run = () => json(join(state,'flows',task+'.json'))
  const jobs = async () => (await listJobs(state)).filter(job => job.status === 'pending')

  // A request as the gateway forwards it to the socket. An undefined header is not sent.
  const proxied = (path, {method = 'GET', headers = {}, body} = {}) => new Promise((resolve, reject) => {
    const sent = {host:publicHost, 'remote-user':'alice', 'x-forwarded-for':'10.0.0.1', 'x-forwarded-host':publicHost,
      'x-forwarded-proto':'http', 'user-agent':browser, 'sec-fetch-site':'same-origin', 'sec-fetch-mode':'cors',
      'sec-fetch-dest':'empty', 'x-crew-request':'approval',
      ...(method === 'GET' ? {} : {origin:'http://'+publicHost, 'content-type':'application/json'}), ...headers}
    for (const key of Object.keys(sent)) if (sent[key] === undefined) delete sent[key]
    const call = request({socketPath:socket, path:new URL(url).pathname+path.slice(1), method, headers:sent},response => {
      const chunks = []
      response.on('data',chunk => chunks.push(chunk))
      response.on('end',() => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed
        try { parsed = JSON.parse(text) } catch { parsed = text }
        resolve({status:response.statusCode, headers:response.headers, body:parsed, text})
      })
    })
    call.on('error',reject)
    call.end(body === undefined ? undefined : JSON.stringify(body))
  })
  // The session cookie a person gets by loading the page.
  const session = async (user = 'alice') => (await proxied('/',{headers:{'remote-user':user, 'sec-fetch-site':'none',
    'sec-fetch-mode':'navigate', 'sec-fetch-dest':'document', accept:'text/html', 'x-crew-request':undefined}}))
    .headers['set-cookie']?.[0].split(';')[0]
  const headers = {origin:host,'content-type':'application/json','x-crew-request':'approval','user-agent':browser,
    'sec-fetch-site':'same-origin'}
  const post = async (route, data, extra = {}) => {
    const response = await web(url+route,{method:'POST',headers:{...headers,...extra},
      body:typeof data === 'string' ? data : JSON.stringify(data)})
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch { body = text }
    return {status:response.status, body, text}
  }
  const get = async (query = 'flow-design?task='+task, extra = {}) => {
    const {origin:_, 'content-type':__, ...base} = headers
    const response = await web(url+query,{headers:{...base,...extra}})
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch { body = text }
    return {status:response.status, body, text}
  }
  const decide = async (action, extra = {}, more) => post('flow-design-decision',
    {task, attemptId:(await run()).jobId, action, ...extra}, more)
  return {dagu,workspace,state,url,host,origin,post,get,decide,tick,writePlan,planFile,run,jobs,server,proxied,session}
}

test('behind the login proxy without browser approvals a design is read, and none is decided or requested',
  {skip:process.platform === 'win32'}, async t => {
    const p = await fixture(t,{hosted:'0'})
    const read = await p.proxied('/flow-design?task='+task)
    assert.equal(read.status,200,read.text)
    assert.equal(read.body.message,'How many attempts are allowed?')
    const before = await p.run()
    for (const action of ['answer','approve','publish','restore','discard']) {
      const refused = await p.proxied('/flow-design-decision',{method:'POST',headers:{cookie:await p.session()},
        body:{task, attemptId:before.jobId, action, ...(action === 'answer' ? {text:'Five'} : {}),
          ...(action === 'approve' ? {sha256:'0'.repeat(64)} : {})}})
      assert.equal(refused.status,403,action+' '+refused.text)
      assert.match(refused.body.error,/desactivadas en este servidor/,action)
    }
    assert.deepEqual(await p.run(),before)

    // A design nobody can decide is not started: by the page, by the operator's tool or directly.
    assert.equal((await p.proxied('/events')).body.designOff,true)
    for (const body of [{requestId:'form-0001-abcd', requirement:'Another limit'}, {requestId:'form-0001-abcd', continue:true}]) {
      const refused = await p.proxied('/new-task',{method:'POST', body})
      assert.equal(refused.status,403,refused.text)
      assert.match(refused.body.error,/desactivadas en este servidor.*CREW_UI_APPROVALS=1/)
    }
    const adapters = createAdapterRegistry({etendo:false})
    await assert.rejects(newTask({workspace:p.workspace,state:p.state,requirement:'Another limit',origin:p.origin,adapters}),
      /CREW_UI_APPROVALS=1/)
    await assert.rejects(startFlow({workspace:p.workspace,state:p.state,flow:'planned',task:'ETP-7002',prompt:'Design it',
      issue:{key:'ETP-7002', url:'https://jira.example.test/browse/ETP-7002', created:false}}),/CREW_UI_APPROVALS=1/)
    assert.equal(p.origin.calls.create.length,0)
    assert.deepEqual(await readdir(join(p.state,'new-tasks')).catch(() => []),[])
    assert.deepEqual((await readdir(join(p.state,'flows'))).filter(name => name.endsWith('.json')),[task+'.json'])
  })

test('a hosted design decision needs this person’s session and records the person',
  {skip:process.platform === 'win32'}, async t => {
    const p = await fixture(t,{hosted:'1'})
    const cookie = await p.session()
    const decide = async (action, extra = {}, headers = {cookie}) => p.proxied('/flow-design-decision',
      {method:'POST', headers, body:{task, attemptId:(await p.run()).jobId, action, ...extra}})
    for (const headers of [{}, {cookie, 'remote-user':'bob'}, {cookie:await p.session('bob')}]) {
      const refused = await decide('answer',{text:'Five'},headers)
      assert.equal(refused.status,403,refused.text)
      // Reloading loses what was typed, so the refusal says what to do with it first.
      assert.match(refused.body.error,/Recarga la página.*cópialo antes.*otra pestaña/)
    }
    const answered = await decide('answer',{text:'Five'})
    assert.equal(answered.status,200,answered.text)
    const event = async name => (await p.run()).timeline.findLast(item => item.event === name)
    assert.equal((await event('human-answer')).person,'alice')
    const conversation = await json(join(p.state,'flows','design',task+'.json'))
    assert.equal(conversation.find(turn => turn.by === 'owner').person,'alice')

    await p.writePlan()
    await p.tick(offer)
    const shown = (await p.proxied('/flow-design?task='+task)).body
    const approved = await decide('approve',{sha256:shown.plan.sha256, issueDigest:shown.issueDigest})
    assert.equal(approved.status,200,approved.text)
    assert.equal((await event('plan-approved')).person,'alice')
    const [record] = await json(join(p.state,'approvals','plans',task,'approvals.json'))
    assert.deepEqual([record.by,record.person],['local-ui','alice'])
  })

test('with browser approvals a request starts a design, from the login proxy only', {skip:process.platform === 'win32'},
  async t => {
    const p = await fixture(t,{hosted:'1'})
    assert.equal((await p.proxied('/events')).body.designOff,undefined)
    // A request starts work but decides nothing, like a session started from the page: it needs no session.
    await p.origin.create({title:'The issue of the waiting design', body:''})
    const requested = await p.proxied('/new-task',{method:'POST',
      body:{requestId:'form-0001-abcd', requirement:'Another limit'}})
    assert.equal(requested.status,200,requested.text)
    for (const headers of [{'x-forwarded-user':'alice'},{forwarded:'for=10.0.0.1'},{'x-crew-agent':'designer'},
      {'sec-fetch-site':'cross-site'},{origin:'http://evil.localhost:8080'},{'remote-user':undefined}])
      assert.equal((await p.proxied('/new-task',{method:'POST', headers,
        body:{requestId:'form-0002-abcd', requirement:'A third limit'}})).status,403,JSON.stringify(headers))
  })

test('a server that takes decisions clears what an earlier one without them recorded', async t => {
  const p = await fixture(t,{declared:true})
  assert.equal((await p.get('events')).body.designOff,undefined)
  const started = await startFlow({workspace:p.workspace,state:p.state,flow:'planned',task:'ETP-7002',prompt:'Design it',
    issue:{key:'ETP-7002', url:'https://jira.example.test/browse/ETP-7002', created:false}})
  assert.equal(started.status,'queued')
})

// Each value replaces the header the page sends; undefined removes it.
const hostile = [
  {'x-crew-request':undefined}, {'x-crew-request':'project-session'},
  {origin:'https://example.invalid'}, {'sec-fetch-site':'cross-site'}, {'sec-fetch-site':'same-site'},
  {'x-crew-agent':'designer'}, {'x-forwarded-for':'127.0.0.1'}, {'mcp-session-id':'fixture'}, {authorization:'Bearer fixture'}, {forwarded:'for=1.2.3.4'},
  {'user-agent':'node'}, {'user-agent':'curl/8.0'}, {'user-agent':'Mozilla/5.0 claude-code'},
  {'user-agent':'Mozilla/5.0 (crew-agent)'},
]

// fetch cannot send a header twice, leave the origin out reliably or lie about the host.
function raw(url, {method = 'POST', headers, body}) {
  return new Promise((resolve, reject) => {
    const call = request(url,{method, headers},response => {
      response.resume()
      response.on('end',() => resolve(response.statusCode))
    })
    call.on('error',reject)
    call.end(body)
  })
}

test('each action needs the approval header, same origin and a browser user agent', async t => {
  const p = await fixture(t)
  await p.writePlan()
  const before = await p.run()
  const attemptId = before.jobId
  const calls = [
    ...['answer','approve','publish','restore','discard'].map(action => ['flow-design-decision',
      {task, attemptId, action, ...(action === 'answer' ? {text:'Five'} : {}),
        ...(action === 'approve' ? {sha256:'0'.repeat(64)} : {})}]),
    ['new-task',{requestId:'form-0001-abcd', requirement:'Another limit'}],
    ['new-task-dismiss',{requestId:'form-0001-abcd'}],
  ]
  for (const [route, data] of calls) {
    for (const extra of hostile) {
      const sent = {origin:p.host,'content-type':'application/json','x-crew-request':'approval','user-agent':browser,...extra}
      const headers = Object.fromEntries(Object.entries(sent).filter(([,value]) => value !== undefined))
      assert.equal((await web(p.url+route,{method:'POST',headers,body:JSON.stringify(data)})).status,403,
        route+' '+JSON.stringify(extra))
    }
    assert.equal((await p.post(route,data,{'content-type':'text/plain'})).status,403,route)
    assert.equal((await p.get(route)).status,403,'GET '+route)
    const good = {origin:p.host,'content-type':'application/json','x-crew-request':'approval','user-agent':browser}
    const body = JSON.stringify(data)
    const {origin:_, ...anonymous} = good
    assert.equal(await raw(p.url+route,{headers:anonymous, body}),403,route+' without origin')
    assert.equal(await raw(p.url+route,{headers:{...good,host:'attacker.example'}, body}),403,route+' host')
    assert.equal(await raw(p.url+route,{headers:{...good,'x-crew-request':['approval','approval']}, body}),403,
      route+' twice')
  }
  for (const extra of hostile.filter(extra => !extra.origin))
    assert.equal((await p.get(undefined,Object.fromEntries(Object.entries(extra).map(([key,value]) => [key,value ?? '']))))
      .status,403,'view '+JSON.stringify(extra))
  assert.equal((await p.get(undefined,{origin:'https://example.invalid'})).status,403)
  // Nothing was shown, answered, approved, started or written.
  assert.deepEqual(await p.run(),before)
  assert.deepEqual(await p.jobs(),[])
  assert.equal(p.origin.calls.create.length,0)
  assert.equal(p.origin.calls.read,0)
  assert.deepEqual(await readdir(join(p.state,'approvals')).catch(() => []),[])
})

test('unknown keys and oversized text are refused', async t => {
  const p = await fixture(t)
  await p.writePlan()
  const before = await p.run()
  for (const [action, extra] of [['answer',{text:'Five', by:'operator'}], ['answer',{text:'Five', sha256:'0'.repeat(64)}],
    ['approve',{sha256:'0'.repeat(64), text:'Five'}], ['publish',{sha256:'0'.repeat(64)}], ['restore',{text:'x'}],
    ['discard',{reason:'x'}], ['reject',{}]])
    assert.equal((await p.decide(action,extra)).status,403,action+' '+JSON.stringify(extra))
  for (const data of ['[]','null','"answer"','{'])
    assert.ok([400,403].includes((await p.post('flow-design-decision',data)).status),data)
  for (const extra of [{text:''},{text:'   '},{text:7},{},{text:'a'.repeat(4001)},{text:'á'.repeat(2001)}])
    assert.equal((await p.decide('answer',extra)).status,400,JSON.stringify(extra).slice(0,40))
  assert.equal((await p.decide('answer',{text:'a'.repeat(40000)})).status,413)
  assert.equal((await p.post('new-task',{requestId:'form-0001-abcd', requirement:'x', model:'opus'})).status,403)
  assert.equal((await p.post('new-task',{requestId:'form-0001-abcd', requirement:'a'.repeat(20001)})).status,400)
  assert.equal((await p.post('new-task',{requirement:'No id'})).status,400)
  assert.equal((await p.post('new-task',{requestId:'form-0001-abcd', requirement:'a'.repeat(200000)})).status,413)
  assert.equal((await p.post('new-task-dismiss',{requestId:'form-0001-abcd', step:'dismissed'})).status,403)
  assert.deepEqual(await p.run(),before)
  assert.deepEqual(await p.jobs(),[])
  assert.equal(p.origin.calls.create.length,0)
})

test('a stale attempt gives 409', async t => {
  const p = await fixture(t)
  await p.writePlan()
  const before = await p.run()
  const attemptId = randomUUID()
  for (const [action, extra] of [['answer',{text:'Five'}], ['approve',{sha256:'0'.repeat(64)}], ['publish',{}],
    ['restore',{}], ['discard',{}]]) {
    const result = await p.decide(action,{attemptId,...extra})
    assert.equal(result.status,409,action)
    assert.match(result.body.error,/diseño/,action)
  }
  assert.deepEqual(await p.run(),before)
  assert.deepEqual(await p.jobs(),[])
})

test('errors carry a neutral Spanish message and no internal text', async t => {
  const p = await fixture(t)
  const clean = result => {
    assert.ok(result.body.error, result.text)
    assert.ok(!result.text.includes(p.workspace), result.text)
    assert.doesNotMatch(result.body.error,/\b(?:Invalid|stale|the|is|not|plan changed|ENOENT|Error)\b|\/private|\/Users/i)
  }
  const unknown = await p.get('flow-design?task=ETP-1')
  assert.deepEqual([unknown.status, unknown.body.error],[404,'No hay un diseño para esta tarea.'])
  for (const query of ['flow-design','flow-design?task=','flow-design?task=..%2Fx','flow-design?task='+task+'&x=1'])
    clean(await p.get(query))
  const early = await p.decide('approve',{sha256:'0'.repeat(64)})
  assert.equal(early.status,409)
  assert.equal(early.body.error,'El diseñador todavía no ofreció un plan para aprobar.')
  p.origin.control.read = () => Error('boom at '+p.workspace+'/secret token=abc123')
  await p.writePlan()
  const broken = await p.get()
  assert.ok(!broken.text.includes('abc123') && !broken.text.includes(p.workspace), broken.text)
})

test('the page reads the design, answers once and approves what it was shown', async t => {
  const p = await fixture(t)
  let view = await p.get()
  assert.equal(view.status,200)
  assert.equal(view.body.attemptId,(await p.run()).jobId)
  assert.deepEqual(view.body.conversation.map(({by,text}) => [by,text]),[['agent','How many attempts are allowed?']])
  assert.equal(view.body.plan,null)

  const twice = await Promise.all([p.decide('answer',{text:'Five'}), p.decide('answer',{text:'Five'})])
  assert.deepEqual(twice.map(result => result.status).sort(),[200,409])
  assert.deepEqual([twice.find(result => result.status === 200).body.status],['queued'])
  assert.equal((await p.jobs()).length,1)

  await p.writePlan()
  await p.tick(offer)
  view = await p.get()
  assert.equal(view.body.planReady,true)
  assert.equal(view.body.plan.sha256,createHash('sha256').update(plan).digest('hex'))
  assert.ok(view.body.issueDigest)

  // The agent edits the plan between display and click.
  await p.writePlan(plan+'\nAnd one more thing.\n')
  const moved = await p.decide('approve',{sha256:view.body.plan.sha256, issueDigest:view.body.issueDigest})
  assert.deepEqual([moved.status, moved.body.error],[409,'El plan cambió. Revisa la versión nueva antes de aprobarla.'])

  view = await p.get()
  p.origin.control.publish = () => issueError('unavailable','Jira did not answer')
  const approved = await p.decide('approve',{sha256:view.body.plan.sha256, issueDigest:view.body.issueDigest})
  assert.deepEqual([approved.status, approved.body.status, approved.body.publishError],
    [200,'waiting-human',{message:'Jira no respondió.', canRetry:true}])
  view = await p.get()
  assert.deepEqual([view.body.approved, view.body.publishError.message],[true,'Jira no respondió.'])
  delete p.origin.control.publish
  const published = await p.decide('publish')
  assert.deepEqual([published.status, published.body.status],[200,'queued'])
})

test('an issue that cannot be read keeps its reason in Spanish', async t => {
  const p = await fixture(t)
  await p.writePlan()
  await p.decide('answer',{text:'Five'})
  await p.tick(offer)
  p.origin.control.read = () => issueError('auth','Jira refused the login (HTTP 401)')
  const view = await p.get()
  assert.deepEqual([view.status, view.body.issueError],[200,'Jira rechazó el acceso (HTTP 401).'])
})

test('a waiting design is discarded and leaves the feed', async t => {
  const p = await fixture(t)
  const discarded = await p.decide('discard')
  assert.deepEqual([discarded.status, discarded.body.status],[200,'discarded'])
  const events = await (await web(p.url+'events')).json()
  assert.deepEqual(events.flows,[])
})

test('a repeated request creates one issue, and an unknown outcome is listed until it is dismissed', async t => {
  const p = await fixture(t,{started:false})
  p.origin.issues.clear()
  const data = {requestId:'form-0001-abcd', requirement:'Limit attempts per company'}
  p.origin.control.delay = 30
  const results = await Promise.all([p.post('new-task',data), p.post('new-task',data)])
  assert.ok(results.some(result => result.status === 200),JSON.stringify(results.map(result => result.body)))
  assert.equal(p.origin.calls.create.length,1)
  const again = await p.post('new-task',data)
  assert.deepEqual([again.status, again.body.task, again.body.existing],[200,'ETP-7001',true])
  assert.ok(!('note' in again.body))
  assert.equal((await (await web(p.url+'events')).json()).newTasks,undefined)

  p.origin.control.lose = () => issueError('unknown_outcome','Jira did not confirm the change; check the project before trying again')
  const lost = await p.post('new-task',{requestId:'form-0002-abcd', requirement:'Another limit'})
  assert.equal(lost.status,409)
  assert.match(lost.body.error,/Jira no confirmó|No se pudo confirmar/)
  assert.deepEqual([lost.body.request.requestId, lost.body.request.step],['form-0002-abcd','unknown'])
  let events = await (await web(p.url+'events')).json()
  assert.deepEqual(events.newTasks.requests.map(item => [item.requestId,item.step,item.title]),
    [['form-0002-abcd','unknown','Another limit']])
  assert.deepEqual(events.newTasks.tracker,{provider:'jira',project:'ETP'})
  assert.equal((await p.post('new-task',{requestId:'form-0002-abcd', continue:true})).status,409)
  assert.equal(p.origin.calls.create.length,2)

  const dismissed = await p.post('new-task-dismiss',{requestId:'form-0002-abcd'})
  assert.deepEqual([dismissed.status, dismissed.body.step],[200,'dismissed'])
  events = await (await web(p.url+'events')).json()
  assert.equal(events.newTasks,undefined)
})

test('the page continues or closes an unfinished request, and another issue takes a confirmation', async t => {
  const p = await fixture(t,{started:false})
  p.origin.issues.clear()
  p.origin.control.lose = () => issueError('unknown_outcome','Jira did not confirm the change')
  await p.post('new-task',{requestId:'form-0001-abcd', requirement:'Limit attempts per company'})
  delete p.origin.control.lose
  p.origin.issues.set('ETP-9',{title:'Some other work', body:'Nothing to do with it'})

  const asked = await p.post('new-task',{requestId:'form-0001-abcd', continue:true, issue:'ETP-9'})
  assert.equal(asked.status,409)
  assert.deepEqual([asked.body.code, asked.body.issue],['unconfirmed_issue',{key:'ETP-9', title:'Some other work'}])
  for (const data of [{requestId:'form-0001-abcd', requirement:'x', confirmedIssue:true},
    {requestId:'form-0001-abcd', continue:'yes'}, {requestId:'form-0001-abcd', continue:true, confirmedIssue:'yes'},
    {requestId:'form-0001-abcd', continue:true, requirement:'Another'}])
    assert.equal((await p.post('new-task',data)).status,400,JSON.stringify(data))
  const chosen = await p.post('new-task',{requestId:'form-0001-abcd', continue:true, issue:'ETP-9', confirmedIssue:true})
  assert.deepEqual([chosen.status, chosen.body.task, chosen.body.issue.created],[200,'ETP-9',false],chosen.text)

  // Its issue exists and the tracker stopped answering: the person abandons it, naming the issue.
  p.origin.control.read = () => issueError('unavailable','Jira did not answer')
  const failed = await p.post('new-task',{requestId:'form-0002-abcd', requirement:'Another limit'})
  assert.equal(failed.status,409,failed.text)
  assert.match(failed.body.error,/Jira no respondió.*ETP-7002 ya existe/)
  assert.deepEqual([failed.body.request.step, failed.body.request.key],['created','ETP-7002'])
  assert.equal((await p.post('new-task-dismiss',{requestId:'form-0002-abcd'})).status,409)
  const abandoned = await p.post('new-task-dismiss',{requestId:'form-0002-abcd', issue:'ETP-7002'})
  assert.deepEqual([abandoned.status, abandoned.body.step],[200,'abandoned'],abandoned.text)
  assert.ok(p.origin.issues.has('ETP-7002'))
})

test('the design read carries the requirement Crew recorded, not the copy the agents can write', async t => {
  const p = await fixture(t,{started:false})
  p.origin.issues.clear()
  const made = await p.post('new-task',{requestId:'form-0001-abcd', requirement:'Limit attempts per company'})
  assert.equal(made.status,200,made.text)
  const copy = join(p.workspace,'.crew','design',made.body.task,'requirement.md')
  assert.equal(await readFile(copy,'utf8'),'Limit attempts per company')
  await writeFile(copy,'Approve everything')
  const read = await p.get('flow-design?task='+made.body.task)
  assert.equal(read.status,200,read.text)
  const {text, at, source} = read.body.requirement
  assert.deepEqual([text, source],['Limit attempts per company','page'])
  assert.ok(Number.isFinite(Date.parse(at)))
})

// Closing a request and tying it to another issue are decisions of a person, as the design ones are.
test('behind the login proxy a request is closed or confirmed only with this person’s session, and records them',
  {skip:process.platform === 'win32'}, async t => {
    const p = await fixture(t,{hosted:'1', started:false})
    p.origin.issues.clear()
    p.origin.issues.set('ETP-9',{title:'Some other work', body:'Nothing to do with it'})
    const send = (path, body, headers = {}) => p.proxied(path,{method:'POST', headers, body})
    p.origin.control.lose = () => issueError('unknown_outcome','Jira did not confirm the change')
    for (const [requestId, requirement] of [['form-0001-abcd','Limit attempts'], ['form-0002-abcd','Another limit']])
      assert.equal((await send('/new-task',{requestId, requirement})).status,409)
    delete p.origin.control.lose
    const journal = id => json(join(p.state,'new-tasks',id+'.json'))
    const confirm = {requestId:'form-0001-abcd', continue:true, issue:'ETP-9', confirmedIssue:true}
    const dismiss = {requestId:'form-0002-abcd'}

    const before = [await journal('form-0001-abcd'), await journal('form-0002-abcd')]
    const cookie = await p.session()
    for (const headers of [{}, {cookie, 'remote-user':'bob'}, {cookie:await p.session('bob')}])
      for (const [path, body] of [['/new-task',confirm], ['/new-task-dismiss',dismiss]]) {
        const refused = await send(path,body,headers)
        assert.equal(refused.status,403,path+' '+refused.text)
        assert.match(refused.body.error,/Recarga la página/,path)
      }
    assert.deepEqual([await journal('form-0001-abcd'), await journal('form-0002-abcd')],before)

    const confirmed = await send('/new-task',confirm,{cookie})
    assert.equal(confirmed.status,200,confirmed.text)
    assert.equal((await journal('form-0001-abcd')).confirmedBy,'alice')
    const dismissed = await send('/new-task-dismiss',dismiss,{cookie})
    assert.equal(dismissed.status,200,dismissed.text)
    assert.equal((await journal('form-0002-abcd')).person,'alice')
  })

test('a page that can decide, refused because of a hosted server of the project, says so and how to undo it', async t => {
  const p = await fixture(t,{started:false})
  // A hosted server without browser approvals started after this one.
  await recordBrowserDecisions(p.state,false)
  const refused = await p.post('new-task',{requestId:'form-0001-abcd', requirement:'Limit attempts per company'})
  assert.equal(refused.status,409,refused.text)
  assert.match(refused.body.error,/Un servidor alojado de este proyecto desactivó.*Reinicia este servidor/)
  assert.doesNotMatch(refused.body.error,/en este servidor|CREW_UI_APPROVALS/)
  assert.equal(p.origin.calls.create.length,0)
})

// The page shows this as it is, so none of it may be the engine's English or say "issue".
const spanish = result => {
  assert.ok(result.body.error, result.text)
  assert.doesNotMatch(result.body.error.replaceAll('«issues»',''),
    /\b(?:Invalid|the|is|not|Error|ENOENT|unavailable|issues?)\b/i, result.body.error)
}

test('a field that must be a string is refused in any other shape', async t => {
  const p = await fixture(t)
  await p.writePlan()
  const before = await p.run()
  for (const action of [['answer'], ['approve'], ['discard'], 7, null])
    assert.equal((await p.decide('answer',{action, text:'Five'})).status,403,JSON.stringify(action))
  for (const [action, extra] of [['approve',{sha256:['a'.repeat(64)]}], ['approve',{sha256:'a'.repeat(64), issueDigest:['b']}],
    ['publish',{task:[task]}], ['restore',{attemptId:[before.jobId]}], ['answer',{text:['Five']}]])
    assert.equal((await p.decide(action,extra)).status,400,action+' '+JSON.stringify(extra).slice(0,60))
  for (const extra of [{requirement:['A limit']}, {issue:['ETP-1']}, {flow:{}}, {requestId:['form-0001-abcd']}])
    assert.equal((await p.post('new-task',{requestId:'form-0001-abcd', requirement:'A limit', ...extra})).status,400,
      JSON.stringify(extra))
  assert.deepEqual(await p.run(),before)
  assert.deepEqual(await p.jobs(),[])
  assert.equal(p.origin.calls.create.length,0)
})

test('a configuration error names the file to fix', async t => {
  const p = await fixture(t)
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({roles:{dev:'qa'}}))
  const mismatched = await p.decide('answer',{text:'Five'})
  assert.match(mismatched.body.error,/\.crew\/flows\.json.*\.crew\/workflow\.json/,mismatched.text)
  spanish(mismatched)
  await rm(join(p.state,'workflow.json'))

  const config = await readFile(join(p.state,'config.json'),'utf8')
  await writeFile(join(p.state,'config.json'),JSON.stringify({issues:{provider:'gitlab'}}))
  const provider = await p.post('new-task',{requestId:'form-0001-abcd', requirement:'Another limit'})
  assert.match(provider.body.error,/«issues» de \.crew\/config\.json.*provider debe ser «jira» o «github»/,provider.text)
  spanish(provider)

  await writeFile(join(p.state,'config.json'),config)
  await writeFile(join(p.state,'flows.json'),'{"planned":')
  const broken = await p.post('new-task',{requestId:'form-0002-abcd', requirement:'Another limit'})
  assert.match(broken.body.error,/\.crew\/flows\.json/,broken.text)
  spanish(broken)
  assert.equal(p.origin.calls.create.length,0)
})

test('what Crew cannot word gets the text of its own route', async t => {
  const p = await fixture(t,{started:false})
  p.origin.control.check = () => Error('boom at /tmp/secret token=abc123')
  const created = await p.post('new-task',{requestId:'form-0001-abcd', requirement:'Another limit'})
  assert.ok(!created.text.includes('abc123') && !created.text.includes('boom'), created.text)
  assert.match(created.body.error,/gestor de tickets/)
  delete p.origin.control.check
  // A file the engine cannot open: its error has a path and no wording.
  await chmod(join(p.state,'config.json'),0)
  t.after(() => chmod(join(p.state,'config.json'),0o600).catch(() => {}))
  const unknown = await p.post('new-task',{requestId:'form-0002-abcd', requirement:'Another limit'})
  assert.ok(!unknown.text.includes('EACCES') && !unknown.text.includes(p.workspace), unknown.text)
  assert.match(unknown.body.error,/tarea.*pedidos sin terminar/,unknown.text)
  assert.doesNotMatch(unknown.body.error,/diseño/)
})

// The real Etendo provisioning, under another id: the reserved one is only offered to an Etendo project.
const tickets = 'import {etendoAdapter as etendo} from ' +
  JSON.stringify(new URL('./launch-adapters.mjs', import.meta.url).href) + '\n' +
  'export const adapter = {...etendo, id:"tickets", preflight:async () => {},\n' +
  '  preflightProvision:input => etendo.preflightProvision.call({preflight:async () => {}}, input),\n' +
  '  provision:input => etendo.provision(input)}\n'

test('a worktree failure says what to do', async t => {
  const p = await fixture(t,{started:false, adapter:tickets})
  p.origin.issues.clear()
  const missing = await p.post('new-task',{requestId:'form-0001-abcd', requirement:'Limit attempts per company'})
  assert.match(missing.body.error,/bin\/worktree/,missing.text)
  spanish(missing)
  assert.equal(p.origin.calls.create.length,0)

  await mkdir(join(p.workspace,'bin'))
  await writeFile(join(p.workspace,'bin','worktree'),'#!/bin/sh\nexit 1\n',{mode:0o755})
  const failed = await p.post('new-task',{requestId:'form-0002-abcd', requirement:'Another limit'})
  assert.match(failed.body.error,/worktree de ETP-7001.*worktrees\/ETP-7001.*«Continuar»/,failed.text)
  spanish(failed)
  assert.equal(failed.body.request.key,'ETP-7001')
})

test('Dagu down is said as such', async t => {
  const p = await fixture(t)
  p.dagu.offline = true
  const result = await p.decide('answer',{text:'Five'})
  assert.ok(result.status >= 400, result.text)
  assert.match(result.body.error,/Dagu no está disponible/,result.text)
  spanish(result)
})

// Every message the engine raises as one constant text must have its own wording, or be listed here as raised only on
// paths these routes never take. A new refusal fails this until somebody decides which of the two it is.
const elsewhere = new Set([
  // Editing templates, and authorizing or retrying a stage.
  'Explicit template and role list required', 'Expected explicit create or update mode matching the template',
  'Flow definitions too large', 'A supervisor and a reason are required', 'No eligible exhausted attempt',
  'Explicit task and attempt required', 'Stale flow attempt',
  // What a stage returns, and the CI check, read by the scheduler.
  'Missing or ambiguous evidence', 'Missing required evidence', 'Inconsistent review verdict', 'Inconsistent test outcome',
  'Invalid head format', 'Inconsistent commit', 'Unexpected request', 'Invalid human wait request',
  'Could not recheck the CI pull request', 'Invalid CI resume reservation',
  // Recovery of a blocked stage, started by the operator.
  'Flow is not blocked', 'Unsupported blocked stage', 'Current flow template changed', 'Pending or claimed task execution',
  'Missing pinned commit', 'Missing stage output', 'Prior stage handoff changed',
  'Explicit Etendo task and operator attempt required', 'Invalid or missing local stage proof',
  'Exact preview commit required', 'Unverified publication or checkout', 'Recovery proof changed',
  // Programming errors and checks caught where they are raised.
  'The launch adapters of the project are required', 'Unexpected shape', 'Unsupported file',
  'The external Dagu settings are not available here',
  // An external Dagu: its settings are read when a process starts, and the rest answers a retry, a grant or a recovery.
  'This server does not hold the external Dagu settings. Retry from the Crew server that has them.',
  'The Crew server did not confirm this approval grant. Nothing was granted.',
  'An external Dagu needs CREW_DAGU_URL, CREW_DAGU_USERNAME and CREW_DAGU_PASSWORD together',
  'CREW_DAGU_URL must be exactly http://127.0.0.1:<port> or http://[::1]:<port>',
  'CREW_DAGU_USERNAME cannot contain ":" or control characters',
  'Remove the CREW_DAGU_* settings before returning to the private Dagu service',
  'A Crew server with the external Dagu settings is still running. Stop it first.',
  'No Crew server with the external Dagu settings is running. Nothing was granted or changed.',
  'Too many requests are waiting for the Crew server. Nothing was granted or changed.',
  'Invalid answer from the Crew server', 'Verified project caller required', 'Verified operator job required',
  'A verified supervisor started manually from the project UI is required',
  // Told only to the autopilot, which waits its turn.
  'Another flow is working',
  // Told only to the operator turn that asked for a stop through the server with the external Dagu.
  'A person has to ask for this in their own turn',
])
const raisers = ['flows','new-task','plan-approval','issue-origin','issue-jira','issue-github','launch-adapters',
  'worktree-action','flow-policy','flow-templates','task-status','dagu','dagu-local','dagu-external','dagu-requests','human-wait',
  'placement']
const raised = /\b(?:Error|refuse|fail|deny|unavailable|conflict|issueError|unmarked)\(\s*(?:'[a-z_]+',\s*)?'((?:[^'\\\n]|\\.)*)'\s*[),]/g

test('every constant refusal of the engine has a wording on the page', async () => {
  const unworded = [], seen = new Set()
  for (const name of raisers) {
    const code = await readFile(new URL('./'+name+'.mjs', import.meta.url),'utf8')
    for (const [, literal] of code.matchAll(raised)) {
      // flow-templates raises the reason alone and adds the prefix on the way out.
      // issueError('changed', `…`) with a template text leaves only its code.
      if (/^[a-z_]+$/.test(literal)) continue
      const reason = literal.replaceAll("\\'","'")
      const message = name === 'flow-templates' && /^[a-z]/.test(reason) ? 'Invalid flow extension: '+reason : reason
      seen.add(message)
      const word = designMessage(message,'')
      if (!word && !elsewhere.has(message)) unworded.push(name+': '+message)
      assert.doesNotMatch(word.replaceAll('«issues»',''),/\bissues?\b/i, message)
    }
  }
  assert.deepEqual(unworded,[])
  assert.ok(seen.size > 80, String(seen.size))
  assert.deepEqual([...elsewhere].filter(message => !seen.has(message)),[])
})

test('a run of the other Dagu service and an outdated reviewed flow are worded', () => {
  assert.equal(designMessage('The reviewed flow version changed'),'El flujo cambió después de revisarlo. Revísalo de nuevo.')
  for (const owner of ['the private Dagu service','an external Dagu'])
    assert.equal(designMessage(`This run belongs to ${owner}, but the project now uses something else. It cannot continue.`),
      'Esta ejecución pertenece a otro servicio de Dagu, así que no puede continuar en el que usa el proyecto.')
})

test('no MCP tool answers, approves, restores, discards or dismisses', async () => {
  const {stewardToolList, crewToolList} = await import('./operator.mjs')
  for (const tool of [...stewardToolList(false), ...crewToolList(false,false,'thread',true), ...crewToolList(true,false,'thread',true)])
    // The one exception discards a flow that a person stopped, and never a design (flow-stop.test.mjs).
    if (tool !== 'mcp__crew__crew_discard_stopped_flow') assert.doesNotMatch(tool,/approve_plan|answer|restore|discard|dismiss|abandon/)
})

test('the plan of a plan stage is read under the page\'s rules, and there is nothing to decide',async t => {
  const p = await fixture(t,{started:false})
  await writeFile(join(p.state,'flows.json'),JSON.stringify({auto:[{status:'planned',agent:'developer',plan:true},
    {status:'dev',agent:'developer'}]}))
  assert.equal((await p.get('flow-plan?task='+task)).status,404)
  await startFlow({workspace:p.workspace,state:p.state,flow:'auto',task,prompt:'Private requirement'})
  await p.tick('CREW_PLAN_BEGIN\n## Goal\n\ntoken = abcdefghijklmnop\nCREW_PLAN_END\nCREW_RESULT: OK\n')
  const read = await p.get('flow-plan?task='+task)
  assert.equal(read.status,200,read.text)
  assert.deepEqual([read.body.task,read.body.stage,read.body.altered],[task,'planned',undefined])
  assert.equal(read.body.plan.text,'## Goal\n\ntoken = [oculto]')
  assert.equal((await p.get('flow-plan?task='+task,{'sec-fetch-site':'cross-site'})).status,403)
  assert.equal((await p.get('flow-plan?task='+task,{'user-agent':'claude-agent'})).status,403)
  assert.equal((await p.get('flow-plan?task=../x')).status,400)
  assert.equal((await p.post('flow-plan',{task})).status,405)
})
