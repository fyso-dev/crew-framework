import {createServer} from 'node:http'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {declareDaguService} from './dagu-external.mjs'
import {serveDaguRequests} from './dagu-requests.mjs'
import {processIdentity} from './processes.mjs'
import {appendFile,mkdir,readFile,readdir,rm,writeFile,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {listJobs,submitJob,waitForOperatorJobs} from './operator-jobs.mjs'
import {approvalRows,etendoProofFixture} from '../tests/fixtures/etendo-flow-proof.mjs'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {newDaguRun,syncDagu} from './dagu.mjs'
import {resolveTemplate} from './flow-templates.mjs'
import {recoverFlow,templateVersion} from './flows.mjs'
import {callerDirectory,writeLaunchRecord} from './operator.mjs'

const json = (file, value) => writeFile(file,JSON.stringify(value),{mode:0o600})
const load = async file => JSON.parse(await readFile(file,'utf8'))
const dns = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)\n"

async function blocked(t, push=false, extension) {
  const p = await etendoProofFixture(t)
  const {state,ticket:task,worktree,prompt,commit} = p
  const roles = {context:'context',dev:'developer',review:'alex',qa:'qa',push:'shipper'}
  const extended = extension && resolveTemplate(extension)
  const steps = extended?.steps ?? Object.entries(roles).map(([status,agent],i) =>
    ({status,agent,...(i<2 ? {} : {onRejected:'context',maxReturns:2})}))
  const flow = p.flow
  const returnRule = {from:['review','qa','push'],to:'context',limit:3,escalate:'blocked',globalFlowLimit:true}
  const policy = {strict:true,requireBoard:false,allowStandalone:true,approvalActions:[],allowedPaths:[Object.keys(roles)],
    requiredEvidence:{context:['ticket','context','brief'],dev:['commit','tests','handoff'],review:['commit','verdict','handoff'],
      qa:['commit','tests','handoff'],push:['commit','pr','ci','handoff']}}
  const reason = push ? 'No verified successful stage exit' : 'Missing or invalid structured evidence'
  const file = join(state,'flows',task+'.json'), timeline=[], logs={}, jobs={}
  const current = push ? 5 : 4
  const model='sonnet', adapter='etendo'
  for (const dir of ['flows','agents','scheduler/pending','scheduler/claimed','scheduler/done','optimization/launches'])
    await mkdir(join(state,dir),{recursive:true})
  for (const role of Object.values(roles)) await writeFile(join(state,'agents',role+'.md'),'# Fixture')
  await json(join(state,'flows.json'),{[flow]:extension ?? {steps,after:[]}})
  await json(join(state,'workflow.json'),{roles,labels:{...roles,blocked:'Blocked'},flowPolicy:policy,retry:returnRule})
  let evidence
  for (let step=1;step<=current;step++) {
    const {status,agent} = steps[step-1]
    const sessionId=randomUUID(), jobId=randomUUID(), pid=2147483647-step
    const at = seconds => new Date(Date.parse('2026-12-21T19:13:00Z') + (step-current)*120000 + seconds*1000).toISOString()
    const base={status,agent,session:task,sessionId,step,jobId,attemptId:jobId}
    timeline.push({...base,event:'queued',at:at(0)}, {...base,event:'running',at:at(5)},
      {...base,at:at(75),...(step===current ? {event:'blocked',reason} : {event:'succeeded'})})
    const label='claude-'+sessionId.slice(0,8), token=randomUUID().replaceAll('-','')
    await writeLaunchRecord(state,{ticket:task,agent,model,adapter,sessionId,pid,label,resume:false,started:'fixture',
      cwd:worktree,worktree,at:at(2)})
    await json(join(state,'optimization','launches',token+'.json'),{session:task,action:label,provider:'claude',conversationId:sessionId})
    jobs[status]=join(state,'scheduler','done',jobId+'.json')
    await json(jobs[status],{id:jobId,origin:{session:task},prompt,flow:true,status:'dispatched',dispatchStartedAt:at(1),
      target:{session:task,kind:'new-session',agent,adapter,model},nativeId:sessionId,result:{session:task,sessionId,pid}})
    const execution=randomUUID()
    const event=(seconds,message) => [at(seconds),task,'requested_by='+agent,label+'.run-'+token,message+' execution='+execution].join('  ')+'\n'
    await appendFile(join(state,'live.log'),event(3,'START')+event(72,status==='push' ? 'FAIL exit=1' : 'END exit=0'))
    const rejected = !push && status==='qa'
    const data={summary:status+' report',commit,handoff:'stage handoff',
      ...(status==='review' ? {verdict:'approved'} : rejected ? {tests:'failed',verdict:'rejected'} : {tests:'passed'})}
    if (step===current-1) evidence=data
    logs[status]=join(state,'operator-chat',task+'-'+sessionId+'.log')
    await writeFile(logs[status],status==='push' ? dns :
      'Stage handoff\nCREW_EVIDENCE: '+JSON.stringify(data)+'\nCREW_RESULT: '+(rejected ? 'REJECTED' : 'OK')+'\n')
  }
  const {jobId,sessionId,status}=timeline.at(-1)
  const taskFile=join(state,'operator-chat','task-status.json')
  await json(taskFile,{version:1,tasks:{[task]:status}})
  const stopped={task,flow,adapter,model,prompt,steps,step:current,after:[],version:templateVersion(steps,[],extended?.plan),policy,returnRule,
    ...(extended ? {planPattern:extended.plan,plan:extended.plan.replaceAll('{task}',task)} : {}),
    status:'blocked',reason,session:task,sessionId,jobId,timeline,retryAllowed:false,evidence,handoff:evidence.summary,
    createdAt:timeline[0].at,updatedAt:timeline.at(-1).at}
  const dagu=await mockDagu(t,state)
  let engine=newDaguRun()
  for (let step=1;step<=current;step++) {
    const pending=step===1 ? {kind:'start'} : {kind:'complete',jobId:timeline[(step-2)*3].jobId}
    const outcome=await syncDagu(state,{...stopped,engine:'dagu',step:Math.max(1,step-1),dagu:{...engine,pending}})
    engine={...engine,status:outcome.status,iteration:outcome.iteration,stepId:outcome.stepId}
  }
  const initial={at:stopped.createdAt,event:'starting',step:1,session:task,agent:steps[0].agent,status:'context'}
  const run={...stopped,engine:'dagu',dagu:engine,timeline:[initial,...timeline]}
  await json(file,run)
  const recover=opts=>recoverFlow({state,task,attemptId:jobId,...opts})
  return {...p,dagu,file,run,taskFile,logs,jobs,recover,apply:()=>recover({confirmed:true,commit})}
}

