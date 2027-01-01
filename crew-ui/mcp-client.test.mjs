// `crew mcp`: the MCP server for agents Crew did not launch, spoken to over stdio.
import assert from 'node:assert/strict'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdir,mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {declareDaguService} from './dagu-external.mjs'
import {advanceFlows,flowViews,recordBrowserDecisions,saveFlow,startFlow} from './flows.mjs'
import {createHandler} from './mcp-crew.mjs'

const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CREW_')))
const sentinel = 'sentinel-private-9d41c7'
const secret = 'sentinel-Dagu-password-7f3a9c'
const outside = 'outside-agent'

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-mcp-client-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  execFileSync(process.execPath,[cli,'init'],{cwd:workspace,env:cleanEnv,stdio:'pipe'})
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer']) await writeFile(join(state,'agents',role+'.md'),'# Fixture')
  await saveFlow({workspace,state,flow:'delivery',mode:'create',after:[],steps:[
    {status:'dev',agent:'developer',instruction:'Private instruction '+sentinel},
    {status:'review',agent:'reviewer',onRejected:'dev'}]})
  const record = async task => JSON.parse(await readFile(join(state,'flows',task+'.json'),'utf8'))
  const edit = async (task,change) => writeFile(join(state,'flows',task+'.json'),JSON.stringify({...await record(task),...change}))
  return {workspace,state,record,edit}
}

async function connect(t,p,env = {}) {
  const child = spawn(process.execPath,[cli,'mcp','--state-root',p.workspace],{cwd:tmpdir(),env:{...cleanEnv,...env},stdio:['pipe','pipe','pipe']})
  t.after(() => child.kill('SIGKILL'))
  const waiting = new Map()
  const transcript = []
  let errors = ''
  child.stderr.setEncoding('utf8').on('data',chunk => { errors += chunk })
  createInterface({input:child.stdout}).on('line',line => {
    transcript.push(line)
    const message = JSON.parse(line)
    waiting.get(message.id)?.resolve(message)
  })
  child.on('close',code => { for (const {reject} of waiting.values()) reject(Error(`crew mcp exited ${code}: ${errors}`)) })
  let next = 0
  const request = (method,params) => new Promise((resolve,reject) => {
    const id = ++next
    waiting.set(id,{resolve,reject})
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
  })
  const call = async (name,args) => {
    const {result} = await request('tools/call',{name,...(args === undefined ? {} : {arguments:args})})
    const [{text}] = result.content
    return result.isError ? {error:text} : {value:JSON.parse(text),text}
  }
  const initialized = await request('initialize',{protocolVersion:'2024-11-05',capabilities:{}})
  return {child,request,call,initialized,transcript,raw:line => child.stdin.write(line+'\n')}
}

const start = (client,task,extra = {}) => client.call('crew_start_flow',{flow:'delivery',task,prompt:'Do '+sentinel,...extra})
// The scheduler's index of open runs is not a flow record.
const flowFiles = p => readdir(join(p.state,'flows')).then(names => names.filter(name => name !== 'active'),
  error => { if (error.code === 'ENOENT') return []; throw error })
const queued = p => readdir(join(p.state,'scheduler','pending')).catch(error => { if (error.code === 'ENOENT') return []; throw error })

