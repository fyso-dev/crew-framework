import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {chatSessions,writeJson} from './operator.mjs'
import {submitJob,listJobs,controlJob,drainOperatorJobs,operatorJobSession,listOperatorThreads,readOperatorThread,isGlobalOperator} from './operator-jobs.mjs'

async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-operator-jobs-')))
  const state = join(workspace,'.crew'), cli = join(workspace,'provider.cjs')
  await mkdir(join(state,'operator-chat'),{recursive:true})
  const options = {workspace,state,env:{...process.env,CREW_CLAUDE_BIN:cli}}
  await writeFile(cli,`#!${process.execPath}
const fs = require('node:fs'), args=process.argv
let input=''
process.stdin.on('data',c=>input+=c).on('end',()=>{
  const resume = args.includes('--resume')
  const id = args[args.indexOf(resume?'--resume':'--session-id')+1]
  const text = input.split('\\n').at(-1)
  fs.appendFileSync('calls',JSON.stringify({text,id,resume,input,prompt:args[args.indexOf('--append-system-prompt')+1],tools:args[args.indexOf('--allowedTools')+1]})+'\\n')
  console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'op',name:'Read',input:{file_path:'notes'}}]}}))
  const timer = setInterval(()=>{
    if (!fs.existsSync('release-'+text)) return
    clearInterval(timer)
    console.log(JSON.stringify({type:'result',session_id:id,result:'reply '+text}))
  },25)
})
`,{mode:0o700})
  const jobs = ()=>listJobs(options)
  const calls = async()=> (await readFile(join(workspace,'calls'),'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
  const submit = (text,parentId)=>submitJob({...options,text,parentId})
  const control = (id,action)=>controlJob({...options,id,action})
  const release = text=>writeFile(join(workspace,'release-'+text),'')
  t.after(async()=>{
    for (const item of await jobs()) if (['queued','running'].includes(item.status))
      await control(item.id,'cancel').catch(()=>{})
    await until(async()=>!(await jobs()).some(j=>j.status==='running'))
    await rm(workspace,{recursive:true,force:true})
  })
  return {options,jobs,calls,submit,control,release}
}

async function until(check) {
  const limit = Date.now()+15000
  while (Date.now()<limit) {
    if (await check()) return
    await wait(40)
  }
  assert.fail('Timed out waiting for fixture')
}

test('three independent sessions, FIFO siblings, priority, live tools and automatic drain',async t=>{
  const p = await fixture(t)
  const a = await p.submit('first')
  await p.submit('second')
  await p.submit('third')
  await until(async()=> (await p.jobs()).every(j=>j.status==='running' && j.tools.length))
  const back = await p.submit('later')
  const fourth = await p.submit('fourth')
  await p.submit('child',fourth.id)
  const secondChild = await p.submit('secondChild',fourth.id)
  await p.control(secondChild.id,'prioritize')
  await p.control(back.id,'cancel')
  await p.release('first')
  await until(async()=> (await p.calls()).length===4)
  const calls = await p.calls()
  assert.equal(calls[3].text,'fourth')
  assert.equal(new Set(calls.map(c=>c.id)).size,4)
  assert.equal(calls[3].input,'fourth')
  assert.equal((await p.jobs()).find(j=>j.id===a.id).status,'done')
  await p.release('fourth')
  await until(async()=> (await p.calls()).length===5)
  await p.release('child')
  await until(async()=> (await p.calls()).length===6)
  const updated = await p.calls()
  assert.deepEqual(updated.slice(4).map(c=>c.text),['child','secondChild'])
  assert.ok(updated.slice(4).every(c=>c.resume && c.id===calls[3].id))
  assert.ok((await chatSessions(p.options.state,p.options.workspace)).includes(calls[3].id))
  await p.control(secondChild.id,'cancel')
  await until(async()=> (await p.jobs()).find(j=>j.id===secondChild.id).status==='cancelled')
  assert.equal((await p.jobs()).filter(j=>j.status==='running').length,2)
})

test('legacy history stays separate and abandoned claims never replay',async t=>{
  const p = await fixture(t)
  const {workspace,state} = p.options
  const old = join(state,'operator-chat','project-chat.json')
  await writeJson(old,{workspace,sessions:[],messages:[{role:'operator',text:'Prior note'}]})
  const saved = await readFile(old,'utf8')
  const id = randomUUID(), sessionId = randomUUID()
  await writeJson(join(state,'operator-chat','jobs.json'),{workspace,sessions:[sessionId],
    jobs:[{id,thread:id,sessionId,parentId:null,status:'running',text:'uncertain',owner:{pid:2147483647},tools:[],at:1}]})
  assert.equal((await p.jobs())[0].status,'running')
  await drainOperatorJobs(p.options)
  assert.equal((await p.jobs())[0].status,'failed')
  await assert.rejects(p.submit('invalid',randomUUID()),{status:404})
  assert.equal(await operatorJobSession(state,workspace,randomUUID()),false)
  await p.submit('new')
  await until(async()=> (await p.calls()).length===1)
  assert.equal((await p.calls())[0].input,'new')
  assert.equal(await readFile(old,'utf8'),saved)
})

test('legacy thread resumes on a clean UUID with only its own summary',async t=>{
  const p = await fixture(t)
  const {workspace,state} = p.options
  const old = text=>{
    const id = randomUUID()
    return {id,thread:id,sessionId:randomUUID(),parentId:null,status:'done',spawned:true,
      text,answer:'prior '+text,tools:[],at:1}
  }
  const a = old('own'), b = old('foreign')
  await writeJson(join(state,'operator-chat','jobs.json'),{workspace,sessions:[a.sessionId,b.sessionId],jobs:[a,b]})
  const next = await p.submit('continue',a.id)
  await until(async()=> (await p.calls()).length===1)
  const [call] = await p.calls()
  assert.equal(next.scope,'thread')
  assert.equal(next.threadId,a.id)
  assert.notEqual(call.id,a.sessionId)
  assert.equal(call.resume,false)
  assert.match(call.input,/prior own/)
  assert.doesNotMatch(call.input,/foreign/)
  assert.doesNotMatch(call.tools,/crew_list_threads/)
  await assert.rejects(submitJob({...p.options,text:'wrong',scope:'global',parentId:a.id}))
})

test('concurrent global requests see summaries and queue delegation into isolated threads',async t=>{
  const p = await fixture(t)
  const thread = await p.submit('source')
  await p.release('source')
  await until(async()=> (await p.jobs())[0]?.status==='done')
  const one = await submitJob({...p.options,scope:'global',text:'one'})
  const two = await p.submit('two',one.id)
  await until(async()=> (await p.calls()).length===3)
  assert.equal(two.scope,'global')
  const globals = (await p.calls()).slice(1)
  assert.notEqual(globals[0].id,globals[1].id)
  for (const job of globals) {
    assert.equal(job.resume,false)
    assert.match(job.tools,/crew_ask_thread/)
    if (job.text==='one') assert.ok(job.input.includes(thread.id))
    else {
      assert.ok(job.input.includes(one.id))
      assert.ok(!job.input.includes(thread.id))
    }
  }
  assert.equal(await isGlobalOperator({...p.options,pid:process.pid,sessionId:globals[0].id}),false)
  assert.deepEqual((await listOperatorThreads(p.options)).map(j=>j.threadId),[thread.id])
  await assert.rejects(readOperatorThread({...p.options,threadId:one.id}))
  const ask = threadId=>submitJob({...p.options,threadId,delegated:true,queueOnly:true,text:'question'})
  await assert.rejects(ask(one.id))
  const response = await ask(thread.id.slice(0,8))
  assert.equal(response.delegated,true)
  assert.equal(response.threadId,thread.id)
  await until(async()=> (await p.calls()).length===4)
  const delegated = (await p.calls())[3]
  assert.equal(delegated.input,'question')
  assert.equal(delegated.resume,true)
  assert.equal(delegated.id,(await p.calls())[0].id)
  assert.deepEqual((await readOperatorThread({...p.options,threadId:thread.id})).map(m=>m.text),['source','question'])
})

test('task aliases share one stable FIFO thread and continuations inherit the task',async t=>{
  const p = await fixture(t)
  const ask = (task,text)=>submitJob({...p.options,task,text,scope:'thread'})
  const [a,b] = await Promise.all([ask('sample-42','dev'),ask('sample-42-review','review')])
  assert.equal(a.threadId,b.threadId)
  assert.equal(a.task,'sample-42')
  const parent = await p.submit('child',a.id)
  assert.equal(parent.task,a.task)
  await until(async()=> (await p.calls()).length===1)
  const [first] = await p.calls()
  assert.match(first.prompt,/Assigned task: sample-42\./)
  const scheduled = await submitJob({...p.options,sessionId:first.id,text:'scheduled'})
  assert.equal(scheduled.task,a.task)
  assert.equal(scheduled.threadId,a.threadId)
  assert.equal(scheduled.scheduled,true)
  const other = await ask('sample-43','other')
  assert.notEqual(other.threadId,a.threadId)
  const history = await readOperatorThread({...p.options,task:'sample-42'})
  assert.equal(history.length,4)
  assert.ok(history.every(row=>row.threadId===a.threadId && row.task===a.task))
  const summaries = await listOperatorThreads({...p.options,task:a.task})
  assert.equal(summaries.length,1)
  assert.equal(summaries[0].task,a.task)
  await assert.rejects(submitJob({...p.options,text:'invalid',task:'sample-43',parentId:a.id}))
  await assert.rejects(submitJob({...p.options,text:'invalid',task:'sample-43',scope:'global'}))
  await assert.rejects(ask('../sample-42','invalid'))
})

test('explicit global reply keeps an old parent across retention rollover and excludes other conversations',async t=>{
  const p = await fixture(t)
  const {workspace,state} = p.options
  const thread = randomUUID()
  const turn = (index,own)=>({
    id:index ? randomUUID() : thread,thread:own ? thread : randomUUID(),sessionId:randomUUID(),
    scope:'global',at:index+1,status:'done',text:'request '+index,
    answer:own ? 'own-answer-'+index : 'foreign-answer-'+index,tools:[],
  })
  const jobs = Array.from({length:100},(_,i)=>turn(i,i<10))
  await writeJson(join(state,'operator-chat','jobs.json'),{workspace,sessions:[],jobs})
  await submitJob({...p.options,text:'response',parentId:thread,queueOnly:true})
  // Another thread finishes while this reply is waiting, evicting the parent.
  const path = join(state,'operator-chat','jobs.json')
  const data = JSON.parse(await readFile(path,'utf8'))
  data.jobs.shift()
  await writeJson(path,data)
  await drainOperatorJobs(p.options)
  await until(async()=> (await p.calls()).length===1)
  const [job] = await p.calls()
  assert.match(job.input,/"replyTo":/)
  assert.match(job.input,/own-answer-0/)
  assert.ok(job.input.indexOf('own-answer-0') < job.input.indexOf('own-answer-9'))
  assert.doesNotMatch(job.input,/foreign-answer|own-answer-1|projectThreads/)
  assert.match(job.tools,/crew_read_thread/)
})

test('resumed task identifies the selected turn rather than assuming the latest answer',async t=>{
  const p = await fixture(t)
  const first = await submitJob({...p.options,scope:'thread',task:'task-10',text:'first'})
  await p.release('first')
  await p.release('second')
  await submitJob({...p.options,scope:'thread',task:'task-10',text:'second'})
  await until(async()=> (await p.jobs()).every(j=>j.status==='done'))
  await p.submit('reply',first.id)
  await until(async()=> (await p.calls()).length===3)
  const call = (await p.calls())[2]
  assert.equal(call.resume,true)
  assert.match(call.input,/reply first/)
  assert.doesNotMatch(call.input,/reply second/)
  assert.ok(call.input.includes(first.id))
})