test('operator recovery leaves CI waits and their resumed attempts to the scheduler',async t=>{
  const p=await blocked(t)
  const ciWait={attemptId:p.run.jobId,sha:p.commit,check:'Tests'}
  const ciResume={previousJobId:randomUUID(),sessionId:p.run.sessionId}
  for (const patch of [{status:'waiting-ci',ciWait},{ciWait},{ciResume},{ciWait,ciResume}]) {
    const before={...p.run,...patch}
    await json(p.file,before)
    await assert.rejects(p.recover())
    await assert.rejects(p.apply())
    assert.deepEqual(await load(p.file),before)
    assert.deepEqual(await readdir(join(p.state,'scheduler','pending')),[])
  }
})

test('only a redundant rejected verdict can return failed QA to context, once',async t=>{
  const p=await blocked(t)
  const preview=await p.recover()
  assert.deepEqual(preview,{operation:'return-rejected',task:p.ticket,attemptId:p.run.jobId,commit:p.commit,pr:p.repo+'#13',target:p.repo+':'+p.branch,approvalRows,confirmed:false})
  assert.deepEqual(await load(p.file),p.run)
  await assert.rejects(p.recover({confirmed:true}),/commit/)
  await assert.rejects(p.recover({confirmed:true,commit:'a'.repeat(40)}),/commit/)
  const result=await p.apply()
  assert.equal(result.flow.status,'queued')
  const run=await load(p.file)
  assert.equal(run.step,1)
  assert.equal(run.evidence.tests,'failed')
  assert.deepEqual(run.timeline.slice(-5).map(e=>e.event),['blocked','return-rejected','rejected','returned','queued'])
  assert.equal((await load(p.taskFile)).tasks[p.ticket],'context')
  await assert.rejects(p.apply(),/Stale/)
  assert.equal((await readdir(join(p.state,'scheduler','pending'))).length,1)
})