test('it initializes and lists exactly two tools, whatever the environment says',async t => {
  const p = await project(t)
  const client = await connect(t,p,{CREW_MCP_MODE:'operator',CREW_MCP_OPERATOR_SCOPE:'global',CREW_MCP_ETENDO:'1',
    CREW_MCP_CHAT_SESSION:'11111111-1111-4111-8111-111111111111',CREW_MCP_TICKET:'sample-1',CREW_MCP_SHOW_RETRY:'1',
    CREW_MCP_WORKSPACE:tmpdir(),CREW_MCP_STATE:tmpdir(),CREW_SESSION:'sample-1',CREW_AGENT:'supervisor',CREW_STATE_ROOT:tmpdir()})
  assert.equal(client.initialized.result.serverInfo.name,'crew')
  // The same mode through createHandler: identity and project options do not widen it.
  const handle = createHandler({workspace:p.workspace,state:p.state,mode:'client',etendo:true,ticket:'sample-1',chatSession:'x',env:{CREW_MCP_SHOW_RETRY:'1'}})
  assert.deepEqual((await handle({id:1,method:'tools/list'})).result.tools.map(tool => tool.name),['crew_flows','crew_start_flow'])
  assert.equal(client.initialized.result.protocolVersion,'2024-11-05')
  const {result} = await client.request('tools/list',{mode:'operator'})
  assert.deepEqual(result.tools.map(tool => tool.name),['crew_flows','crew_start_flow'])
  for (const tool of result.tools) assert.equal(tool.inputSchema.additionalProperties,false)
  assert.deepEqual(Object.keys(result.tools[1].inputSchema.properties),['flow','task','prompt','model'])
  assert.deepEqual((await client.request('ping')).result,{})
  assert.equal((await client.request('resources/list')).error.code,-32601)
  // Malformed lines and notifications neither stop the server nor start anything.
  client.raw('not json')
  client.raw('null')
  client.raw(JSON.stringify({jsonrpc:'2.0',method:'tools/call',params:{name:'crew_start_flow',arguments:{flow:'delivery',task:'sample-9',prompt:'x'}}}))
  assert.deepEqual((await client.request('ping')).result,{})
  assert.deepEqual(await flowFiles(p),[])
})

test('every other tool is refused and changes nothing',async t => {
  const p = await project(t)
  const names = new Set(['crew_status','crew_save_flow','crew_retry_flow','crew_recover_flow','crew_authorize_flow_retry',
    'crew_set_flow_after','human_action_propose','crew_schedule_current','crew_schedule_new','ui_snapshot','ui_select_ticket',
    'ui_select_session','ui_set_live','ui_set_task_status','crew_list_threads','crew_read_thread','crew_ask_thread',
    'crew_start_session','crew_continue_session','crew_start_project_session','crew_continue_project_session',
    'crew_read_session','crew_create_worktree','crew_relocate_session','crew_clear_stale_task','crew_board_snapshot',
    'crew_board_submit_review','unknown','','toString'])
  // Anything another mode can list stays covered as tools are added.
  for (const [mode,etendo] of [['operator',false],['operator',true],['supervisor',false],['flow',false],['steward',true]]) {
    const handle = createHandler({workspace:p.workspace,state:p.state,mode,etendo,ticket:'sample-1',env:{CREW_MCP_SHOW_RETRY:'1'}})
    for (const tool of (await handle({id:1,method:'tools/list'})).result.tools) names.add(tool.name)
  }
  names.delete('crew_start_flow')
  const before = (await readdir(p.state,{recursive:true})).sort()
  const client = await connect(t,p,{CREW_MCP_MODE:'operator'})
  for (const name of names) {
    const refused = await client.call(name,{task:'sample-1',flow:'delivery',mode:'operator',confirmed:true})
    assert.equal(refused.error,'Unknown tool. This server only has crew_flows and crew_start_flow.',name)
  }
  assert.equal((await client.call(undefined,{})).error,'Unknown tool. This server only has crew_flows and crew_start_flow.')
  assert.deepEqual((await readdir(p.state,{recursive:true})).sort(),before)
})

test('the command takes only a state root',async t => {
  const p = await project(t)
  const run = args => spawnSync(process.execPath,[cli,'mcp',...args],{cwd:p.workspace,env:cleanEnv,encoding:'utf8',input:'',timeout:20000})
  for (const args of [[],['--state-root',p.workspace,'--claude'],['--state-root',p.workspace,'operator'],['--claude']]) {
    const result = run(args)
    assert.notEqual(result.status,0,args.join(' '))
    assert.equal(result.stdout,'')
    assert.match(result.stderr,/Usage: crew mcp --state-root <path>/)
  }
  const ok = run(['--state-root',p.workspace])
  assert.equal(ok.status,0,ok.stderr)
  assert.equal(ok.stdout,'')
  // It is not an agent run: it leaves no session in the project's log.
  assert.doesNotMatch(await readFile(join(p.state,'live.log'),'utf8').catch(() => ''),/ mcp /)
})

