import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {templateVersion} from './flows.mjs'
import {startGlobalUi} from './server.mjs'

// The scheduler is off and the remote is only a fixture string. Never dispatch a job.
async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-approval-ui-')))
  const state = join(workspace,'.crew')
  const prev = {...process.env}
  Object.assign(process.env,{CREW_UI_PORT:'0',CREW_SCHEDULER:'0',HOME:workspace,
    GIT_CONFIG_NOSYSTEM:'1',CLAUDE_CONFIG_DIR:join(workspace,'claude'),CODEX_HOME:join(workspace,'codex')})
  delete process.env.CREW_LAUNCH_ADAPTERS
  for (const name of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_OBJECT_DIRECTORY']) delete process.env[name]
  let server
  t.after(async () => {
    if (server) await server.drain()
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key]
    Object.assign(process.env,prev)
    await rm(workspace,{recursive:true,force:true})
  })
  const git = (...args) => execFileSync('git',args,{cwd:workspace,encoding:'utf8'}).trim()
  git('init','-q','-b','feature')
  git('remote','add','origin','https://github.com/example/demo.git')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','fixture')
  const commit = git('rev-parse','HEAD')
  for (const d of ['agents','flows','operator-chat']) await mkdir(join(state,d),{recursive:true})
  const put = (path,data) => writeFile(join(state,path),JSON.stringify(data))
  const policy = {strict:true,approvalActions:['push'],requireBoard:false,allowStandalone:true}
  const steps = [{status:'review',agent:'reviewer'}]
  const tasks = ['sample-1','sample-2']
  await put('workflow.json',{flowPolicy:policy})
  await put('operator-chat/task-status.json',{version:1,tasks:Object.fromEntries(tasks.map(task => [task,'review']))})
  await writeFile(join(state,'agents/reviewer.md'),'# Fixture')
  await put('flows.json',{delivery:{steps,after:[]}})
  const at = new Date().toISOString()
  await writeFile(join(state,'live.log'),tasks.map(task => at+'  '+task+'  reviewer  say  MODEL sonnet MESSAGE fixture\n').join(''))
  const requests = []
  for (const task of tasks) {
    const requestId = randomUUID(), attemptId = randomUUID()
    const approval = {action:'push',target:'example/demo:feature',summary:'Verify <img src=x>',risk:'External change',commit,requestId,attemptId,at}
    const run = {task,flow:'delivery',steps,after:[],version:templateVersion(steps,[]),policy,step:1,session:task,
      model:'sonnet',prompt:'Fixture only',sessionId:randomUUID(),jobId:attemptId,status:'approval',approval,
      createdAt:at,updatedAt:at,timeline:[{at,event:'approval-requested',session:task,step:1,agent:'reviewer',jobId:attemptId}]}
    await put('flows/'+task+'.json',run)
    requests.push({task,requestId,attemptId,decision:'authorize',comment:'Scoped test'})
  }
  server = await startGlobalUi(workspace,{dev:true,mode:'--claude'})
  const origin = 'http://127.0.0.1:'+server.address().port
  const url = origin+'/projects/'+createHash('sha256').update(workspace).digest('hex').slice(0,16)+'/'
  const send = (data,headers={},method='POST',path='flow-approval') => fetch(url+path,{method,
    headers:{origin,'content-type':'application/json','x-crew-request':'approval',...headers},
    ...(method==='POST' ? {body:JSON.stringify(data)} : {})})
  return {state,workspace,url,requests,send,commit}
}

test('only same-origin approval submissions can decide, with no identity override or replay',async t => {
  const {state,url,requests:[first,second],send} = await fixture(t)
  const html = await (await fetch(url)).text()
  assert.match(html,/event\.isTrusted/)
  assert.match(html,/approvalCard\(item\)/)
  const events = await (await fetch(url+'events')).json()
  assert.equal(events.flows.find(run => run.task === first.task).approval.requestId,first.requestId)
  for (const headers of [{origin:'https://example.invalid'},{'x-crew-request':'project-session'},
    {'x-crew-agent':'reviewer'},{'mcp-session-id':'fixture'},{'content-type':'text/plain'}])
    assert.equal((await send(first,headers)).status,403)
  assert.equal((await send(first,{},'GET')).status,403)
  assert.equal((await send({...first,by:'operator'})).status,403)
  assert.equal((await send({...first,comment:'a'.repeat(501)})).status,400)
  assert.equal((await send({...first,attemptId:randomUUID()})).status,409)
  assert.equal((await send({...first,requestId:second.requestId})).status,409)
  const reject = {...second,decision:'reject'}
  assert.equal((await send(reject)).status,200)
  assert.equal((await send(second)).status,409)
  const results = await Promise.all([send(first),send(first)])
  assert.deepEqual(results.map(response => response.status).sort(),[200,409])
  assert.equal((await readdir(join(state,'scheduler/pending'))).length,1)
  for (const request of [first,reject]) {
    const audit = JSON.parse(await readFile(join(state,'approvals',request.task+'.json'),'utf8'))
    assert.equal(audit.length,1)
    assert.equal(audit[0].decision,request.decision)
    assert.equal(audit[0].by,'local-ui')
    assert.equal(audit[0].comment,request.comment)
  }
})

test('a Factory plan is decided only by the page, once, and for the plan it showed',async t => {
  const {state,url,requests:[{task,attemptId}],send} = await fixture(t)
  const path = join(state,'flows',task+'.json')
  const run = JSON.parse(await readFile(path,'utf8'))
  Object.assign(run,{status:'running',steps:[{status:'review',agent:'reviewer',engine:'factory'}]})
  delete run.approval
  await writeFile(path,JSON.stringify(run))
  await mkdir(join(state,'flows/factory'))
  await writeFile(join(state,'flows/factory',task+'.json'),JSON.stringify({task,attemptId,step:1,id:'flow-1',status:'awaiting-approval',
    action:'approve',title:'Update the list',files:['src/a.js'],criteria:['It works'],plan:'Edit src/a.js',blocks:[],usage:[]}))
  const shown = async () => (await (await fetch(url+'events')).json()).flows.find(item => item.task === task)
  const {status,factory} = await shown()
  assert.deepEqual([status,factory.plan,factory.decisions],['approval','Edit src/a.js',['approve','reject']])

  const body = {task,attemptId,id:'flow-1',digest:factory.digest,decision:'approve',comment:''}
  const decide = (data,headers) => send(data,headers,'POST','flow-factory')
  for (const headers of [{origin:'https://example.invalid'},{'x-crew-request':'project-session'},{'x-crew-agent':'reviewer'},{'mcp-session-id':'fixture'}])
    assert.equal((await decide(body,headers)).status,403)
  assert.equal((await decide({...body,by:'operator'})).status,403)
  assert.equal((await decide({...body,digest:'x'})).status,400)
  assert.equal((await decide({...body,digest:'a'.repeat(64)})).status,409)
  assert.equal((await decide(body)).status,200)
  assert.equal((await decide(body)).status,409)
  const after = await shown()
  assert.deepEqual([after.status,after.factory.deciding,after.factory.decisions],['running',true,[]])
})