test('recovery compares an extended run with its resolved template and plan path',async t=>{
  const back={onRejected:'context',maxReturns:2}
  const extension={extends:'design',stages:['context','dev','review','qa','push'],after:[],steps:{
    context:{agent:'context'},review:{agent:'alex',...back},qa:back,push:{agent:'shipper',...back}}}
  const p=await blocked(t,false,extension)
  const flows=join(p.state,'flows.json')
  await json(flows,{[p.run.flow]:{...extension,plan:'notes/{task}.md'}})
  await assert.rejects(p.recover(),/template changed/)
  await json(flows,{[p.run.flow]:extension})
  assert.equal((await p.recover()).operation,'return-rejected')
  assert.equal((await p.apply()).flow.status,'queued')
  assert.equal((await load(p.file)).version,p.run.version)
})

test('record published uses exact receipts without re-pushing or starting completion jobs',async t=>{
  const p=await blocked(t,true)
  assert.equal((await p.recover()).operation,'record-published')
  assert.deepEqual(await load(p.file),p.run)
  const result=await p.apply()
  assert.equal(result.flow.status,'completed')
  const run=await load(p.file)
  assert.deepEqual(run.timeline.slice(-4).map(e=>e.event),['blocked','record-published','succeeded','completed'])
  assert.equal(run.timeline.at(-3).source,'operator')
  assert.match(run.timeline.at(-3).reason,/rows=47,58/)
  assert.equal(run.evidence.commit,p.commit)
  assert.equal(run.evidence.ci,'passed')
  assert.deepEqual(run.completionJobs,[])
  assert.deepEqual(await readdir(join(p.state,'scheduler','pending')),[])
  await assert.rejects(p.apply(),/not blocked/)
})

test('unverified output, incomplete receipts and live jobs fail closed after preview',async t=>{
  const p=await blocked(t,true)
  await p.recover()
  for (const [stage,edit] of [['dev',s=>s.replace('passed','failed')],['review',s=>s.replace('approved','rejected')],
    ['qa',s=>s.replace(p.commit,'e'.repeat(40))],['push',s=>'CREW_RESULT: OK\n'+s],['push',s=>s.replace('ENOTFOUND','timeout')]]) {
    const path=p.logs[stage], original=await readFile(path,'utf8')
    await writeFile(path,edit(original))
    await assert.rejects(p.apply())
    await writeFile(path,original)
  }
  const pending=join(p.state,'scheduler','pending',p.run.jobId+'.json')
  await json(pending,await load(p.jobs.push))
  await assert.rejects(p.apply(),/Pending/)
  await rm(pending)
  const prior=await load(p.jobs.review)
  await json(p.jobs.review,{...prior,status:'unknown'})
  await assert.rejects(p.apply(),/dispatch/)
  await json(p.jobs.review,prior)
  const answer=p.makeAnswer()
  answer.data.repository.pullRequest.headRefOid='e'.repeat(40)
  await json(p.answer,answer)
  await assert.rejects(p.apply())
  assert.deepEqual(await load(p.file),p.run)
})

test('a command list added after the run was pinned does not stop its recovery',async t=>{
  const p=await blocked(t)
  const workflow=await load(join(p.state,'workflow.json'))
  await json(join(p.state,'workflow.json'),{...workflow,flowPolicy:{...workflow.flowPolicy,agentCommands:['node --test']}})
  await p.recover()
})

test('rejected recovery excludes ambiguity, changed policies, approvals and exhausted returns',async t=>{
  const p=await blocked(t)
  const output=await readFile(p.logs.qa,'utf8')
  for (const bad of [output.replace('failed','passed'),output.replace('rejected','approved'),
    output.replace('"verdict":','"verdict":"approved","verdict":'),output.replace('"summary":','"extra":"data","summary":'),
    'CREW_APPROVAL_REQUEST: {}\n'+output,output+'CREW_RESULT: OK\n']) {
    await writeFile(p.logs.qa,bad)
    await assert.rejects(p.apply())
  }
  await writeFile(p.logs.qa,output)
  for (const patch of [{grant:{}},{approval:{}},{needsApproval:true},{board:{}},{retryAuthorization:{}},
    {after:['token-saver']},{timeline:p.run.timeline.slice(1)},{adapter:'generic'},{version:'old'}]) {
    await json(p.file,{...p.run,...patch})
    await assert.rejects(p.apply())
  }
  await json(p.file,p.run)
  await json(p.taskFile,{version:1,tasks:{[p.ticket]:'qa'},history:{[p.ticket]:Array(2).fill({from:'qa',status:'context'})}})
  await assert.rejects(p.apply(),/budget/)
  assert.deepEqual(await load(p.file),p.run)
})

