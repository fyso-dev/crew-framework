import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {request as httpRequest} from 'node:http'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {startGlobalUi} from './server.mjs'
import {crewScript, TerminalUnavailable} from './human-action-terminal.mjs'
import {getHumanAction,proposeHumanAction} from './human-actions.mjs'
import {markersPresent} from './human-action-guard.mjs'
import {digestOf,proposalFields,validateStoredProposal} from './human-action-schema.mjs'
import {saveFlow} from './flows.mjs'
import {mockDagu} from '../tests/fixtures/dagu.mjs'

// The queue reader and the terminal opener are recording stubs: no real store is read and no terminal is ever opened.
const future = '2030-01-01T00:00:00Z'
const past = '2020-01-01T00:00:00Z'
const uuid = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const record = (number, extra = {}) => ({
  id:uuid(number), createdAt:'2026-12-01T10:00:00Z', createdBy:{session:'dev-session', role:'developer'}, task:'demo',
  title:'Check the console', why:'Confirm the output.', kind:'command', payload:{argv:['echo', 'ok'], cwd:'.'}, preconditions:[],
  expectedProof:'Exit code 0', expiresAt:future, status:'proposed', result:null, ...extra,
})

async function fixture(t, {records, failList = false, open, projectNames = [], realStore = false} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-human-http-')))
  const state = join(workspace, '.crew')
  const previous = Object.fromEntries(['CREW_UI_PORT', 'CREW_SCHEDULER', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].map(key => [key, process.env[key]]))
  let server
  t.after(async () => {
    await server?.drain()
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value
    await rm(workspace, {recursive:true, force:true})
  })
  await mkdir(join(state, 'agents'), {recursive:true})
  await writeFile(join(state, 'agents', 'developer.md'), '# Developer\n')
  await writeFile(join(state, 'live.log'), '')
  const projects = projectNames.map(name => join(workspace,name))
  for (const project of projects) {
    await mkdir(join(project,'.crew'),{recursive:true})
    await writeFile(join(project,'.crew','live.log'),'')
  }
  if (projects.length) await writeFile(join(state,'global-projects.json'),JSON.stringify(projects),{mode:0o600})
  Object.assign(process.env, {CREW_UI_PORT:'0', CREW_SCHEDULER:'0', CLAUDE_CONFIG_DIR:join(workspace, 'claude'), CODEX_HOME:join(workspace, 'codex')})
  const store = records ?? []
  const reads = [], opened = []
  const actions = {
    async listHumanActions(args) { reads.push(['list', args]); if (failList) throw Error('store unavailable'); return store },
    async getHumanAction(args) { reads.push(['get', args]); return store.find(item => item.id === args.id) ?? null },
  }
  const openTerminal = async handoff => {
    opened.push(handoff)
    return open ? open(handoff) : {opened:true}
  }
  server = await startGlobalUi(workspace,{dev:true,mode:'--claude',humanActionServices:{actions:realStore ? undefined : actions,openTerminal}})
  const origin = 'http://127.0.0.1:' + server.address().port
  const projectLink = project => origin + '/projects/' + createHash('sha256').update(project).digest('hex').slice(0,16) + '/'
  const link = projectLink(workspace)
  const call = (path, {method = 'GET', headers = {}, body, project = workspace} = {}) => new Promise((resolve, reject) => {
    const sent = {origin, 'x-crew-request':'human-actions', 'sec-fetch-site':'same-origin', ...(method === 'POST' ? {'content-type':'application/json'} : {}), ...headers}
    for (const key of Object.keys(sent)) if (sent[key] === undefined) delete sent[key]
    const req = httpRequest(new URL(projectLink(project) + path), {method, headers:sent}, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({status:res.statusCode,headers:res.headers,text,json:() => JSON.parse(text)})
      })
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
  })
  const post = (body, headers) => call('human-actions/terminal', {method:'POST', body, headers})
  return {workspace,state,store,reads,opened,call,post,link,projects,drain:() => server.drain()}
}

const decidedAt = day => `2026-12-${String(day).padStart(2,'0')}T10:00:00Z`
const owner = {user:'Owner',uid:501}

