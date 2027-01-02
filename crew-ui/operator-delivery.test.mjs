import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chmod,mkdir,mkdtemp,readFile,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {git} from '../factory/src/github.js'
import {createHandler} from './mcp-crew.mjs'
import {area,runOperatorJobTurn,writeJson} from './operator.mjs'
import {checkDeliveryFlow,operatorDelivery} from './operator-delivery.mjs'
import {deliveryChoices} from './flows.mjs'
import {workflow} from './task-status.mjs'

const mandate = {engine:'factory',commit:'local'}
const policy = {operatorDelivery:mandate,task:{
  scope:{allow:['src/**'],protected:['tests/**']},checks:[['node','verify.mjs']],
}}
const dev = {agent:'developer',status:'dev',engine:'factory'}

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-delivery-')))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  await mkdir(area(state),{recursive:true})
  return {workspace,state,path:join(state,'factory.json')}
}

test('local delivery is an exact owner opt-in and fails closed for unsafe files',async t=>{
  const {state,path} = await project(t)
  assert.equal(await operatorDelivery(state),null)
  await writeJson(path,{task:policy.task})
  assert.equal(await operatorDelivery(state),null)
  for (const opt of [null,true,{...mandate,commit:'push'},{...mandate,bypass:true}]) {
    await writeJson(path,{operatorDelivery:opt})
    await assert.rejects(operatorDelivery(state),/operatorDelivery/)
  }
  for (const integration of [null,true,[],['pr','pr'],['merge'],['../command'],['ok',3],Array.from({length:12},(_,i)=>'s'+i)]) {
    await writeJson(path,{operatorDelivery:{...mandate,integration}})
    await assert.rejects(operatorDelivery(state),/operatorDelivery/)
  }
  await writeJson(path,policy)
  assert.deepEqual(await operatorDelivery(state),mandate)
  await chmod(path,0o666)
  await assert.rejects(operatorDelivery(state),/operatorDelivery/)
  await chmod(path,0o600)
  await rename(path,path+'.real')
  await symlink(path+'.real',path)
  await assert.rejects(operatorDelivery(state),/operatorDelivery/)
})

test('only owner-configured Factory checks may follow the Factory stage',async t=>{
  const {state,path} = await project(t)
  await writeJson(path,policy)
  const local = {status:'qa',agent:'qa',engine:'local'}
  const check = steps => checkDeliveryFlow(state,{steps,after:[]})
  const command = argv => writeJson(join(state,'workflow.json'),{localStages:{qa:argv}})
  await command(['node','different.mjs'])
  await assert.rejects(check([dev,local]),/configured/)
  await command(policy.task.checks[0])
  await check([dev,local])
  const saved = {steps:[dev,local],after:[]}
  await checkDeliveryFlow(state,saved,{qa:policy.task.checks[0]})
  await assert.rejects(checkDeliveryFlow(state,saved,{qa:['node','other.mjs']}),/configured/)
  await assert.rejects(checkDeliveryFlow(state,saved,{}),/configured/)
  await assert.rejects(check([local,dev]),/first/)
  await assert.rejects(check([dev,{...local,plan:true}]),/only/)
  await assert.rejects(check([dev,{...local,fallback:true}]),/only/)
  await assert.rejects(check([dev,{...dev,engine:undefined}]),/configured/)
  await assert.rejects(checkDeliveryFlow(state,{steps:[dev],after:['token-saver']}),/after/)
  await writeJson(path,{operatorDelivery:mandate,task:{files:['src/app.js'],checks:policy.task.checks}})
  await assert.rejects(check([dev]),/task\.scope/)
})

test('a launch marker alone never grants delivery to other MCP roles or an unproven PID',async t=>{
  const {workspace,state,path} = await project(t)
  await writeJson(path,policy)
  for (const extra of [{},{etendo:true},{mode:'steward'},{mode:'flow',ticket:'job'},{scope:'thread'}]) {
    const env = {CREW_MCP_OPERATOR_DELIVERY:'factory',CREW_MCP_OPERATOR_SCOPE:extra.scope ?? 'global'}
    const handle = createHandler({workspace,state,env,...extra})
    assert.deepEqual((await handle({id:1,method:'tools/list'})).result.tools,[])
    for (const name of ['crew_commit_flow','crew_save_flow','crew_ask_thread','crew_run_flow_chain','crew_continue_flow_chain'])
      assert.equal((await handle({id:2,method:'tools/call',params:{name}})).result.isError,true)
  }
})