test('Dagu recovery requires the matching checkpoint and rewinds QA through push-back',async t=>{
  const {dagu,run,file,recover,apply}=await blocked(t)
  await json(file,{...run,engine:'other'})
  await assert.rejects(apply(),/Dagu/)
  await json(file,run)
  dagu.offline=true
  await assert.rejects(apply())
  dagu.offline=false
  await recover()
  assert.equal(dagu.mutations.length,3)
  await apply()
  const saved=await load(file)
  assert.deepEqual(saved.timeline[0],run.timeline[0])
  assert.equal(saved.dagu.stepId,'stage_1')
  assert.equal(saved.dagu.iteration,1)
  assert.equal(dagu.mutations.at(-1).verb,'push-back')
})

test('Dagu recovery accepts the outside-agent origin only when the run carries it too',async t=>{
  const {dagu,run,file,recover,apply}=await blocked(t)
  const [initial,...timeline]=run.timeline
  const source='outside-agent'
  const marked={...initial,source}
  const pinned={...run,source,timeline:[marked,...timeline]}
  for (const patch of [{source:undefined},{source:'operator'},{timeline:[initial,...timeline]},
    {timeline:[{...marked,source:'operator'},...timeline]},{timeline:[{...marked,extra:true},...timeline]},
    {source:'operator',timeline:[{...initial,source:'operator'},...timeline]}]) {
    await json(file,{...pinned,...patch})
    await assert.rejects(apply(),/Invalid Dagu recovery origin/)
  }
  await json(file,pinned)
  await recover()
  await apply()
  const saved=await load(file)
  assert.equal(saved.source,source)
  assert.deepEqual(saved.timeline[0],marked)
  assert.equal(dagu.mutations.at(-1).verb,'push-back')
})

test('confirmation rechecks permissions, identity, output and the latest terminal receipt',async t=>{
  const p=await blocked(t)
  await p.recover()
  await writeFile(p.boardFile,p.board.replace('approved','revoked'))
  await assert.rejects(p.apply())
  await writeFile(p.boardFile,p.board)
  const job=await load(p.jobs.qa)
  await json(p.jobs.qa,{...job,nativeId:randomUUID()})
  await assert.rejects(p.apply())
  await json(p.jobs.qa,job)
  const live=join(p.state,'live.log')
  const rows=(await readFile(live,'utf8')).trimEnd().split('\n')
  await appendFile(live,rows.at(-1)+'\n')
  await assert.rejects(p.apply(),/exit|execution/)
  assert.deepEqual(await load(p.file),p.run)
  assert.deepEqual(await readdir(join(p.state,'scheduler','pending')),[])
})

async function mockOperator(t,p) {
  const {state,workspace,ticket:task,run}=p
  const provider=join(workspace,'mock-provider.cjs')
  // Only the provider and GitHub are simulated. Wait for the actual operator
  // registration before spawning its MCP child, even on a loaded test runner.
  await writeFile(provider,'#!'+process.execPath+'\n'+`
    const fs=require('node:fs')
    const {join}=require('node:path')
    const {setTimeout:delay}=require('node:timers/promises')
    const {execFileSync}=require('node:child_process')
    const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
    process.stdin.resume().on('end',async()=>{
      const config=process.argv[process.argv.indexOf('--mcp-config')+1]
      const {command,args,env}=read(config).mcpServers.crew
      const record=join(${JSON.stringify(callerDirectory(state))},process.pid+'.json')
      const deadline=Date.now()+15000
      while(!fs.existsSync(record) && Date.now()<deadline) await delay(25)
      const caller=read(record)
      const call=(id,extra={})=>{
        const request={jsonrpc:'2.0',id,method:'tools/call',params:{name:'crew_recover_flow',
          arguments:{task:${JSON.stringify(task)},attemptId:${JSON.stringify(run.jobId)},...extra}}}
        const {result}=JSON.parse(execFileSync(command,args,{input:JSON.stringify(request)+'\\n',
          encoding:'utf8',env:{...process.env,...env},timeout:30000}))
        if(result.isError) return {error:result.content[0].text}
        return JSON.parse(result.content[0].text)
      }
      const preview=call(1)
      const status=read(${JSON.stringify(p.file)}).status
      const applied=call(2,{confirmed:true,commit:preview.commit ?? ${JSON.stringify(p.commit)}})
      const report={registered:caller.pid===process.pid && caller.kind==='operator' &&
        caller.sessionId===env.CREW_MCP_CHAT_SESSION && !!caller.started,
        sessionId:caller.sessionId,preview,status,final:applied?.flow?.status,error:applied?.error}
      console.log(JSON.stringify({result:JSON.stringify(report)}))
    })`,{mode:0o700})
  const env={HOME:workspace,PATH:process.env.PATH,CREW_CLAUDE_BIN:provider,
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GH_CONFIG_DIR:join(workspace,'gh-config')}
  return {...env,NODE_OPTIONS:await daguRelay(t)}
}