async function actionAudit(state,number,{proposal = {},decision = 'approved',day = 3,reason,status,note} = {}) {
  const action = record(number,proposal)
  const {id,createdAt,createdBy} = action
  const fields = {id,createdAt,createdBy,...validateStoredProposal(Object.fromEntries(proposalFields.map(key => [key,action[key]])))}
  const digest = digestOf(fields)
  const dir = join(state,'human-actions',id)
  await mkdir(dir,{recursive:true,mode:0o700})
  const write = (file,value) => writeFile(join(dir,file),JSON.stringify(value),{mode:0o600})
  await write('proposal.json',{version:1,...fields,digest})
  if (!decision) return id
  await write('decision.json',{version:1,decision,at:decidedAt(day),actor:owner,digest,
    ...(decision === 'approved' ? {pid:process.pid} : {}),...(reason ? {reason} : {})})
  if (status) {
    const actor = {user:'Executor',uid:502}
    await write('running.json',{version:1,at:decidedAt(day),actor,digest,pid:process.pid})
    await write('final.json',{version:1,status,at:decidedAt(day+1),actor,digest,
      result:{exitCode:status === 'failed' ? 1 : 0,stdoutTail:'PRIVATE OUTPUT',at:decidedAt(day+1),actor,
        sessionId:uuid(95),...(note ? {note} : {})}})
  }
  return id
}

// First in the file: it waits for an operator job, and a drained queue of this process never starts another.
test('the browser authority requires a project document session and consumes one exact review', {skip:process.platform === 'win32'}, async t => {
  const p = await ownerBrowser(t,{projectNames:['other']})
  const {id} = await p.propose()
  const queue = (await p.list()).json()
  assert.equal(queue.decisionAvailable,true)
  assert.equal(queue.helpAvailable,true)
  assert.equal(queue.cliPrefix[2],'actions')
  const {revision} = queue
  const body = {id,decision:'run',revision}
  assert.equal((await p.web('review',body,{headers:{}})).status,403)
  const other = await p.call('human-actions',{project:p.projects[0],headers:p.headers})
  assert.equal(other.json().decisionAvailable,false)
  const reviewed = await p.web('review',body)
  assert.equal(reviewed.status,200)
  const {action,targets,token} = reviewed.json()
  assert.equal(action.id,id)
  assert.deepEqual(targets,{action:null,checks:[]})
  assert.equal((await p.read(id)).status,'proposed')
  assert.equal((await p.web('decide',{id,decision:'reject',token})).status,409)
  const confirmed = {id,decision:'run',token,note:'Seen.'}
  const [first,second] = await Promise.all([p.web('decide',confirmed),p.web('decide',confirmed)])
  assert.deepEqual([first.status,second.status].sort(),[202,409])
  assert.deepEqual(p.opened,[])
  let result = await p.read(id)
  for (let attempt = 0; attempt < 500 && ['approved','running'].includes(result.status); attempt++) {
    await new Promise(done => setTimeout(done,20))
    result = await p.read(id)
  }
  assert.equal(result.status,'done')
  assert.equal(result.result.note,'Seen.')
})

test('decision history filters actual owner decisions by grouped task and exact origin',async t => {
  const p = await fixture(t,{realStore:true,projectNames:['Other project']})
  const sessionId = uuid(90), threadId = uuid(91), nativeId = uuid(92)
  const createdBy = {session:sessionId,role:'operator',sessionId,threadId}
  const done = await actionAudit(p.state,1,{day:5,status:'done',note:'Observed password=do-not-display',
    proposal:{task:'ETP-91-dev',kind:'manual',payload:{instructions:'PRIVATE INSTRUCTIONS'},createdBy}})
  const rejected = await actionAudit(p.state,2,{day:3,decision:'rejected',reason:'Owner declined',proposal:{task:'ETP-91-qa',createdBy}})
  const native = {session:'ETP-91-dev',role:'developer',sessionId:nativeId}
  const failed = await actionAudit(p.state,3,{day:4,status:'failed',proposal:{task:'ETP-91-dev',createdBy:native}})
  await actionAudit(p.state,4,{decision:null,proposal:{task:'ETP-91',expiresAt:past}})
  await actionAudit(p.state,5,{decision:'rejected',proposal:{task:'Other'}})
  const noReason = await actionAudit(p.state,6,{decision:'rejected',day:6,proposal:{task:'ETP-91'}})
  const request = query => p.call('human-actions/decisions?'+query)
  const task = await request('task=ETP-91')
  assert.equal(task.status,200)
  const rows = task.json().decisions
  assert.deepEqual(rows.map(item => item.id),[rejected,failed,done,noReason])
  assert.deepEqual(rows[1],{id:failed,task:'ETP-91-dev',title:'Check the console',kind:'command',
    createdBy:native,decision:'approved',actor:owner,at:decidedAt(4),status:'failed',finishedAt:decidedAt(5)})
  assert.equal(rows[0].reason,'Owner declined')
  assert.equal(rows[2].note,'Observed password=[oculto]')
  assert.equal(rows[3].reason,undefined)
  assert.doesNotMatch(task.text,/PRIVATE|do-not-display|Executor|stdout|payload/)
  for (const query of ['session='+sessionId,'thread='+threadId]) {
    assert.deepEqual((await request(query)).json().decisions.map(item => item.id),[rejected,done])
  }
  assert.deepEqual((await request('session='+uuid(95))).json(),{decisions:[]})
  assert.deepEqual((await request('session='+nativeId)).json().decisions.map(item => item.id),[failed])
  assert.deepEqual((await p.call('human-actions/decisions?task=ETP-91',{project:p.projects[0]})).json(),{decisions:[]})
  for (const query of ['', 'task=', 'thread=demo','session=demo','task=ETP-91&task=ETP-91','task=ETP-91&session='+sessionId,'id='+sessionId])
    assert.equal((await request(query)).status,400,query)
  assert.equal((await p.call('human-actions/decisions?task=ETP-91',{headers:{'sec-fetch-site':'cross-site'}})).status,403)
  assert.equal((await p.call('human-actions/decisions?task=ETP-91',{method:'POST'})).status,405)
  assert.deepEqual(p.opened,[])
})

