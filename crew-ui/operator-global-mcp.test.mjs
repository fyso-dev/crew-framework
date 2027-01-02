import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {createHandler} from './mcp-crew.mjs'

const names = ['crew_list_threads','crew_read_thread','crew_ask_thread']
const call = (handler,name,args={}) => handler({id:1,method:'tools/call',params:{name,arguments:args}})

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-global-mcp-')))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  await mkdir(state)
  return {workspace,state}
}

test('legacy operators, workers and other roles cannot list or call global tools directly',async t=>{
  const options = await project(t)
  for (const mode of ['operator','flow','readonly','supervisor','steward']) {
    const handler = createHandler({...options,mode,ticket:mode==='operator'?'':'task-123',
      env:{CREW_MCP_OPERATOR_SCOPE:'global'}})
    const listed = await handler({id:1,method:'tools/list'})
    assert.ok(listed.result.tools.every(tool=>!names.includes(tool.name)))
    for (const name of names) assert.equal((await call(handler,name)).result.isError,true)
  }
})

test('task status and page context follow the live operator assignment across delegation and resumption', async t => {
  const {workspace} = await project(t)
  // A live job has a real process whose command carries its native session ID.
  await promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {randomUUID} from 'node:crypto'
    import {join} from 'node:path'
    import {createHandler} from './mcp-crew.mjs'
    import {area,callerDirectory,recordSession,writeJson,writeLaunchRecord,writeUiState,workspaceId} from './operator.mjs'
    import {processIdentity} from './processes.mjs'
    import {proposeHumanAction} from './human-actions.mjs'
    import {linkTask} from '../tools/task-links.mjs'
    const [workspace,sessionId] = process.argv.slice(1)
    const state = join(workspace,'.crew'), pid = process.pid
    const {started} = await processIdentity(pid)
    const scope = 'thread', thread = randomUUID()
    const job = {id:randomUUID(),thread,scope,sessionId,pid,started,status:'running',spawned:true,
      task:'issue-42',delegated:true,at:Date.now(),text:'Check the blocker'}
    const save = () => writeJson(join(area(state),'jobs.json'),{workspace,jobs:[job],sessions:[sessionId],
      taskThreads:job.task ? {[job.task]:{thread,sessionId}} : {}})
    await writeJson(join(callerDirectory(state),pid+'.json'),{kind:'operator',jobThread:true,pid,started,scope,sessionId})
    const runIds = new Map()
    for (const task of ['issue-42','issue-43','ETP-7']) {
      runIds.set(task,randomUUID())
      await writeJson(join(state,'sessions',task+'-dev.log'),{})
      await writeJson(join(state,'flows',task+'.json'),{task,flow:'sample',status:'approval',step:1,
        steps:[{status:'dev',agent:'developer'}],jobId:runIds.get(task),approval:{id:randomUUID()},createdAt:Date.now()})
      await proposeHumanAction({workspace,state,createdBy:{session:task,role:'developer'},args:{
        task,title:'Review '+task,kind:'manual',why:'Check the work',payload:{instructions:'Inspect the result'},
        expectedProof:'Record what changed',expiresAt:'2099-01-01T00:00:00Z'}})
    }
    const browser = {ticket:'issue-43',tickets:['issue-42','issue-43'],at:Date.now(),
      threads:[{provider:'Claude',sessionId:randomUUID()}],acks:[{id:randomUUID(),ok:true}]}
    await writeUiState(state,workspaceId(workspace),browser)
    const handler = etendo => createHandler({workspace,state,chatSession:sessionId,etendo,env:{CREW_MCP_OPERATOR_SCOPE:scope}})
    const call = async (name,args={}) => {
      const {result} = await handle({id:1,method:'tools/call',params:{name,arguments:args}})
      return result.isError ? 'refused' : JSON.parse(result.content[0].text)
    }
    let handle = handler(false)
    await save()
    const status = await call('crew_status')
    assert.deepEqual(status.humanActions.pending.map(item=>item.task),['issue-42'])
    assert.equal(status.taskKey,'issue-42')
    assert.equal((await call('crew_status',{session:'issue-42-dev'})).taskKey,'issue-42')
    assert.equal(await call('crew_status',{session:'issue-43'}),'refused')
    for (const session of ['issue-42-dev','issue-43-dev']) {
      const id = randomUUID()
      await recordSession(state,session,'dev',id)
      await writeLaunchRecord(state,{ticket:session,sessionId:id,adapter:'generic',root:workspace})
      const wait = await call('crew_wait_session',{session,session_id:id,timeout_s:1})
      if (session === 'issue-42-dev') assert.equal(wait.sessionId,id)
      else assert.equal(wait,'refused')
    }
    const page = await call('ui_snapshot')
    const flowArgs = {task:'issue-42',runId:page.flows[0].runId}
    const gated = await call('crew_wait_flow',flowArgs)
    assert.deepEqual([gated.status,gated.timedOut],['approval',false])
    assert.equal(await call('crew_wait_flow',{task:'issue-43',runId:runIds.get('issue-43')}),'refused')
    assert.deepEqual(page.humanActions.pending.map(item=>item.task),['issue-42'])
    for (const snapshot of [page,await call('ui_snapshot',{view:'flows'})]) {
      assert.deepEqual(snapshot.flows.map(run=>run.task),['issue-42'])
      assert.deepEqual(snapshot.pendingApprovals.map(item=>item.task),['issue-42'])
    }
    assert.deepEqual(page.threads,[])
    assert.ok(!JSON.stringify(page).includes('issue-43'))
    assert.deepEqual(page.recentActions,[])
    assert.equal(await call('ui_select_ticket',{ticket:'issue-43'}),'refused')
    assert.equal(await call('ui_select_session',{session_id:browser.threads[0].sessionId}),'refused')
    const {queued} = await call('ui_select_ticket',{ticket:'issue-42'})
    const receipt = {id:queued.id,ok:true}
    await writeUiState(state,workspaceId(workspace),{...browser,ticket:'issue-42',threads:[],acks:[...browser.acks,receipt]})
    assert.deepEqual((await call('ui_snapshot')).recentActions,[receipt])
    assert.equal(await call('ui_snapshot',{view:'flows',task:'issue-43'}),'refused')
    job.status='done'
    await save()
    assert.equal(await call('crew_status'),'refused')
    assert.equal(await call('ui_snapshot'),'refused')
    Object.assign(job,{status:'running',task:'ETP-7',delegated:false,scheduled:true,id:randomUUID()})
    await save()
    handle = handler(true)
    const ticket = await call('crew_status')
    assert.equal(ticket.ticket,'ETP-7')
    assert.deepEqual(ticket.humanActions.pending.map(item=>item.task),['ETP-7'])
    const own = randomUUID()
    await writeUiState(state,workspaceId(workspace),{...browser,ticket:'ETP-7',tickets:['ETP-7','ETP-8'],
      threads:[{provider:'Claude',session:'ETP-7',sessionId:own},{provider:'Claude',session:'ETP-8',sessionId:randomUUID()}]})
    assert.deepEqual((await call('crew_status')).resumable,[own])
    assert.deepEqual((await call('ui_snapshot')).threads.map(item=>item.sessionId),[own])
    assert.equal(await call('crew_status',{ticket:'ETP-8'}),'refused')
    assert.equal(await call('crew_read_session',{ticket:'ETP-8',session_id:randomUUID()}),'refused')
    delete job.task
    await save()
    assert.equal((await call('crew_status')).humanActions.pendingCount,3)
    // A task thread may ask by declared task, but only for its own.
    linkTask(state,'coder',{task:'a/app#7',stage:'dev'})
    linkTask(state,'other',{task:'a/app#8'})
    await recordSession(state,'coder','dev',randomUUID())
    await recordSession(state,'other','dev',randomUUID())
    job.task = 'app-7'
    await save()
    handle = handler(false)
    for (const task of ['a/app#7','app-7'])
      assert.deepEqual((await call('crew_status',{task})).sessions.map(item=>item.session),['coder'])
    for (const task of ['a/app#8','app-8','b/app#7','missing'])
      assert.equal(await call('crew_status',{task}),'refused')
    await writeUiState(state,workspaceId(workspace),{...browser,ticket:'app-7',tickets:['app-7','app-8']})
    assert.equal((await call('ui_select_ticket',{ticket:'a/app#7'})).queued.ticket,'app-7')
    assert.equal(await call('ui_select_ticket',{ticket:'a/app#8'}),'refused')
  `,workspace,randomUUID()],{cwd:dirname(fileURLToPath(import.meta.url))})
})

test('global MCP rechecks active owner for discovery and calls, only queues independent work',async t=>{
  const {workspace} = await project(t)
  // The fixture process itself carries the native UUID on its command line.
  // No model, scheduler or server runs. queueOnly keeps all delegated jobs inert.
  await promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {randomUUID} from 'node:crypto'
    import {join} from 'node:path'
    import {createHandler} from './mcp-crew.mjs'
    import {area,callerDirectory,writeJson} from './operator.mjs'
    import {processIdentity} from './processes.mjs'
    const [workspace,sessionId] = process.argv.slice(1)
    const state = join(workspace,'.crew')
    const pid = process.pid
    const {started} = await processIdentity(pid)
    const global = {id:randomUUID(),thread:randomUUID(),scope:'global',sessionId,pid,started,
      status:'running',spawned:true,at:Date.now(),tools:[],text:'global'}
    const thread = {id:randomUUID(),thread:randomUUID(),scope:'thread',sessionId:randomUUID(),
      status:'done',at:Date.now(),tools:[],text:'Do not infer approval',answer:'context'}
    const save = () => writeJson(join(area(state),'jobs.json'),{workspace,jobs:[global,thread],sessions:[sessionId,thread.sessionId]})
    await save()
    const caller = join(callerDirectory(state),pid+'.json')
    const register = scope=>writeJson(caller,{kind:'operator',jobThread:true,pid,started,scope,sessionId,ticket:''})
    const handler = createHandler({workspace,state,chatSession:sessionId,env:{CREW_MCP_OPERATOR_SCOPE:'global'}})
    const call = async (name,args={})=>(await handler({id:1,method:'tools/call',params:{name,arguments:args}})).result
    const names = ['crew_list_threads','crew_read_thread','crew_ask_thread']
    await register('thread')
    assert.equal((await call(names[0])).isError,true)
    await register('global')
    const tools = (await handler({id:1,method:'tools/list'})).result.tools
    assert.ok(names.every(name=>tools.some(tool=>tool.name===name)))
    const parsed = result=>JSON.parse(result.content[0].text)
    assert.deepEqual(parsed(await call(names[0])).threads.map(t=>t.threadId),[thread.thread])
    assert.equal(parsed(await call(names[1],{threadId:thread.thread.slice(0,8)})).messages[0].answer,'context')
    assert.equal((await call(names[1],{threadId:global.thread})).isError,true)
    for (const args of [{scope:'global'},{threadId:global.thread},{parentId:global.id},{sessionId}])
      assert.equal((await call(names[2],{text:'work',...args})).isError,true)
    const follow = parsed(await call(names[2],{threadId:thread.thread,text:'continue'}))
    assert.equal(follow.threadId,thread.thread)
    assert.equal((await call(names[2],{text:'no destination'})).isError,true)
    await writeJson(join(state,'sessions','issue-42-dev.log'),{})
    const task = 'issue-42'
    assert.equal((await call(names[1],{task:'issue-43'})).isError,true)
    assert.equal((await call(names[2],{task:'issue-43',text:'wrong project'})).isError,true)
    assert.equal((await call(names[2],{task,threadId:thread.thread,text:'mixed'})).isError,true)
    assert.deepEqual(parsed(await call(names[1],{task})).messages,[])
    const first = parsed(await call(names[2],{task,text:'first request'}))
    assert.equal(first.task,task)
    const again = parsed(await call(names[2],{task:'issue-42-dev',text:'second request'}))
    assert.equal(again.threadId,first.threadId)
    assert.deepEqual(parsed(await call(names[0],{task})).threads.map(t=>t.threadId),[first.threadId])
    assert.deepEqual(parsed(await call(names[1],{task})).messages.map(m=>m.text),['first request','second request'])
    global.status='done'
    await save()
    for (const name of names) assert.equal((await call(name)).isError,true)
  `,workspace,randomUUID()],{cwd:dirname(fileURLToPath(import.meta.url)),env:{...process.env,CREW_CLAUDE_BIN:join(workspace,'missing')}})
})
