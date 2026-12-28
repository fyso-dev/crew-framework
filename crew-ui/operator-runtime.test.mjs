import assert from 'node:assert/strict'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createHandler} from './mcp-crew.mjs'
import {listJobs} from './operator-jobs.mjs'
import {workspaceId} from './operator.mjs'
import {startGlobalUi} from './server.mjs'

test('Operator sees its own live scheduler and runner without a page heartbeat',async t=>{
  const workspace=await realpath(await mkdtemp(join(tmpdir(),'crew-operator-runtime-')))
  const state=join(workspace,'.crew')
  await mkdir(state)
  const prev={...process.env}
  const provider=join(workspace,'provider')
  await writeFile(provider,'#!'+process.execPath+'\n'+`
    process.stdin.resume().on('end',()=>{
      const path = process.argv[process.argv.indexOf('--mcp-config')+1]
      const {command,args,env} = JSON.parse(require('node:fs').readFileSync(path)).mcpServers.crew
      const request = {id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'ui_snapshot',arguments:{}}}
      const output = require('node:child_process').execFileSync(command,args,{input:JSON.stringify(request)+'\\n',
        encoding:'utf8',env:{...process.env,...env}})
      const snapshot = JSON.parse(JSON.parse(output).result.content[0].text)
      console.log(JSON.stringify({result:JSON.stringify([env.CREW_UI_PORT,snapshot.scheduler.running])}))
    })`,{mode:0o700})
  Object.assign(process.env,{HOME:workspace,CREW_UI_PORT:'0',CREW_SCHEDULER:'1',CREW_THREAD_SUMMARIES:'0',CREW_CLAUDE_BIN:provider})
  let server
  t.after(async()=>{
    if(server?.listening) await server.drain()
    for(const key of Object.keys(process.env)) if(!(key in prev)) delete process.env[key]
    Object.assign(process.env,prev)
    await rm(workspace,{recursive:true,force:true})
  })
  server=await startGlobalUi(workspace,{etendo:true,dev:true,mode:'--claude'})
  const env={...process.env,CREW_UI_PORT:String(server.address().port)}
  const origin='http://127.0.0.1:'+env.CREW_UI_PORT
  const base=origin+'/projects/'+workspaceId(workspace)+'/'
  const handle=createHandler({workspace,state,etendo:true,env})
  const read=async()=>{
    const {result}=await handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ui_snapshot',arguments:{}}})
    assert.ok(!result.isError,result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const before=await read()
  assert.equal(before.connected,false)
  assert.equal(before.scheduler.running,false)
  assert.equal(before.runnerVersion.server.kind,'DEV')
  const sent=await fetch(base+'operator-job',{method:'POST',headers:{origin,
    'x-crew-request':'operator','content-type':'application/json'},body:JSON.stringify({text:'Check the local runtime'})})
  assert.equal(sent.status,200)
  let job
  for(let tries=0;tries<200;tries++) {
    [job]=await listJobs({workspace,state})
    if(!['queued','running'].includes(job.status)) break
    await new Promise(done=>setTimeout(done,50))
  }
  assert.deepEqual(JSON.parse(job.answer),[env.CREW_UI_PORT,false],job.error)
  assert.equal((await fetch(base+'operator-runtime')).status,404)
  const headers={'x-crew-request':'operator',origin:'http://example.org'}
  assert.equal((await fetch(base+'operator-runtime',{headers})).status,403)
  const control=await fetch(base+'scheduler-control',{method:'POST',headers:{origin,
    'x-crew-request':'project-session','content-type':'application/json'},body:JSON.stringify({enabled:true})})
  assert.equal(control.status,200)
  const after=await read()
  assert.equal(after.scheduler.running,true)
  assert.equal(after.connected,false)
  await server.drain()
  assert.equal((await read()).scheduler.running,null)
})