test('a start only reserves the run, marked as from an outside agent, and the scheduler starts it',async t => {
  const p = await project(t)
  const engine = await mockDagu(t,p.state)
  const client = await connect(t,p,{CREW_DAGU_URL:'http://127.0.0.1:1',CREW_DAGU_USERNAME:'owner',CREW_DAGU_PASSWORD:secret})
  const started = await start(client,'sample-1',{model:'opus'})
  assert.equal(started.error,undefined)
  assert.equal(started.value.status,'starting')
  assert.equal(started.value.startedBy,outside)
  assert.deepEqual(await queued(p),[])
  assert.equal(engine.starts.length,0)
  const reserved = await p.record('sample-1')
  assert.equal(reserved.source,outside)
  assert.equal(reserved.model,'opus')
  assert.equal(reserved.dagu.service,'unassigned')

  await advanceFlows(p.state)
  const [view] = await flowViews(p.state)
  assert.equal(view.status,'queued')
  assert.equal(engine.starts.length,1)
  assert.equal((await p.record('sample-1')).dagu.service,'private')
  assert.equal((await p.record('sample-1')).source,outside)
  assert.equal(view.timeline[0].event,'starting')
  assert.equal(view.timeline[0].source,outside)
  assert.equal((await queued(p)).length,1)
  const status = await client.call('crew_flows',{task:'sample-1'})
  assert.equal(status.value.runs[0].status,'queued')
  assert.equal(status.value.runs[0].startedBy,outside)
  for (const line of client.transcript) assert.ok(!line.includes(secret))
})

test('crew_flows answers only bounded status',async t => {
  const p = await project(t)
  const client = await connect(t,p)
  await start(client,'sample-1')
  await start(client,'sample-2')
  await p.edit('sample-1',{status:'approval',handoff:'handoff '+sentinel,prompt:'prompt '+sentinel,ownerFeedback:sentinel,
    evidence:{summary:sentinel},approval:{action:'merge',target:sentinel,commit:'a'.repeat(40),summary:sentinel,risk:sentinel}})
  await p.edit('sample-2',{status:'blocked',reason:'CREW_RESULT: BLOCKED',handoff:sentinel})
  const {value,text} = await client.call('crew_flows',{})
  assert.deepEqual(value.flows,[{flow:'delivery',stages:[{stage:'dev',role:'developer'},{stage:'review',role:'reviewer'}]}])
  const runs = Object.fromEntries(value.runs.map(run => [run.task,run]))
  assert.deepEqual(Object.keys(runs).sort(),['sample-1','sample-2'])
  const {updatedAt,...blocked} = runs['sample-2']
  assert.ok(Date.parse(updatedAt))
  assert.deepEqual(blocked,{task:'sample-2',flow:'delivery',status:'blocked',step:1,stages:2,stage:'dev',role:'developer',
    reason:'CREW_RESULT: BLOCKED',startedBy:outside})
  assert.equal(runs['sample-1'].status,'approval')
  for (const hidden of [sentinel,p.workspace,'a'.repeat(40)]) assert.ok(!text.includes(hidden),hidden)
  const one = await client.call('crew_flows',{task:'sample-2'})
  assert.deepEqual(one.value.runs.map(run => run.task),['sample-2'])
  assert.deepEqual((await client.call('crew_flows',{task:'sample-404'})).value.runs,[])
  assert.equal((await client.call('crew_flows')).value.runs.length,2)
  for (const args of [null,[],{task:'../x'},{task:7},{verbose:true},{task:'sample-1',mode:'operator'}])
    assert.equal((await client.call('crew_flows',args)).error,'Invalid crew_flows arguments',JSON.stringify(args))
})

test('crew_flows bounds the number of runs, newest unfinished first',async t => {
  const p = await project(t)
  const client = await connect(t,p)
  await start(client,'sample-1')
  const template = await p.record('sample-1')
  for (let i = 0; i < 40; i++) await writeFile(join(p.state,'flows',`old-${i}.json`),
    JSON.stringify({...template,task:`old-${i}`,session:`old-${i}`,status:'completed',updatedAt:new Date(Date.now()+i*1000).toISOString()}))
  const {value} = await client.call('crew_flows',{})
  assert.equal(value.runs.length,30)
  assert.equal(value.omittedRuns,11)
  assert.equal(value.runs[0].task,'sample-1')
  assert.equal(value.runs[1].task,'old-39')
})