test('legacy operator thread origins require a unique project job binding outside action help',async t => {
  const p = await fixture(t,{realStore:true})
  const legacy = uuid(20), ambiguous = uuid(21), help = uuid(22), thread = uuid(23), other = uuid(24), helpThread = uuid(25)
  const job = (n,sessionId,thread) => ({id:uuid(n),sessionId,thread})
  const writeJobIndex = async workspace => {
    await mkdir(join(p.state,'operator-chat'),{recursive:true})
    await writeFile(join(p.state,'operator-chat','jobs.json'),JSON.stringify({workspace,sessions:[legacy,ambiguous,help],jobs:[
      job(26,legacy,thread),job(27,ambiguous,thread),job(28,ambiguous,other),{...job(29,help,helpThread),scope:'thread',actionId:uuid(30)}
    ],actionThreads:{[uuid(30)]:{thread:helpThread,sessionId:help}}}),{mode:0o600})
  }
  const approvals = await Promise.all([legacy,ambiguous,help].map((session,index) =>
    actionAudit(p.state,80+index,{proposal:{createdBy:{session,role:'operator'}}})))
  await writeJobIndex(p.workspace)
  const history = async query => (await p.call('human-actions/decisions?'+query)).json().decisions.map(row => row.id)
  assert.deepEqual(await history('thread='+thread),[approvals[0]])
  assert.deepEqual(await history('thread='+other),[])
  assert.deepEqual(await history('thread='+helpThread),[])
  assert.deepEqual(await history('session='+legacy),[])
  await writeJobIndex('/other/project')
  assert.deepEqual(await history('thread='+thread),[])
  assert.deepEqual(await history('task=demo'),approvals)
})

test('decision history and polling revision cover actions beyond the queue history limit',async t => {
  const p = await fixture(t,{realStore:true})
  await Promise.all(Array.from({length:102},(_,index) => actionAudit(p.state,index+1,{
    decision:'rejected',proposal:{createdAt:index === 0 ? '2026-11-30T10:00:00Z' : '2026-12-01T10:00:00Z'}
  })))
  const first = (await p.call('human-actions')).json()
  assert.equal(first.actions.length,100)
  assert.equal(first.actions.some(action => action.id === uuid(1)),false)
  const history = (await p.call('human-actions/decisions?task=demo')).json().decisions
  assert.equal(history.length,102)
  assert.equal(history[0].id,uuid(1))
  await actionAudit(p.state,1,{decision:'rejected',reason:'New audited reason',proposal:{createdAt:'2026-11-30T10:00:00Z'}})
  const changed = (await p.call('human-actions')).json()
  assert.deepEqual(changed.actions,first.actions)
  assert.notEqual(changed.revision,first.revision)
  const feed = await p.call('events')
  assert.deepEqual(feed.json().humanActions,{pending:0,total:100,revision:changed.revision})
  assert.doesNotMatch(feed.text,/New audited reason/)
})

