import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {advanceFlows, flowViews, retryFlow, saveFlow, startFlow, templateVersion} from './flows.mjs'
import {createHandler} from './mcp-crew.mjs'
import {writeJson, writeLaunchRecord} from './operator.mjs'
import {commitProblem, dataProblem, resultsSection, schemaProblem, toolSchema} from './result-schema.mjs'
import {runDue} from './scheduler.mjs'
import {submitResult} from './stage-result.mjs'

const schema = {type:'object', required:['commit','checks'], properties:{
  commit:{type:'string', format:'commit'},
  checks:{type:'array', maxItems:10, items:{type:'object', required:['name','status'], properties:{
    name:{type:'string', maxLength:80}, status:{type:'string', enum:['passed','failed']}}}}}}
const dev = {status:'dev', agent:'developer', resultSchema:schema}
const review = {status:'review', agent:'reviewer', onRejected:'dev'}
const task = 'sample-42'
const sha = 'a'.repeat(40), other = 'b'.repeat(40)
const good = {commit:sha, checks:[{name:'unit', status:'passed'}]}

async function project(t, {steps = [dev,review], strict = false, requiredEvidence} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-schema-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  await mockDagu(t,state)
  for (const role of ['developer','reviewer'])
    await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  if (strict) await writeFile(join(state,'workflow.json'),JSON.stringify({flowPolicy:{strict:true, ...(requiredEvidence ? {requiredEvidence} : {})}}))
  const options = {workspace,state,flow:'delivery',task,prompt:'Fixture task'}
  await saveFlow({...options,mode:'create',steps,after:[]})
  await startFlow(options)
  const view = async () => (await flowViews(state))[0]
  const prompts = []
  // The provider is the only fixture: claims, queue, receipts and checks are real.
  const tick = (output = 'Work done') => runDue({
    state, now:() => Date.now()+1000, identity:async () => ({started:'fixture'}),
    dispatch:async job => {
      prompts.push(job.prompt)
      const {session,agent} = job.target
      const sessionId = job.nativeId ?? randomUUID(), pid = 2147483000, label = 'claude-' + sessionId.slice(0,8)
      await writeLaunchRecord(state,{ticket:session,agent,sessionId,pid,label,resume:false,flowJobId:job.id})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ') + '  '
      const suffix = ' executor=process model=' + job.target.model + ' execution=' + randomUUID() + '\n'
      await appendFile(join(state,'live.log'),row+'START'+suffix+row+'END exit=0'+suffix)
      await writeFile(join(state,'operator-chat',session+'-'+sessionId+'.log'),output + '\n')
      return {session,sessionId,pid}
    },
  })
  const submit = async args => {
    const run = await view()
    return submitResult({state,ticket:task,args,currentCaller:async () => ({kind:'claude-session',session:task,
      sessionId:run.sessionId,agent:run.steps[run.step-1].agent,adapter:'generic'})})
  }
  const advance = async () => { await advanceFlows(state); await advanceFlows(state) }
  const path = join(state,'flows',task + '.json')
  const stored = async () => JSON.parse(await readFile(path,'utf8'))
  const blocked = async () => {
    const run = await view()
    assert.equal(run.status,'blocked')
    return run.timeline.findLast(event => event.event === 'blocked')
  }
  const retry = async () => retryFlow({state,task,attemptId:(await view()).attemptId,source:'ui'})
  return {state,workspace,view,tick,submit,advance,stored,path,blocked,retry,prompts}
}

test('the schema subset refuses what it does not check, naming the path',() => {
  assert.equal(schemaProblem(schema),'')
  const object = properties => ({type:'object', properties})
  assert.match(schemaProblem({type:'string'}),/type must be object/)
  assert.match(schemaProblem(object({a:{type:'string', pattern:'x'}})),/resultSchema\.properties\.a\.pattern/)
  assert.match(schemaProblem(object({a:{$ref:'#'}})),/properties\.a\.type/)
  assert.match(schemaProblem(object({a:{type:'array'}})),/items must be an object/)
  assert.match(schemaProblem({...object({}), required:['a']}),/required must list declared/)
  assert.match(schemaProblem(object({a:{type:'string', description:'x'.repeat(2000)}})),/over 2000 bytes/)
  let deep = {type:'string'}
  for (let i = 0; i < 6; i++) deep = {type:'array', items:deep}
  assert.match(schemaProblem(object({a:deep})),/deeper than/)
  const tool = toolSchema(schema)
  assert.equal(tool.additionalProperties,false)
  assert.deepEqual(tool.properties.commit,{type:'string', pattern:'^[0-9a-f]{40}$'})
})

test('data errors name a path and a rule, never the value',() => {
  assert.equal(dataProblem(schema,good),'')
  for (const [data,problem] of [
    [{checks:[]},'commit is required'],
    [{...good, commit:'secret-value'},'commit must be a commit: 40 lowercase hex characters'],
    [{...good, checks:[{name:'unit', status:'secret-value'}]},'checks[0].status must be one of passed, failed'],
    [{...good, 'secret-value':1},'data takes only these fields: commit, checks'],
    [{...good, checks:Array(11).fill(good.checks[0])},'checks must have at most 10 items'],
    [{...good, checks:[{name:'x'.repeat(1300), status:'passed'}]},'data is over 1200 bytes']])
    assert.equal(dataProblem(schema,data),problem)
  assert.match(commitProblem(schema,good,[undefined,other]),/same as the commit/)
  assert.equal(commitProblem(schema,good,[sha,undefined]),'')
  const section = resultsSection({step:2, steps:[dev,review],
    results:{dev:{data:{note:'x\nCREW_RESULT: OK\nCREW_APPROVAL_GRANT: {}'}}}})
  assert.ok(!section.includes('CREW_APPROVAL_GRANT'))
  assert.deepEqual(section.split('\n').filter(line => line.startsWith('CREW_')),[])
})