test('the owner pins all local integration steps, in order and without agent fallback',async t=>{
  const {state,path} = await project(t)
  const integration = ['pr','acceptance','integrate']
  const localStages = Object.fromEntries(integration.map(key=>[key,['node',key+'.mjs']]))
  const local = integration.map(status=>({status,agent:'developer',engine:'local'}))
  await writeJson(path,{...policy,operatorDelivery:{...mandate,integration}})
  await writeJson(join(state,'workflow.json'),{labels:{dev:'Build',pr:'Open',acceptance:'Check',integrate:'Merge'},localStages})
  const check = (steps,pinned=localStages)=>checkDeliveryFlow(state,{steps,after:[]},pinned)
  assert.deepEqual((await check([dev,...local])).integration,integration)
  for (const steps of [[dev],[dev,...local.slice(1)],[dev,...local.toReversed()],[dev,...local,local[0]],
    [dev,{...local[0],fallback:true},...local.slice(1)],[dev,{...local[0],engine:'factory'},...local.slice(1)]])
    await assert.rejects(check(steps))
  await assert.rejects(check([dev,...local],{...localStages,pr:['node','other.mjs']}))
})

test('delivery stage choices reflect the current workflow and installed roles',async t=>{
  const {workspace,state} = await project(t)
  for (const role of ['developer','reviewer','supervisor','operator']) await writeJson(join(state,'agents',role+'.md'),{})
  const {stages} = await deliveryChoices(workspace,workflow({
    labels:{dev:'Build',review:'Review',missing:'Missing role',merge:'Merge',blocked:'Blocked',done:'Done'},
    roles:{review:'reviewer',missing:'unavailable'},flowPolicy:{strict:true},
  }))
  assert.deepEqual(stages,{dev:['developer','reviewer'],review:['reviewer']})
})