test('events carry only counts; the list is read on demand and keeps only known fields', async t => {
  const secret = record(1, {why:'SECRET REASON', payload:{argv:['echo', 'SECRET ARGUMENT'], cwd:'.'}, extra:'dropped', internal:{path:'/private'}})
  const done = record(2, {status:'done', result:{exitCode:0, actor:{user:'owner', uid:501, token:'drop'}, at:'2026-12-02T10:00:00Z', stdoutTail:'password=hunter2\nok',
    sessionId:'session:abc-1', note:'Checked by hand', nested:{drop:1}, internal:'drop'}})
  const {call, reads, workspace, state} = await fixture(t, {records:[secret, done, record(3, {id:'not-a-uuid'}), record(4, {status:'weird'})]})
  const events = await call('events', {headers:{'x-crew-request':undefined, origin:undefined, 'sec-fetch-site':undefined}})
  assert.equal(events.status, 200)
  const body = events.json()
  assert.deepEqual(Object.keys(body.humanActions).sort(), ['pending', 'revision', 'total'])
  assert.equal(body.humanActions.pending, 1)
  assert.equal(body.humanActions.total, 2)
  assert.doesNotMatch(events.text, /SECRET|hunter2/)
  assert.doesNotMatch(events.text, /cliPrefix/)

  const list = await call('human-actions')
  assert.equal(list.status, 200)
  const queue = list.json()
  assert.equal(queue.enabled, true)
  assert.equal(queue.revision, body.humanActions.revision)
  assert.deepEqual(queue.actions.map(action => action.id), [uuid(1), uuid(2)])
  assert.equal(queue.actions[0].why, 'SECRET REASON')
  assert.deepEqual(queue.actions[0].payload, {argv:['echo', 'SECRET ARGUMENT'], cwd:'.'})
  assert.deepEqual(Object.keys(queue.actions[0]).sort(), ['createdAt', 'createdBy', 'expectedProof', 'expiresAt', 'id', 'kind', 'payload', 'preconditions', 'result', 'status', 'task', 'title', 'why'])
  assert.deepEqual(queue.actions[1].result, {exitCode:0, actor:{user:'owner', uid:501}, at:'2026-12-02T10:00:00Z', stdoutTail:'password=[oculto]\nok',
    sessionId:'session:abc-1', note:'Checked by hand'})
  assert.ok(reads.every(([, args]) => args.workspace === workspace && args.state === state))
})

test('the protected list supplies only trusted copy arguments for the selected project', {skip:process.platform === 'win32'}, async t => {
  const proposed = record(1, {title:'$(untrusted)', payload:{argv:['/untrusted/node','run','another-action'],cwd:'/untrusted/workspace'},
    cliPrefix:['/untrusted/node','/untrusted/script','actions','--state-root','/untrusted/workspace']})
  const {call, projects:[project, invisible], workspace, store, reads, opened} = await fixture(t, {
    records:[proposed], projectNames:["Crew owner's other project",'hidden\u200bpath']
  })
  const before = JSON.stringify(store)
  const selected = await call('human-actions',{project})
  assert.equal(selected.status,200)
  assert.deepEqual(selected.json().cliPrefix,[process.execPath,crewScript,'actions','--state-root',project])
  assert.deepEqual((await call('human-actions')).json().cliPrefix,[process.execPath,crewScript,'actions','--state-root',workspace])
  assert.equal((await call('human-actions',{project:invisible})).json().cliPrefix,undefined)
  const refused = await call('human-actions',{project,headers:{'sec-fetch-site':'cross-site'}})
  assert.equal(refused.status,403)
  assert.equal(refused.json().cliPrefix,undefined)
  assert.ok(reads.every(([operation]) => operation === 'list'))
  assert.deepEqual(opened,[])
  assert.equal(JSON.stringify(store),before)

  proposed.expiresAt = past
  const expired = (await call('human-actions',{project})).json()
  assert.equal(expired.pending,0)
  assert.equal(expired.actions.length,1)
  assert.equal(expired.cliPrefix,undefined)
})