test('crew_start_flow validates as the operator does, and refuses without private detail',async t => {
  const p = await project(t)
  const client = await connect(t,p)
  const good = {flow:'delivery',task:'sample-1',prompt:'Do it'}
  for (const args of [undefined,null,[],{},{...good,board:{}},{...good,source:'operator'},{...good,etendo:false},{...good,mode:'operator'},
    {...good,task:7},{...good,model:null},{...good,flow:['delivery']}])
    assert.equal((await client.call('crew_start_flow',args)).error,'Invalid crew_start_flow arguments',JSON.stringify(args))
  for (const [args,message] of [
    [{...good,task:'sample-1-dev'},'Invalid flow launch'],
    [{...good,task:'../x'},'Invalid flow launch'],
    [{...good,prompt:''},'Invalid flow launch'],
    [{...good,prompt:'x'.repeat(1801)},'Invalid flow launch'],
    [{...good,model:'gpt'},'Invalid flow launch'],
    [{...good,flow:'absent'},'Invalid flow definition'],
    [{...good,flow:'__proto__'},'Invalid flow definition'],
  ]) assert.equal((await client.call('crew_start_flow',args)).error,message,JSON.stringify(args))
  assert.deepEqual(await flowFiles(p),[])
  assert.equal((await start(client,'sample-1')).error,undefined)
  assert.equal((await start(client,'sample-1')).error,'Task or session already reserved by a flow')
  await rm(join(p.state,'agents','reviewer.md'))
  assert.equal((await start(client,'sample-2')).error,'Unknown or mismatched flow role or status')
  // Unexpected failures can carry paths or file content. Only a fixed message leaves.
  await writeFile(join(p.state,'flows.json'),'{"'+sentinel)
  const generic = 'Crew could not complete the request. Check the Crew page or ask the project owner.'
  assert.equal((await start(client,'sample-3')).error,generic)
  assert.equal((await client.call('crew_flows',{})).error,generic)
})

test('an outside agent cannot start a design that needs its issue, and is told how one starts',async t => {
  const p = await project(t)
  await writeFile(join(p.state,'flows.json'),JSON.stringify({planned:{extends:'design',stages:['design','dev'],after:[]}}))
  const config = join(p.state,'config.json')
  const current = JSON.parse(await readFile(config,'utf8').catch(() => '{}'))
  await writeFile(config,JSON.stringify({...current,issues:{provider:'github',repo:'acme/app'}}))
  const client = await connect(t,p)
  const refused = await client.call('crew_start_flow',{flow:'planned',task:'sample-1',prompt:'Design it'})
  assert.equal(refused.error,'A design of this project is published to its issue, so it starts from a requirement: ' +
    'ask the project owner to use Nueva tarea on the Crew page')
  // crew_new_task is the operator's: this server does not have it.
  assert.doesNotMatch(refused.error,/crew_new_task/)
  assert.deepEqual(await flowFiles(p),[])
})

test('on a server that takes no decisions an outside agent starts no design, and still starts other flows',async t => {
  const p = await project(t)
  await writeFile(join(p.state,'flows.json'),JSON.stringify({planned:{extends:'design',stages:['design','dev'],after:[]},
    delivery:[{status:'dev',agent:'developer'},{status:'review',agent:'reviewer',onRejected:'dev'}]}))
  await recordBrowserDecisions(p.state,false)
  const client = await connect(t,p)
  const refused = await client.call('crew_start_flow',{flow:'planned',task:'sample-1',prompt:'Design it'})
  assert.match(refused.error,/does not accept decisions from the browser.*CREW_UI_APPROVALS=1/)
  assert.deepEqual(await flowFiles(p),[])
  assert.equal((await start(client,'sample-2')).error,undefined)
})

test('an outside agent sees a waiting design and cannot answer, approve or discard it',async t => {
  const p = await project(t)
  await writeFile(join(p.state,'flows.json'),JSON.stringify({planned:{extends:'design',stages:['design','dev'],after:[]}}))
  const client = await connect(t,p)
  assert.equal((await client.call('crew_start_flow',{flow:'planned',task:'sample-1',prompt:'Design it'})).error,undefined)
  await p.edit('sample-1',{status:'waiting-human',humanWait:{planReady:true,message:sentinel,summary:sentinel}})
  const before = await p.record('sample-1')
  const {value,text} = await client.call('crew_flows',{task:'sample-1'})
  assert.equal(value.runs[0].status,'waiting-human')
  assert.ok(!text.includes(sentinel))
  for (const name of ['crew_answer','crew_answer_design','crew_approve','crew_approve_plan','crew_publish_design',
    'crew_restore_design','crew_discard','crew_discard_design','crew_new_task']) {
    const reply = await client.call(name,{task:'sample-1',action:'approve',confirmed:true})
    assert.equal(reply.error,'Unknown tool. This server only has crew_flows and crew_start_flow.',name)
  }
  assert.deepEqual(await p.record('sample-1'),before)
})