test('the native global CLI receives only reads and calls the real restricted MCP over stdio',async t=>{
  const {workspace,state,path} = await project(t)
  const cli = join(workspace,'provider.cjs')
  const job = {id:randomUUID(),scope:'global',sessionId:randomUUID(),thread:randomUUID(),text:'Deliver'}
  const env = {PATH:process.env.PATH,HOME:workspace,CREW_CLAUDE_BIN:cli}
  const context = []
  await writeJson(path,policy)
  for (const role of ['developer','tester','supervisor']) await writeJson(join(state,'agents',role+'.md'),{})
  await writeJson(join(state,'workflow.json'),{
    labels:{build:'Develop',proof:'Verify',unused:'Other',done:'Finished'},
    roles:{build:'developer',proof:'tester'},transitions:{unset:['build'],build:['proof']},
    localStages:{proof:policy.task.checks[0]},flowPolicy:{allowedPaths:[['build','proof']]},
  })
  // No scheduler, Dagu service, model or external call. Only persist the pending launch.
  await writeJson(join(state,'scheduler','engine.json'),{kind:'external'})
  const save = {flow:'delivery',mode:'create',steps:[
    {...dev,status:'build'},{agent:'tester',status:'proof',engine:'local'},
  ]}
  const start = {flow:'delivery',task:'test-work',prompt:'Deliver'}
  const multipleFactory = [save.steps[0],{...save.steps[1],engine:'factory'}]
  const templates = join(state,'flows.json')
  await writeJson(templates,{unsafe:[dev],legacy:{steps:multipleFactory,after:[]}})
  const rejected = [
    ['crew_save_flow',{...save,flow:'multiple-factory',steps:multipleFactory}],
    ['crew_start_flow',{...start,flow:'legacy',task:'should-not-reserve'}],
  ]
  const probes = [
    ...rejected,
    ['crew_ask_thread'],['crew_start_project_session'],['human_action_propose'],['crew_schedule_new'],
    ['crew_commit_flow',{task:start.task,runId:randomUUID(),files:['extra']}],
    ['crew_save_flow',{...save,mode:'update'}],['crew_save_flow',{...save,after:['token-saver']}],
    ['crew_save_flow',{...save,steps:[{status:'dev',agent:'developer'}]}],
    ['crew_start_flow',{...start,flow:'unsafe'}],['crew_start_flow',{...start,model:'different'}],
    ['crew_save_flow',{...save,steps:[dev]}],['crew_save_flow',save],
    ['crew_start_flow',{...start,prompt:'é'.repeat(917)+'x'}],['crew_start_flow',start],
    ['ui_snapshot',{view:'flows'}],['ui_snapshot',{task:start.task}],['ui_snapshot',{}],
  ]
  await writeJson(join(workspace,'calls.json'),probes)
  await writeFile(cli,`#!${process.execPath}
const fs = require('node:fs'), args = process.argv
const flag = key => args[args.indexOf(key)+1]
const crew = JSON.parse(fs.readFileSync(flag('--mcp-config'))).mcpServers.crew
const calls = require('./calls.json').map(([name,params],i)=>({id:i+1,method:'tools/call',params:{name,arguments:params}}))
const lines = [{id:0,method:'tools/list'},...calls].map(row=>JSON.stringify(row)).join('\\n')+'\\n'
const probe = () => require('node:child_process').execFileSync(crew.command,crew.args,
  {input:lines,env:{...process.env,...crew.env},encoding:'utf8'}).trim().split('\\n').map(row=>JSON.parse(row).result)
const results = probe()
fs.unlinkSync('.crew/factory.json')
const revoked = probe()
fs.writeFileSync('seen.json',JSON.stringify({args,results,revoked,search:process.env.ENABLE_TOOL_SEARCH}))
console.log(JSON.stringify({type:'result',session_id:flag('--session-id'),result:'done'}))
`,{mode:0o700})
  const onSpawn = (child,started)=>writeJson(join(area(state),'jobs.json'),{workspace,sessions:[job.sessionId],jobs:[
    {...job,pid:child.pid,started,status:'running',spawned:true,at:Date.now(),tools:[]},
  ]})
  const run = extra => runOperatorJobTurn({workspace,state,job:{...job,...extra},env,context,onSpawn})
  await assert.rejects(run({scheduled:true}),/direct global/)
  await run()
  const {args,results,revoked,search} = JSON.parse(await readFile(join(workspace,'seen.json')))
  const flag = name => args[args.indexOf(name)+1]
  assert.equal(flag('--tools'),'Read,Glob,Grep')
  assert.equal(flag('--permission-mode'),'dontAsk')
  assert.equal(flag('--permission-prompts'),'none')
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--restricted'))
  assert.ok(!args.includes('--dangerously-skip-permissions'))
  assert.equal(search,'false')
  assert.match(flag('--append-system-prompt'),/Only Read, Glob, Grep.*crew_commit_flow/s)
  const names = ['crew_status','ui_snapshot','crew_save_flow','crew_start_flow','crew_wait_flow','crew_commit_flow',
    'crew_run_flow_chain','crew_continue_flow_chain']
  assert.deepEqual(flag('--allowedTools').split(','),['Read','Glob','Grep',...names.map(name=>'mcp__crew__'+name)])
  assert.deepEqual(results[0].tools.map(tool=>tool.name).sort(),names.sort())
  const tool = name => results[0].tools.find(item=>item.name===name)
  const chain = tool('crew_run_flow_chain').inputSchema
  assert.equal(chain.additionalProperties,false)
  assert.deepEqual(chain.required,['flow','tasks'])
  assert.equal(chain.properties.tasks.minItems,2)
  assert.equal(chain.properties.tasks.maxItems,14)
  assert.deepEqual(chain.properties.tasks.items.required,['task','prompt'])
  assert.equal(chain.properties.tasks.items.additionalProperties,false)
  assert.deepEqual(tool('crew_continue_flow_chain').inputSchema.required,['chainId'])
  assert.match(flag('--append-system-prompt'),/crew_run_flow_chain.*crew_continue_flow_chain/s)
  const step = tool('crew_save_flow').inputSchema.properties.steps.items.properties
  assert.deepEqual(step.status.enum,['build','proof'])
  assert.deepEqual(step.agent.enum,['developer','tester'])
  assert.equal(Object.hasOwn(step,'fallback'),false)
  assert.match(tool('crew_start_flow').inputSchema.properties.prompt.description,/1800 UTF-8 bytes/)
  assert.deepEqual(results.slice(1,1+rejected.length).map(result =>
    result.isError === true && /exactly one Factory stage.*separate tasks/i.test(result.content[0].text)),[true,true])
  assert.equal(Object.hasOwn(JSON.parse(await readFile(templates)),'multiple-factory'),false)
  await assert.rejects(readFile(join(state,'flows','should-not-reserve.json')),{code:'ENOENT'})
  assert.ok(results.slice(1,-6).every(row=>row.isError))
  const [saved,oversize,started,compact,byTask,full] = results.slice(-6).map(row =>
    row.isError ? row.content[0].text : JSON.parse(row.content[0].text))
  assert.deepEqual(saved.after,[])
  assert.match(oversize,/1835.*1800 UTF-8 bytes/)
  assert.doesNotMatch(oversize,/é/)
  assert.equal(started.task,start.task)
  assert.ok(started.runId)
  assert.deepEqual(compact.delivery,{stages:{build:['developer'],proof:['tester']},
    allowedPaths:[['build','proof']],promptMaxBytes:1800})
  assert.deepEqual(full.delivery,compact.delivery)
  assert.deepEqual(byTask,compact)
  assert.deepEqual(byTask.flows.map(flow=>flow.runId),[started.runId])
  assert.deepEqual(revoked[0].tools,[])
  assert.ok(revoked.slice(1).every(row=>row.isError))
})