async function ownerBrowser(t, options = {}) {
  const saved = Object.fromEntries(markersPresent().map(name => [name,process.env[name]]))
  for (const name of Object.keys(saved)) delete process.env[name]
  t.after(() => Object.assign(process.env,saved))
  const fixtureData = await fixture(t,{realStore:true,...options})
  const {workspace,state,call} = fixtureData
  const stub = join(workspace,'provider.cjs'), bin = process.env.CREW_CLAUDE_BIN
  await writeFile(stub,`#!${process.execPath}
process.stdin.resume().on('end',() => console.log(JSON.stringify({type:'result',result:'Listo.\\nCREW_ACTION: DONE'})))`,{mode:0o700})
  process.env.CREW_CLAUDE_BIN = stub
  t.after(() => bin === undefined ? delete process.env.CREW_CLAUDE_BIN : process.env.CREW_CLAUDE_BIN = bin)
  const plain = await call('')
  assert.equal(plain.headers['set-cookie'],undefined)
  const page = await call('',{headers:{origin:undefined,'x-crew-request':undefined,
    'sec-fetch-site':'none','sec-fetch-mode':'navigate','sec-fetch-dest':'document',accept:'text/html'}})
  const cookie = page.headers['set-cookie'][0]
  assert.match(cookie,/; Path=\/projects\/[a-f\d]{16}\/human-actions; HttpOnly; SameSite=Strict$/)
  const headers = {'sec-fetch-mode':'cors','sec-fetch-dest':'empty',cookie:cookie.split(';')[0]}
  const propose = async extra => proposeHumanAction({workspace,state,createdBy:{session:'demo',role:'developer'},
    args:{task:'demo',title:'Action',why:'Verify a fixture.',kind:'manual',payload:{instructions:'Read the fixture.'},expectedProof:'Seen.',expiresAt:future,...extra}})
  const list = () => call('human-actions',{headers})
  const read = id => getHumanAction({workspace,state,id})
  const web = (which,body,extras = {}) => call('human-actions/'+which,{method:'POST',body,headers,...extras})
  const review = async (id,decision) => web('review',{id,decision,revision:(await list()).json().revision})
  return {...fixtureData,headers,list,propose,read,review,web}
}

test('a changed proposal fails review and a browser can reject without executing checks', {skip:process.platform === 'win32'}, async t => {
  const p = await ownerBrowser(t)
  const {id} = await p.propose({preconditions:[{kind:'command',cwd:'.',argv:['does-not-exist']}]})
  const revision = (await p.list()).json().revision
  await p.propose()
  assert.equal((await p.web('review',{id,decision:'reject',revision})).status,409)
  const review = await p.review(id,'reject')
  assert.equal(review.status,200)
  assert.equal(typeof review.json().targets.checks[0].error,'string')
  const response = await p.web('decide',{id,decision:'reject',token:review.json().token,note:'Declined.'})
  assert.equal(response.status,200)
  assert.equal(response.json().action.status,'rejected')
  assert.equal((await p.read(id)).result.reason,'Declined.')
  assert.equal((await p.web('decide',{id,decision:'reject',token:review.json().token})).status,409)
})

test('browser review pins the development role and the flow template before approving', {skip:process.platform === 'win32'}, async t => {
  const p = await ownerBrowser(t)
  const session = await p.propose({kind:'crew-session',payload:{session:'review-session',agent:'developer',model:'sonnet',prompt:'Review this fixture.'}})
  const review = await p.review(session.id,'run')
  assert.equal(review.status,200)
  assert.equal(review.json().targets.action.cwd,p.workspace)
  assert.match(review.json().targets.action.roleVersion,/^[a-f\d]{64}$/)
  await writeFile(join(p.state,'agents','developer.md'),'Updated role\n')
  assert.equal((await p.web('decide',{id:session.id,decision:'run',token:review.json().token})).status,409)
  assert.equal((await p.read(session.id)).status,'proposed')

  const config = {workspace:p.workspace,state:p.state,flow:'deliver',after:[],steps:[{status:'dev',agent:'developer'}]}
  await saveFlow({...config,mode:'create'})
  const flow = await p.propose({kind:'crew-flow',payload:{flow:'deliver',task:'prepare-fixture',prompt:'Prepare fixture.'}})
  const reviewedFlow = await p.review(flow.id,'run')
  assert.equal(reviewedFlow.status,200)
  assert.match(reviewedFlow.json().targets.action.flowVersion,/^[a-f\d]{64}$/)
  await saveFlow({...config,mode:'update',steps:[{...config.steps[0],instruction:'Use the updated fixture.'}]})
  assert.equal((await p.web('decide',{id:flow.id,decision:'run',token:reviewedFlow.json().token})).status,409)
  assert.equal((await p.read(flow.id)).status,'proposed')
  assert.deepEqual(p.opened,[])
})

