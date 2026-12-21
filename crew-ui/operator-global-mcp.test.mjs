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