for (const integrated of [false,true]) test('a verified global turn submits and resumes one chain over stdio' +
    (integrated ? ' with mandatory integration' : ''),async t=>{
  const {workspace,state,path} = await project(t)
  const env = {PATH:process.env.PATH,HOME:workspace,CREW_CLAUDE_BIN:join(state,'provider.cjs'),
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_AUTHOR_NAME:'Crew',GIT_AUTHOR_EMAIL:'crew@example.invalid',
    GIT_COMMITTER_NAME:'Crew',GIT_COMMITTER_EMAIL:'crew@example.invalid'}
  const repo = (...args)=>git(workspace,args,{env,input:''})
  repo('init','--template=','-qb','main')
  await mkdir(join(workspace,'.git/info'))
  await writeFile(join(workspace,'.git/info/exclude'),'/.crew/\n')
  const seed = repo('commit-tree',repo('mktree'),'-m','seed')
  repo('update-ref','HEAD',seed)
  const job = {id:randomUUID(),scope:'global',sessionId:randomUUID(),thread:randomUUID(),text:'Deliver a chain'}
  await writeJson(path,integrated ? {...policy,operatorDelivery:{...mandate,integration:['integrate']}} : policy)
  await writeJson(join(state,'agents','developer.md'),{})
  await writeJson(join(state,'workflow.json'),integrated ? {
    labels:{build:'Develop',integrate:'Integrate',done:'Finished'},roles:{build:'developer',integrate:'developer'},
    transitions:{unset:['build'],build:['integrate']},flowPolicy:{allowedPaths:[['build','integrate']]},
    localStages:{integrate:['node','owner-integration.mjs']},
  } : {
    labels:{build:'Develop',done:'Finished'},roles:{build:'developer'},transitions:{unset:['build']},
    flowPolicy:{allowedPaths:[['build']]},
  })
  const steps = [{...dev,status:'build'}]
  if (integrated) steps.push({status:'integrate',agent:'developer',engine:'local'})
  await writeJson(join(state,'flows.json'),{delivery:{steps,after:[]}})
  await writeJson(join(state,'scheduler/engine.json'),{kind:'external'})
  // Keep stdin open across both long calls. An external scheduler never dispatches a provider here.
  await writeFile(env.CREW_CLAUDE_BIN,`#!${process.execPath}
const fs = require('node:fs')
const flag = key => process.argv[process.argv.indexOf(key)+1]
const crew = JSON.parse(fs.readFileSync(flag('--mcp-config'))).mcpServers.crew
const client = require('node:child_process').spawn(crew.command,crew.args,{env:{...process.env,...crew.env},timeout:30000})
const lines = require('node:readline').createInterface({input:client.stdout})[Symbol.asyncIterator]()
async function call(id,name,args) {
  client.stdin.write(JSON.stringify({id,method:'tools/call',params:{name,arguments:args}})+'\\n')
  const {result} = JSON.parse((await lines.next()).value)
  return result.isError ? {error:result.content[0].text} : JSON.parse(result.content[0].text)
}
async function probe(){
  const tasks = [{task:'first',prompt:'Build first'},{task:'next',prompt:'Build next'}]
  const start = await call(1,'crew_run_flow_chain',{flow:'delivery',tasks,timeout_s:3})
  const resume = await call(2,'crew_continue_flow_chain',{chainId:start.chainId,timeout_s:1})
  const invalid = await call(3,'crew_continue_flow_chain',{flow:'delivery',tasks})
  const seen = {start,resume,invalid}
  seen.current = await call(8,'crew_status',{task:tasks[0].task})
  seen.unknown = await call(9,'crew_status',{task:'never-started'})
  seen.foreign = await call(10,'crew_status',{task:'other/first#1'})
  if (crew.env.CREW_MCP_OPERATOR_DELIVERY.startsWith('factory:')) {
    client.stdin.write(JSON.stringify({id:4,method:'tools/list'})+'\\n')
    seen.tools = JSON.parse((await lines.next()).value).result.tools.map(tool=>tool.name)
    seen.allowed = flag('--allowedTools').split(',')
    seen.direct = await call(5,'crew_start_flow',{flow:'delivery',task:'bypass',prompt:'Try another launch'})
    seen.commit = await call(6,'crew_commit_flow',{task:'first',runId:start.tasks[0].runId})
    const policy = JSON.parse(fs.readFileSync('.crew/factory.json'))
    delete policy.operatorDelivery.integration
    fs.writeFileSync('.crew/factory.json',JSON.stringify(policy))
    seen.changed = await call(7,'crew_start_flow',{flow:'delivery',task:'bypass',prompt:'Try again'})
  }
  fs.writeFileSync('.crew/seen.json',JSON.stringify(seen))
  console.log(JSON.stringify({type:'result',session_id:flag('--session-id'),result:'done'}))
}
probe().finally(()=>client.stdin.end())
`,{mode:0o700})
  const onSpawn = (child,started)=>writeJson(join(area(state),'jobs.json'),{workspace,sessions:[job.sessionId],jobs:[
    {...job,pid:child.pid,started,status:'running',spawned:true,at:Date.now(),tools:[]},
  ]})
  await runOperatorJobTurn({workspace,state,job,env,context:[],onSpawn})
  const {start,resume,invalid,tools,allowed,direct,commit,changed,current,unknown,foreign} = JSON.parse(await readFile(join(state,'seen.json')))
  assert.equal(start.status,'waiting',JSON.stringify(start))
  assert.match(start.chainId,/^[0-9a-f]{64}$/)
  assert.deepEqual(start.tasks.map(row=>row.status),['running','queued'])
  assert.deepEqual(resume,start)
  assert.equal(current.taskKey,'first',JSON.stringify(current))
  assert.equal(current.flow.runId,start.tasks[0].runId)
  assert.match(unknown.error,/Unknown task/)
  assert.match(foreign.error,/Unknown task/)
  assert.match(invalid.error,/chainId/)
  const flow = JSON.parse(await readFile(join(state,'flows/first.json')))
  assert.equal(flow.dagu.runId,start.tasks[0].runId)
  if (integrated) {
    for (const tool of ['crew_start_flow','crew_commit_flow']) {
      assert.ok(!tools.includes(tool))
      assert.ok(!allowed.includes('mcp__crew__'+tool))
    }
    assert.ok(tools.includes('crew_run_flow_chain'))
    assert.match(direct.error,/Unavailable/)
    assert.match(commit.error,/Unavailable/)
    assert.match(changed.error,/owner policy/)
    await assert.rejects(readFile(join(state,'flows/bypass.json')),{code:'ENOENT'})
    assert.deepEqual(flow.localStages,{integrate:['node','owner-integration.mjs']})
  }
  await assert.rejects(readFile(join(state,'flows/next.json')),{code:'ENOENT'})
  assert.equal(repo('rev-parse','HEAD'),seed)
})