test('browser review pins the plan pattern of an extended flow, so the approved flow starts', {skip:process.platform === 'win32'}, async t => {
  const p = await ownerBrowser(t)
  await mockDagu(t,p.state)
  await writeFile(join(p.state,'agents','reviewer.md'),'# Reviewer\n')
  await writeFile(join(p.state,'flows.json'),JSON.stringify({planned:{extends:'design',stages:['dev','review'],
    steps:{dev:{agent:'developer'},review:{agent:'reviewer'}},after:[]}}))
  const flow = await p.propose({kind:'crew-flow',payload:{flow:'planned',task:'planned-fixture',prompt:'Prepare fixture.'}})
  const review = await p.review(flow.id,'run')
  assert.equal(review.status,200)
  assert.equal((await p.web('decide',{id:flow.id,decision:'run',token:review.json().token})).status,202)
  await p.drain()
  const result = await p.read(flow.id)
  assert.equal(result.status,'done',result.result?.reason)
})

test('DEV drain preserves in-flight writes and keeps reads until the listener closes',async t => {
  let release, started
  const waiting = new Promise(resolve => { release = resolve })
  const entered = new Promise(resolve => { started = resolve })
  const p = await fixture(t,{records:[record(1)],open:async () => {
    started()
    return waiting
  }})
  const previous = p.post({id:uuid(1),decision:'run'})
  await entered
  const drain = p.drain()
  try {
    const [read,write] = await Promise.all([p.call('events'),p.post({id:uuid(1),decision:'reject'})])
    assert.equal(read.status,200)
    assert.equal(write.status,503)
    assert.equal(write.headers.connection,'close')
  } finally { release({opened:true}) }
  assert.equal((await previous).status,200)
  await drain
  await assert.rejects(p.call('events'))
})

test('a crew-session keeps only a well-formed pinned target from the record; other kinds and payload look-alikes never pass', async t => {
  const target = {adapter:'etendo', cwd:'/work/project/worktrees/ETP-1', extra:'drop'}
  const session = {session:'ETP-2', agent:'developer', model:'sonnet', prompt:'x', sessionTarget:{adapter:'fake', cwd:'/fake'}}
  const {call} = await fixture(t, {records:[
    record(1, {kind:'crew-session', payload:session, sessionTarget:target}),
    record(2, {kind:'command', sessionTarget:{adapter:'generic', cwd:'/work'}}),
    record(3, {kind:'crew-session', payload:session, sessionTarget:{adapter:'generic', cwd:'relative/dir'}}),
    record(4, {kind:'crew-session', payload:session, sessionTarget:{adapter:'bad adapter;rm', cwd:'/work'}}),
    record(5, {kind:'crew-session', payload:session, sessionTarget:'/work'}),
    record(6, {kind:'crew-session', payload:session}),
    record(7, {kind:'crew-flow', payload:{flow:'f', task:'T-1', prompt:'x'}, sessionTarget:{adapter:'generic', cwd:'/work'}}),
  ]})
  const actions = (await call('human-actions')).json().actions
  assert.deepEqual(actions[0].sessionTarget, {adapter:'etendo', cwd:'/work/project/worktrees/ETP-1'})
  assert.deepEqual(actions[0].payload, session)
  for (const index of [1, 2, 3, 4, 5, 6]) assert.equal('sessionTarget' in actions[index], false, 'record ' + (index + 1))
})

test('result actors are mapped from the store shape and unknown or malformed result fields never pass', async t => {
  const odd = [
    record(1, {status:'done', result:{exitCode:0, actor:{user:'owner', uid:null}, at:'2026-12-02T10:00:00Z', stdoutTail:''}}),
    record(2, {status:'failed', result:{exitCode:999, actor:'root', at:7, stdoutTail:7, reason:{x:1}, sessionId:'bad id;rm', note:5}}),
    record(3, {status:'rejected', result:{exitCode:null, actor:{user:'crew', uid:-4}, at:'2026-12-02T11:00:00Z', stdoutTail:'', reason:'not needed'}}),
    record(4, {status:'done', result:'text'}),
  ]
  const {call} = await fixture(t, {records:odd})
  const results = (await call('human-actions')).json().actions.map(action => action.result)
  assert.deepEqual(results[0], {exitCode:0, actor:{user:'owner', uid:null}, at:'2026-12-02T10:00:00Z', stdoutTail:''})
  assert.deepEqual(results[1], {exitCode:null, actor:{user:'root', uid:null}, at:'', stdoutTail:''})
  assert.deepEqual(results[2], {exitCode:null, actor:{user:'crew', uid:null}, at:'2026-12-02T11:00:00Z', stdoutTail:'', reason:'not needed'})
  assert.equal(results[3], null)
})