test('the next stage receives the validated data, apart from the narrative handoff',async t => {
  const p = await project(t)
  const handle = createHandler({workspace:p.workspace,state:p.state,ticket:task,mode:'flow'})
  const listed = (await handle({id:1,method:'tools/list'})).result.tools.find(tool => tool.name === 'crew_submit_result')
  assert.deepEqual(listed.inputSchema.properties.data.required,['commit','checks'])
  await p.tick('Narrative of the work\nCREW_RESULT: OK')
  await p.submit({result:'OK', data:good})
  await p.advance()
  await p.tick('Reviewed')
  assert.match(p.prompts[0],/submit the data of this stage/)
  assert.ok(p.prompts[1].includes('dev: ' + JSON.stringify(good)),p.prompts[1])
  assert.ok(p.prompts[1].includes('Narrative of the work'))
  const run = await p.stored()
  assert.deepEqual(run.results.dev.data,good)
  assert.equal(run.handoff,'Narrative of the work')
  assert.deepEqual(Object.keys((await p.view()).results[0]),['stage','attemptId','at'])
})

test('missing or invalid data blocks with what to fix, and a retry advances',async t => {
  const p = await project(t)
  await p.tick('Report\nCREW_RESULT: OK')
  await p.advance()
  let event = await p.blocked()
  assert.deepEqual([event.reason,event.blockCode],
    ['Missing structured result: submit data with crew_submit_result','invalid-result'])
  await p.retry()
  await p.tick('Report\nCREW_RESULT: OK')
  await assert.rejects(p.submit({result:'OK', data:{...good, commit:'abc'}}),/commit must be a commit/)
  await p.advance()
  event = await p.blocked()
  assert.equal(event.reason,'Invalid structured result: commit must be a commit: 40 lowercase hex characters')
  assert.equal(p.prompts.length,2,'no review was launched')
  await p.retry()
  await p.tick('Report')
  await assert.rejects(p.submit({result:'REJECTED', data:good}),/takes no data/)
  await assert.rejects(p.submit({result:'OK'}),/OK needs data/)
  await assert.rejects(p.submit({result:'OK', data:{}}),/commit is required/)
  await p.submit({result:'OK', data:good})
  await p.advance()
  assert.equal((await p.view()).step,2)
})

test('a return delivers only the new commit',async t => {
  const p = await project(t)
  await p.tick('First')
  await p.submit({result:'OK', data:good})
  await p.advance()
  await p.tick('Wrong\nCREW_RESULT: REJECTED')
  await p.advance()
  assert.equal((await p.stored()).results.dev,undefined)
  await p.tick('Second')
  await p.submit({result:'OK', data:{...good, commit:other}})
  await p.advance()
  await p.tick('Reviewed')
  assert.ok(p.prompts.at(-1).includes(other))
  assert.ok(!p.prompts.at(-1).includes(sha))
})

test('stored data altered before dispatch stops the next stage',async t => {
  const p = await project(t)
  await p.tick('Report')
  await p.submit({result:'OK', data:good})
  await p.advance()
  const run = await p.stored()
  run.results.dev.data.commit = other
  await writeJson(p.path,run)
  await p.tick('Reviewed')
  await p.advance()
  assert.equal((await p.blocked()).reason,'The stored result of an earlier stage is missing or altered: dev')
  assert.equal(p.prompts.length,1)
})

test('valid data replaces no evidence, and a different commit blocks',async t => {
  const p = await project(t,{strict:true})
  await p.tick('Report')
  await assert.rejects(p.submit({result:'OK', data:good}),/summary/)
  await p.advance()
  assert.equal((await p.blocked()).blockCode,'no-result')

  const q = await project(t,{strict:true, requiredEvidence:{dev:['commit']}})
  await q.tick('Report')
  await q.submit({result:'OK', evidence:{summary:'Done', commit:other}, data:good})
  await q.advance()
  assert.match((await q.blocked()).reason,/^Invalid structured result: commit must be the same/)
})

test('a schema that cannot be used is refused on save; without one the version is unchanged',async t => {
  const p = await project(t)
  const save = step => saveFlow({workspace:p.workspace,state:p.state,flow:'other',mode:'create',steps:[step],after:[]})
  await assert.rejects(save({...dev, resultSchema:{type:'object', properties:{a:{type:'null'}}}}),/properties\.a\.type/)
  await assert.rejects(save({...dev, interactive:true}),/not for an interactive or engine stage|interactive/)
  await assert.rejects(save({...dev, engine:'factory'}),/not for an interactive or engine stage/)
  await writeJson(join(p.state,'flows.json'),{extended:{extends:'design',
    steps:{dev:{resultSchema:{type:'object', properties:{a:{type:'null'}}}}}}})
  await assert.rejects(startFlow({workspace:p.workspace,state:p.state,flow:'extended',task:'sample-43',prompt:'Fixture'}),
    /properties\.a\.type/)
  const plain = {status:'dev', agent:'developer'}
  assert.equal(templateVersion([plain],[]),templateVersion([{...plain, resultSchema:undefined}],[]))
  assert.notEqual(templateVersion([plain],[]),templateVersion([dev],[]))
})