// The operator's MCP server is another process. Its Dagu requests are relayed to the mock held by this one.
async function daguRelay(t) {
  const server=createServer(async (request,response)=>{
    const {'x-dagu-url':url,authorization,'content-type':type}=request.headers
    const chunks=[]
    for await (const chunk of request) chunks.push(chunk)
    const answer=await fetch(url,{method:request.method,headers:{authorization,...(type ? {'content-type':type} : {})},
      ...(chunks.length ? {body:Buffer.concat(chunks).toString()} : {})})
    response.writeHead(answer.status,{'content-type':'application/json'}).end(await answer.text())
  })
  await new Promise(done=>server.listen(0,'127.0.0.1',done))
  t.after(()=>server.close())
  const preload='const real=globalThis.fetch; globalThis.fetch=(url,init={})=>{const headers=new Headers(init.headers); '+
    "headers.set('x-dagu-url',String(url)); return real('http://127.0.0.1:"+server.address().port+"',{...init,headers})}"
  return '--import=data:text/javascript,'+encodeURIComponent(preload)
}

// Queues one operator turn and returns its finished job.
async function operatorTurn(input) {
  const {id}=await submitJob(input)
  const deadline=Date.now()+30000
  while (Date.now()<deadline) {
    const job=(await listJobs(input)).find(item=>item.id===id)
    if (job.status==='queued' || job.status==='running') { await delay(40); continue }
    assert.equal(job.status,'done',job.error)
    return job
  }
  assert.fail('Timed out waiting for operator job')
}

test('registered Etendo operator previews and confirms a published attempt through stdio MCP',async t=>{
  const p=await blocked(t,true)
  const {state,workspace,ticket:task,run}=p
  const audit=join(state,'tools','ship.log')
  const before=await readFile(audit,'utf8')
  const env=await mockOperator(t,p)
  const job=await operatorTurn({workspace,state,etendo:true,env,task,scope:'thread',
    text:'Preview and confirm the already published attempt '+run.jobId+' for '+task+' on '+p.commit+'. Do not publish.'})
  const {registered,preview,status,final,error}=JSON.parse(job.answer)
  assert.equal(registered,true)
  assert.equal(preview.error,undefined)
  assert.equal(preview.operation,'record-published')
  assert.equal(preview.confirmed,false)
  assert.equal(preview.commit,p.commit)
  assert.equal(status,'blocked')
  assert.equal(error,undefined)
  assert.equal(final,'completed')
  const saved=await load(p.file)
  assert.equal(saved.status,'completed')
  assert.equal(saved.timeline.filter(e=>e.event==='record-published' && e.source==='operator').length,1)
  assert.deepEqual(saved.completionJobs,[])
  assert.deepEqual(await readdir(join(state,'scheduler','pending')),[])
  assert.deepEqual(await readdir(callerDirectory(state)),[])
  assert.equal(await readFile(audit,'utf8'),before)
})