test('history is bounded but every proposed, approved and running action is always kept', async t => {
  const finished = Array.from({length:130}, (_, index) => record(1000 + index, {status:'done', task:'old',
    result:{exitCode:0, actor:{user:'owner', uid:1}, at:'2026-12-02T10:00:00Z', stdoutTail:''}}))
  const open = [record(1, {status:'proposed'}), record(2, {status:'approved'}), record(3, {status:'running'}), record(4, {expiresAt:past})]
  // The oldest open actions sit behind more than a hundred finished ones.
  const {call} = await fixture(t, {records:[...finished.slice(0, 60), ...open, ...finished.slice(60)]})
  const events = (await call('events', {headers:{'x-crew-request':undefined, origin:undefined, 'sec-fetch-site':undefined}})).json()
  const queue = (await call('human-actions')).json()
  assert.equal(queue.actions.length, 104)
  assert.equal(queue.omitted, 30)
  for (const item of open) assert.ok(queue.actions.some(action => action.id === item.id), item.id)
  assert.equal(queue.actions.filter(action => action.status === 'done').length, 100)
  assert.deepEqual(queue.actions.filter(action => action.status === 'done').map(action => action.id), finished.slice(0, 100).map(action => action.id))
  assert.equal(events.humanActions.total, 104)
  assert.equal(events.humanActions.revision, queue.revision)
})

test('an unreadable store is reported as unavailable, never as an empty or missing queue', async t => {
  const {call, post, opened} = await fixture(t, {failList:true})
  const events = (await call('events', {headers:{'x-crew-request':undefined, origin:undefined, 'sec-fetch-site':undefined}})).json()
  assert.equal('humanActions' in events, false)
  const list = await call('human-actions')
  assert.equal(list.status, 503)
  assert.deepEqual(list.json(), {error:'No se pudo leer la cola de acciones.'})
  assert.equal((await post({id:uuid(1), decision:'run'})).status, 404)
  assert.equal(opened.length, 0)
})

test('a real browser is never refused for its user agent or ordinary extra headers', async t => {
  const {call, post} = await fixture(t, {records:[record(1)]})
  const browser = {'user-agent':'Mozilla/5.0 (Macintosh) AppleWebKit/605 Chrome/130 Safari/537 Claude Codex mcp', 'x-requested-with':'extension', 'accept-language':'es-AR'}
  assert.equal((await call('human-actions', {headers:browser})).status, 200)
  assert.equal((await post({id:uuid(1), decision:'run'}, browser)).status, 200)
})

test('reads and handoffs accept only the strict same-origin browser request', async t => {
  const {call, post, opened} = await fixture(t, {records:[record(1)]})
  const refused = [
    {'x-crew-request':undefined}, {'x-crew-request':'approval'}, {'x-crew-request':'project-session'},
    {'sec-fetch-site':undefined}, {'sec-fetch-site':'cross-site'}, {'sec-fetch-site':'same-site'}, {'sec-fetch-site':'none'},
    {origin:'https://example.invalid'}, {origin:'http://127.0.0.1:1'},
  ]
  for (const headers of refused) assert.equal((await call('human-actions', {headers})).status, 403, JSON.stringify(headers))
  assert.equal((await call('human-actions', {headers:{origin:undefined}})).status, 200)
  for (const headers of [...refused, {origin:undefined}, {'content-type':'text/plain'}, {'content-type':'application/x-www-form-urlencoded'}, {'content-type':undefined}])
    assert.equal((await post({id:uuid(1), decision:'run'}, headers)).status, 403, JSON.stringify(headers))
  assert.equal(opened.length, 0)
  assert.equal((await call('human-actions', {method:'POST', body:{}})).status, 405)
  assert.equal((await call('human-actions/terminal', {headers:{'content-type':'application/json'}})).status, 405)
  for (const path of ['human-actions/run', 'human-actions/approve', 'human-actions/reject', 'human-actions/' + uuid(1), 'human-actions?task=demo'])
    assert.notEqual((await call(path, {method:'POST', body:{id:uuid(1)}})).status, 200, path)
  assert.equal(opened.length, 0)
})