test('the refusal of a status the design cannot start from reaches the outside agent',async t => {
  const p = await project(t)
  await writeFile(join(p.state,'flows.json'),JSON.stringify({planned:{extends:'design',stages:['design','dev'],after:[]}}))
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({transitions:{unset:['dev'],design:['dev']}}))
  const client = await connect(t,p)
  const refused = await client.call('crew_start_flow',{flow:'planned',task:'sample-1',prompt:'Design it'})
  assert.match(refused.error,/^Transición no permitida por el proyecto: \S+ → design\.$/)
  assert.deepEqual(await flowFiles(p),[])
})

test('an Etendo project keeps the worktree check of its operator',async t => {
  const p = await project(t)
  await mkdir(join(p.workspace,'bin','crew-ui'),{recursive:true})
  await writeFile(join(p.workspace,'bin','crew-ui','entry.mjs'),'')
  const client = await connect(t,p,{CREW_MCP_ETENDO:'0'})
  assert.ok((await start(client,'ETP-1')).error)
  assert.deepEqual(await flowFiles(p),[])
})

test('a project accepts at most three unfinished flows from outside agents',async t => {
  const p = await project(t)
  await mockDagu(t,p.state)
  // The operator's own flows do not count.
  await startFlow({workspace:p.workspace,state:p.state,flow:'delivery',task:'owner-1',prompt:'Owner work'})
  const client = await connect(t,p)
  for (const task of ['sample-1','sample-2','sample-3']) assert.equal((await start(client,task)).error,undefined,task)
  const limit = /already has 3 unfinished flows started by outside agents\. Nothing was started/
  assert.match((await start(client,'sample-4')).error,limit)
  assert.equal((await flowFiles(p)).length,4)
  await p.edit('sample-1',{status:'blocked'})
  assert.match((await start(client,'sample-4')).error,limit)
  // Another connection of the same project shares the count.
  assert.match((await start(await connect(t,p),'sample-4')).error,limit)
  await p.edit('sample-1',{status:'completed'})
  assert.equal((await start(client,'sample-4')).error,undefined)
})

test('simultaneous starts never pass the limit',async t => {
  const p = await project(t)
  const clients = await Promise.all(Array.from({length:5},() => connect(t,p)))
  const results = await Promise.all(clients.map((client,i) => start(client,`sample-${i}`)))
  const accepted = results.filter(result => !result.error).length
  assert.ok(accepted >= 1 && accepted <= 3,String(accepted))
  assert.equal((await flowFiles(p)).length,accepted)
})

// Keep last: the held external settings live as long as this process.
test('with an external Dagu known only to the UI process, the run waits for that server',async t => {
  const p = await project(t)
  const engine = await mockDagu(t,p.state)
  const home = join(p.state,'scheduler','dagu')
  const {port,password} = JSON.parse(await readFile(join(home,'connection.json'),'utf8'))
  await rm(home,{recursive:true})
  // Reserved before any server has declared which Dagu the project uses.
  const client = await connect(t,p)
  assert.equal((await start(client,'sample-1')).error,undefined)
  Object.assign(process.env,{CREW_DAGU_URL:'http://127.0.0.1:'+port,CREW_DAGU_USERNAME:'crew',CREW_DAGU_PASSWORD:password})
  declareDaguService(p.state)
  assert.equal((await start(client,'sample-2')).error,undefined)
  assert.equal(engine.starts.length,0)
  await advanceFlows(p.state)
  assert.equal(engine.starts.length,2)
  for (const task of ['sample-1','sample-2']) {
    const run = await p.record(task)
    assert.equal(run.status,'queued')
    assert.equal(run.dagu.service,'external')
  }
  assert.equal((await client.call('crew_flows',{})).value.runs.length,2)
  await assert.rejects(readdir(home),{code:'ENOENT'})
  for (const line of client.transcript) assert.ok(!line.includes(password))
})