test('live scheduled, delegated and differently scoped operator turns cannot confirm recovery',async t=>{
  const p=await blocked(t)
  const {state,workspace,ticket:task}=p
  const env=await mockOperator(t,p)
  const options={workspace,state,etendo:true,env,text:'Inspect recovery for '+task}
  const denied=async (reply,pattern,otherTask=false)=>{
    const report=JSON.parse(reply)
    assert.equal(report.registered,true)
    if (otherTask) assert.match(report.preview.error,pattern)
    else assert.equal(report.preview.commit,p.commit)
    assert.match(report.error,pattern)
    assert.deepEqual(await load(p.file),p.run)
    return report.sessionId
  }
  const submit=async (input,otherTask=false)=>{
    const job=await operatorTurn({...options,...input})
    assert.equal(job.delegated,!!input.delegated)
    assert.equal(job.scheduled,!!input.sessionId)
    return denied(job.answer,/Active eligible operator job required/,otherTask)
  }
  try {
    const sessionId=await submit({task,delegated:true})
    await submit({sessionId})
    await submit({task:'ETP-9999'},true)
  } finally {
    await waitForOperatorJobs()
  }
  assert.deepEqual(await readdir(callerDirectory(state)),[])
  assert.deepEqual(await readdir(join(state,'scheduler','pending')),[])
})

// Keep this last: the external settings are held for as long as this process.
test('recovery from a process without the external Dagu settings is made by the server',async t=>{
  const p=await blocked(t)
  const {state,workspace,run,file,commit,dagu}=p
  await json(file,{...run,dagu:{...run.dagu,service:'external'}})
  const home=join(state,'scheduler','dagu')
  const {port,password}=await load(join(home,'connection.json'))
  await rm(home,{recursive:true})
  const clean=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('CREW_')))
  Object.assign(process.env,{CREW_DAGU_URL:'http://127.0.0.1:'+port,CREW_DAGU_USERNAME:'crew',CREW_DAGU_PASSWORD:password})
  declareDaguService(state)
  t.after(serveDaguRequests({workspace,state,intervalMs:20}))
  const flows=JSON.stringify(new URL('./flows.mjs',import.meta.url).href)
  // A separate process, as an operator's MCP server is. It waits until Crew's records name it.
  const recover=async (options,registered=true) => {
    const request=JSON.stringify({state,task:p.ticket,attemptId:run.jobId,source:'operator',...options})
    const sessionId=randomUUID()
    const script=[
      // An operator job is verified by its session id in the process's command line.
      '// '+sessionId,
      'const {recoverFlow} = await import('+flows+')',
      "process.stdin.once('data',async () => {",
      '  process.stdin.destroy()',
      '  try { console.log(JSON.stringify({value:await recoverFlow('+request+')})) }',
      '  catch (error) { console.log(JSON.stringify({error:error.message})) }',
      '})',
    ].join('\n')
    const child=spawn(process.execPath,['--input-type=module','-e',script],{env:clean,stdio:['pipe','pipe','inherit']})
    t.after(()=>child.kill('SIGKILL'))
    let output=''
    child.stdout.setEncoding('utf8').on('data',chunk=>{ output+=chunk })
    const record=join(callerDirectory(state),child.pid+'.json')
    if (registered) {
      await mkdir(callerDirectory(state),{recursive:true})
      const {started}=await processIdentity(child.pid), id=randomUUID()
      await mkdir(join(state,'operator-chat'),{recursive:true})
      await json(join(state,'operator-chat','jobs.json'),{workspace:await realpath(workspace),sessions:[sessionId],
        jobs:[{id,thread:id,sessionId,parentId:null,scope:'thread',status:'running',spawned:true,pid:child.pid,started,
          tools:[],at:Date.now(),text:'Recover the flow'}]})
      await json(record,{kind:'operator',jobThread:true,scope:'thread',sessionId,ticket:'',pid:child.pid,started})
    }
    child.stdin.end('go')
    await once(child,'close')
    await rm(record,{force:true})
    return JSON.parse(output)
  }
  const before=await load(file)
  assert.match((await recover({},false)).error,/Verified project caller/)
  dagu.offline=true
  assert.match((await recover({})).error,/Dagu API/)
  dagu.offline=false
  const preview=await recover({})
  assert.equal(preview.value?.operation,'return-rejected',preview.error)
  assert.deepEqual(await load(file),before)
  assert.match((await recover({confirmed:true})).error,/commit/)
  const applied=await recover({confirmed:true,commit})
  assert.equal(applied.value?.flow.status,'queued',applied.error)
  assert.equal(dagu.mutations.at(-1).verb,'push-back')
})