test('the handoff takes a validated ID and decision only, and never changes or runs the action', async t => {
  const {post, opened, store, reads, workspace, state} = await fixture(t, {records:[record(1), record(2, {kind:'manual', payload:{instructions:'Do it'}}), record(3, {expiresAt:past}),
    record(4, {status:'running'}), record(5, {status:'done'}), record(6, {status:'rejected'})]})
  const before = JSON.stringify(store)
  for (const body of [
    '', 'not json', '[]', 'null', '7', '{}', {id:uuid(1)}, {decision:'run'}, {id:uuid(1), decision:'approve'}, {id:uuid(1), decision:'done'}, {id:uuid(1), decision:'RUN'},
    {id:uuid(1), decision:'run', payload:{argv:['id']}}, {id:uuid(1), decision:'run', by:'owner'}, {id:'A' + uuid(1).slice(1), decision:'run'},
    {id:uuid(1) + '; id', decision:'run'}, {id:['x'], decision:'run'}, {id:1, decision:'run'}, {id:'../' + uuid(1), decision:'run'}, {id:uuid(1), decision:['run']},
  ]) assert.equal((await post(body)).status, 400, JSON.stringify(body))
  assert.equal((await post('x'.repeat(5000))).status, 413)
  assert.equal(opened.length, 0)
  assert.equal((await post({id:uuid(99), decision:'run'})).status, 404)
  for (const number of [3, 4, 5, 6]) assert.equal((await post({id:uuid(number), decision:'run'})).status, 409, 'action ' + number)
  assert.equal(opened.length, 0)

  const ok = await post({id:uuid(1), decision:'reject'})
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json(), {opened:true})
  assert.deepEqual(opened, [{workspace, id:uuid(1), decision:'reject'}])
  assert.deepEqual(Object.keys(opened[0]).sort(), ['decision', 'id', 'workspace'])
  assert.equal(JSON.stringify(store), before)
  assert.ok(reads.filter(([kind]) => kind === 'get').every(([, args]) => args.workspace === workspace && args.state === state &&
    Object.keys(args).sort().join() === 'id,state,workspace'))
  assert.equal((await post({id:uuid(2), decision:'run'})).status, 200)
  assert.deepEqual(opened.at(-1), {workspace, id:uuid(2), decision:'run'})
})

test('a repeated or concurrent handoff is refused and a failure gives the manual command', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let attempts = 0
  const {post, opened} = await fixture(t, {records:[record(1), record(2), record(3)], open:async () => {
    attempts++
    if (attempts === 1) await gate
    if (attempts === 2) throw new TerminalUnavailable('unsupported', 'No terminal')
    return {opened:true}
  }})
  const first = post({id:uuid(1), decision:'run'})
  while (!opened.length) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await post({id:uuid(2), decision:'run'})).status, 429)
  assert.equal((await post({id:uuid(1), decision:'reject'})).status, 429)
  release()
  assert.equal((await first).status, 200)
  assert.equal((await post({id:uuid(1), decision:'run'})).status, 429)

  const failed = await post({id:uuid(3), decision:'run'})
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.json(), {error:'No se pudo abrir una terminal local.', code:'unsupported', manual:`crew actions run ${uuid(3)}`})
  assert.equal((await post({id:uuid(3), decision:'reject'})).status, 200)
})

test('the page uses guarded review and decision routes and keeps the terminal fallback', async t => {
  const {link} = await fixture(t)
  const html = await (await fetch(link)).text()
  assert.match(html, /async function requestHumanTerminal\(event, action, decision\) \{\s*if \(!event\.isTrusted/)
  assert.match(html, /id="actions-nav"/)
  const block = html.slice(html.indexOf('// human-actions:start'), html.indexOf('// human-actions:end'))
  assert.ok(block.length > 1000)
  assert.doesNotMatch(block, /innerHTML|insertAdjacentHTML|outerHTML|document\.write|eval\(|new Function/)
  assert.deepEqual([...block.matchAll(/fetch\('([^']+)'/g)].map(match => match[1]).sort(), ['human-actions','human-actions/','human-actions/terminal'])
  assert.deepEqual([...new Set([...block.matchAll(/requestHumanAction\('([^']+)'/g)].map(match => match[1]))].sort(), ['decide','retry','review'])
})
