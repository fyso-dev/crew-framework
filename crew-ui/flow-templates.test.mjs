import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath, pathToFileURL} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'

import {builtinTemplates, resolveTemplate} from './flow-templates.mjs'
import {advanceCiWaits, advanceFlows, decideApproval, flowAfter, flowDefinition, flowSpec, flowTemplates, flowViews, retryFlow, saveFlow,
  setFlowAfter, startFlow, templateVersion} from './flows.mjs'
import {genericAdapter} from './launch-adapters.mjs'
import {launch} from './launch.mjs'
import {developmentRoles, flowCatalog, rolePath, writeLaunchRecord} from './operator.mjs'
import {approvePlan, readPlan} from './plan-approval.mjs'
import {runDue} from './scheduler.mjs'
import {readWorkflow, taskView} from './task-status.mjs'

const crewRole = fileURLToPath(new URL('../core/roles/designer.md', import.meta.url))
const base = {extends:'design'}
const stages = steps => steps.map(step => step.status)
const step = (resolved, status) => resolved.steps.find(item => item.status === status)
const refused = (spec, reason) => assert.throws(() => resolveTemplate(spec), error =>
  error.message.startsWith('Invalid flow extension: ') && reason.test(error.message))

// The docs/flows.md example. Both hashes were computed with the code before extensions existed.
const documented = [
  {status:'dev', agent:'developer', instruction:'Report the changed files and verification evidence.'},
  {status:'review', agent:'reviewer', onRejected:'dev', maxReturns:1},
  {status:'qa', agent:'qa'},
  {status:'docs', agent:'doc', retryable:false},
]
const documentedHash = 'ca284c881c61dd8fe7156d9e3e3c8105e7b9c6e24c213c48cded3be4ff731178'
const selectedHash = 'd3ebf1c4e09349cde87ccea32395858269efa20e00444e44d078546852201bee'

async function project(t, definitions, {roles = ['developer','reviewer','qa'], workflow} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-templates-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of roles) await writeFile(join(state,'agents',role+'.md'),'# Project '+role)
  const save = value => writeFile(join(state,'flows.json'),JSON.stringify(value))
  if (definitions) await save(definitions)
  if (workflow) await writeFile(join(state,'workflow.json'),JSON.stringify(workflow))
  const raw = async () => JSON.parse(await readFile(join(state,'flows.json'),'utf8'))
  return {workspace, state, save, raw}
}

// Real claims, verification, queue and receipts. Only the provider boundary is replaced.
function engine(p) {
  const jobs = []
  const tick = async (text = 'Handoff\nCREW_RESULT: OK\n') => {
    await runDue({state:p.state, now:() => Date.now()+5000, identity:async () => ({started:'fixture'}), dispatch:async job => {
      jobs.push(job)
      const {agent, session} = job.target
      const sessionId = job.nativeId ?? randomUUID(), pid = 2147483647-jobs.length
      const label = 'claude-'+sessionId.slice(0,8)
      await writeLaunchRecord(p.state,{ticket:session, agent, sessionId, pid, label, resume:false, flowJobId:job.id})
      const row = [new Date().toISOString(),session,'requested_by='+agent,label].join('  ')+'  '
      const end = ' executor=process execution='+randomUUID()+'\n'
      await appendFile(join(p.state,'live.log'),row+'START'+end+row+'END exit=0'+end)
      await writeFile(join(p.state,'operator-chat',session+'-'+sessionId+'.log'),text)
      return {session, sessionId, pid}
    }})
    await advanceFlows(p.state)
  }
  const view = async task => (await flowViews(p.state)).find(run => run.task === task)
  return {jobs, tick, view}
}

// A design stage ends with OK only on an approved plan. The page records approvals; this records one the same way.
async function approve(p, task) {
  const path = join(p.state,'flows',task+'.json')
  const run = JSON.parse(await readFile(path,'utf8'))
  await mkdir(join(p.workspace,run.plan,'..'),{recursive:true})
  await writeFile(join(p.workspace,run.plan),'## Goal\nUnit fixture\n')
  const plan = await readPlan({root:p.workspace, path:run.plan})
  run.planApproval = await approvePlan({state:p.state, task, attemptId:run.jobId, plan, shownSha256:plan.sha256})
  await writeFile(path,JSON.stringify(run))
}

test('extends resolves to design, dev, review, qa', () => {
  const resolved = resolveTemplate(base)
  assert.deepEqual(stages(resolved.steps),['design','dev','review','qa'])
  assert.deepEqual(resolved.steps.map(item => item.agent),['designer','developer','reviewer','qa'])
  assert.deepEqual(resolved.steps.map(item => item.interactive === true),[true,false,false,false])
  assert.equal(resolved.extends,'design')
  assert.ok(resolved.steps.every(item => item.instruction.length <= 500))
  assert.deepEqual(stages(builtinTemplates().design.steps),stages(resolved.steps))
  assert.equal(builtinTemplates().design.plan,resolved.plan)
  // Callers get copies: changing one result never changes the standard.
  builtinTemplates().design.steps[0].agent = 'changed'
  resolved.steps[0].instruction = 'changed'
  assert.equal(resolveTemplate(base).steps[0].agent,'designer')
  assert.notEqual(resolveTemplate(base).steps[0].instruction,'changed')
})

test('stages reorders and adds fully defined stages', () => {
  const resolved = resolveTemplate({...base, stages:['context','design','dev','qa','review','push'], steps:{
    context:{agent:'context', instruction:'Gather the task context.'},
    push:{agent:'shipper', onRejected:'context', maxReturns:2},
  }})
  assert.deepEqual(stages(resolved.steps),['context','design','dev','qa','review','push'])
  assert.deepEqual(step(resolved,'context'),{status:'context', agent:'context', instruction:'Gather the task context.'})
  assert.deepEqual(step(resolved,'push'),{status:'push', agent:'shipper', onRejected:'context', maxReturns:2})
  assert.equal(step(resolved,'design').agent,'designer')
})

test('an extension accepts a stage model without changing inherited stages', () => {
  const template = resolveTemplate({...base, steps:{dev:{model:'haiku'}}})
  assert.equal(step(template,'dev').model,'haiku')
  assert.equal(step(template,'design').model,undefined)
})

test('a stage accepts an effort, and refuses an unknown one or one beside Factory', () => {
  assert.equal(step(resolveTemplate({...base, steps:{dev:{effort:'high'}}}),'dev').effort,'high')
  assert.throws(() => resolveTemplate({...base, steps:{dev:{effort:'max'}}}),/invalid effort of dev/)
  const stage = {status:'dev', agent:'developer'}
  assert.throws(() => flowDefinition('delivery',[{...stage, engine:'factory', effort:'low'}]),/Invalid flow definition/)
  assert.notEqual(templateVersion([{...stage, effort:'low'}]),templateVersion([stage]))
})

test('append joins the standard instruction with a newline', () => {
  const standard = step(resolveTemplate(base),'design').instruction
  const resolved = resolveTemplate({...base, steps:{design:{append:'Ask about permissions too.'}}})
  assert.equal(step(resolved,'design').instruction,standard+'\nAsk about permissions too.')
  assert.equal(step(resolved,'design').interactive,true)
  assert.ok(!('append' in step(resolved,'design')))
})

test('instruction replaces it', () => {
  const resolved = resolveTemplate({...base, steps:{dev:{agent:'forge', instruction:'Follow the project plan.'}}})
  assert.equal(step(resolved,'dev').instruction,'Follow the project plan.')
  assert.equal(step(resolved,'dev').agent,'forge')
  const both = resolveTemplate({...base, steps:{dev:{instruction:'First.', append:'Second.'}}})
  assert.equal(step(both,'dev').instruction,'First.\nSecond.')
})

test('unknown base, unknown stage, duplicate stage, two interactive steps, or an interactive step after dev is refused', () => {
  refused({extends:'other'},/base template/)
  refused({extends:'toString'},/base template/)
  refused({extends:['design']},/base template/)
  refused({...base, stages:['design','push']},/unknown stage push/)
  refused({...base, steps:{desing:{append:'x'}}},/unknown stage desing/)
  refused({...base, stages:['design','dev'], steps:{qa:{append:'x'}}},/unknown stage qa/)
  refused({...base, stages:['design','dev','dev']},/duplicate stage/)
  refused({...base, steps:{dev:{interactive:true}}},/one interactive/)
  refused({...base, stages:['dev','design','review','qa']},/before dev/)
  refused({...base, steps:{design:{interactive:false}, dev:{interactive:true}}},/before dev/)
  refused({...base, steps:{design:{interactive:false}, review:{interactive:true}}},/before dev/)
  refused({...base, stages:['design','review']},/review returns to dev/)
  refused({...base, stages:[]},/stages/)
  refused({...base, stages:'dev'},/stages/)
  refused({...base, steps:[]},/steps/)
  refused({...base, steps:{dev:'developer'}},/dev/)
  refused({...base, steps:{dev:{model:'invalid'}}},/invalid model/)
  refused({...base, steps:{dev:{instruction:'x'.repeat(501)}}},/500/)
  refused({...base, steps:{dev:{append:'x'.repeat(501)}}},/500/)
  refused({...base, steps:{dev:{append:'  '}}},/500/)
  refused({...base, stages:['design','dev','push']},/unknown stage push/)
  refused({...base, stages:['design','dev','push'], steps:{push:{maxReturns:2}}},/push needs an agent/)
  refused({...base, stages:['design','dev','push'], steps:{push:{agent:'shipper', append:'x'}}},/instruction/)
  refused({...base, extra:true},/unknown option extra/)
  refused({...base, stages:Array.from({length:13},(_,i) => 's'+i),
    steps:Object.fromEntries(Array.from({length:13},(_,i) => ['s'+i,{agent:'a'}]))},/12/)
  // Each text keeps the 500 limit; their combination may be longer.
  assert.equal(step(resolveTemplate({...base, steps:{dev:{instruction:'a'.repeat(500), append:'b'.repeat(500)}}}),'dev').instruction.length,1001)
})

test('plan defaults to .crew/design/{task}/plan.md and rejects absolute paths and ..', () => {
  assert.equal(resolveTemplate(base).plan,'.crew/design/{task}/plan.md')
  assert.equal(resolveTemplate({...base, plan:'.crew-ticket/plan.md'}).plan,'.crew-ticket/plan.md')
  for (const plan of ['/etc/plan.md','C:/plan.md','../plan.md','.crew/../../plan.md','.crew/./plan.md',
    '.crew//plan.md','plans/','plan\\..\\x.md','plan\n.md','{other}/plan.md','',42,null,'a'.repeat(201)])
    refused({...base, plan},/plan/)
})

test('review and qa return to dev by default and an override to context is kept', () => {
  const standard = resolveTemplate(base)
  assert.equal(step(standard,'review').onRejected,'dev')
  assert.equal(step(standard,'qa').onRejected,'dev')
  const resolved = resolveTemplate({...base, stages:['context','design','dev','review','qa'], steps:{
    context:{agent:'context'}, review:{onRejected:'context', maxReturns:2}, qa:{onRejected:'context'},
  }})
  assert.equal(step(resolved,'review').onRejected,'context')
  assert.equal(step(resolved,'qa').onRejected,'context')
  assert.equal(step(resolved,'review').maxReturns,2)
})

test('a flat template keeps its exact version hash', async t => {
  assert.equal(templateVersion(documented),documentedHash)
  assert.equal(templateVersion([{status:'review', agent:'reviewer'}],['token-saver']),selectedHash)
  const p = await project(t,{development:documented, review:{steps:[{status:'review', agent:'reviewer'}], after:['token-saver']},
    designed:base},{roles:['developer','reviewer','qa','doc']})
  const catalog = await flowCatalog(p.state,p.workspace)
  assert.equal(catalog.flowVersions.development,documentedHash)
  assert.equal(catalog.flowVersions.review,selectedHash)
  assert.deepEqual(await flowSpec(p.state,'development'),{steps:documented, after:['mejora-continua','token-saver']})
  await assert.rejects(flowSpec(p.state,'missing'),/Unknown template/)
  await assert.rejects(flowSpec(p.state,'toString'),/Unknown template/)
})

test('interactive changes the hash', async t => {
  const interactive = [{...documented[0], interactive:true}, ...documented.slice(1)]
  assert.notEqual(templateVersion(interactive),documentedHash)
  assert.equal(templateVersion([{...documented[0], interactive:false}, ...documented.slice(1)]),documentedHash)

  // For an extended template the plan path is part of the version.
  const p = await project(t,{plain:base, moved:{...base, plan:'notes/{task}.md'}, explicit:{...base, plan:'.crew/design/{task}/plan.md'}})
  const {flowVersions, flowTemplates:templates} = await flowCatalog(p.state,p.workspace)
  assert.notEqual(flowVersions.plain,flowVersions.moved)
  assert.equal(flowVersions.plain,flowVersions.explicit)
  assert.notEqual(flowVersions.plain,templateVersion(templates.plain))
  assert.deepEqual(stages(templates.plain),['design','dev','review','qa'])
})

test('flat templates follow the same interactive rules', async t => {
  const p = await project(t)
  const save = steps => saveFlow({...p, flow:'flat', mode:'create', steps})
  const talk = {status:'planned', agent:'developer', interactive:true}
  await assert.rejects(save([talk, {status:'review', agent:'reviewer', interactive:true}]),/Invalid flow definition: only one interactive/)
  await assert.rejects(save([{status:'dev', agent:'developer'}, {status:'review', agent:'reviewer', interactive:true}]),/before dev/)
  await assert.rejects(save([{...talk, interactive:'yes'}]),/Invalid flow definition/)
  await assert.rejects(save([{status:'dev', agent:'developer', instruction:'x'.repeat(501)}]),/Invalid flow definition/)
  await save([talk, {status:'dev', agent:'developer'}])
  assert.equal((await flowTemplates(p.state)).flat[0].interactive,true)
})

test('saveFlow and setFlowAfter refuse to flatten an extended template', async t => {
  const extension = {...base, steps:{design:{append:'Extra.'}}}
  const p = await project(t,{designed:extension})
  await assert.rejects(saveFlow({...p, flow:'designed', mode:'update', steps:[{status:'dev', agent:'developer'}]}),/extends/)
  await assert.rejects(setFlowAfter({...p, flow:'designed', after:[]}),/extends/)
  assert.deepEqual(await p.raw(),{designed:extension})
  // Saving another template keeps the extension as the project wrote it.
  await saveFlow({...p, flow:'other', mode:'create', steps:[{status:'dev', agent:'developer'}]})
  await setFlowAfter({...p, flow:'other', after:[]})
  assert.deepEqual((await p.raw()).designed,extension)
  assert.deepEqual((await flowAfter(p.state)).designed,['mejora-continua','token-saver'])
})

test('an extended template may select completion roles, and invalid ones are refused', async t => {
  const p = await project(t,{designed:{...base, after:['token-saver']}})
  assert.deepEqual((await flowSpec(p.state,'designed')).after,['token-saver'])
  await p.save({designed:{...base, after:['developer']}})
  await assert.rejects(flowTemplates(p.state),/completion roles/)
  await p.save({designed:{...base, steps:{dev:{agent:'../escape'}}}})
  await assert.rejects(flowTemplates(p.state),/Invalid flow definition/)
  await p.save({flat:{steps:documented, plan:'x.md'}})
  await assert.rejects(flowTemplates(p.state),/Invalid flow options/)
})

test('designer falls back to the Crew role and a project file wins', async t => {
  const p = await project(t,{designed:base})
  assert.ok(existsSync(crewRole))
  assert.equal(rolePath(p.workspace,'designer'),crewRole)
  assert.equal(rolePath(p.workspace,'developer'),join(p.state,'agents','developer.md'))
  assert.equal(rolePath(p.workspace,'absent'),join(p.state,'agents','absent.md'))
  assert.throws(() => rolePath(p.workspace,'../designer'))
  assert.deepEqual(await developmentRoles(p.workspace),['designer','developer','qa','reviewer'])
  const own = join(p.state,'agents','designer.md')
  await writeFile(own,'# Project designer')
  assert.equal(rolePath(p.workspace,'designer'),own)
  assert.deepEqual(await developmentRoles(p.workspace),['designer','developer','qa','reviewer'])
  const role = await readFile(crewRole,'utf8')
  for (const word of ['CREW_RESULT: WAIT_HUMAN','CREW_PLAN_READY','CREW_RESULT: OK','CREW_RESULT: BLOCKED','title:','Acceptance criteria'])
    assert.ok(role.includes(word),word)
})

test('a launch carries the Crew designer text only when the project has no file', async t => {
  const p = await project(t,{designed:base})
  const out = join(p.workspace,'argv.json')
  const adapter = {...genericAdapter, invocation:({claude}) => ({program:process.execPath,
    args:['-e','require("fs").writeFileSync(process.argv[1],JSON.stringify(process.argv.slice(2)))',out,...claude], env:{}})}
  const appended = async agent => {
    await rm(out,{force:true})
    await launch({...p, ticket:'design-1', agent, model:'sonnet', prompt:'Design it', adapter, chatIds:[],
      env:{...process.env, CREW_CLAUDE_BIN:process.execPath}})
    const lock = join(p.state,'operator-chat','session-design-1.lock')
    for (let i = 0; i < 200 && (!existsSync(out) || existsSync(lock)); i++) await delay(25)
    const argv = JSON.parse(await readFile(out,'utf8'))
    return argv[argv.indexOf('--append-system-prompt')+1]
  }
  const supplied = await appended('designer')
  assert.match(supplied,/CREW_PLAN_READY/)
  assert.match(supplied,/I never edit product code/)
  assert.doesNotMatch(supplied,/^name: designer$/m)
  assert.doesNotMatch(await appended('developer'),/CREW_PLAN_READY|# Project developer/)
  // A replaced instruction cannot lose the project's role: the launcher points at the file, never quotes it.
  await p.save({designed:{...base, steps:{design:{instruction:'Only ask about money.'}}}})
  const own = join(p.state,'agents','designer.md')
  await writeFile(own,'# Project designer')
  const pointed = await appended('designer')
  assert.ok(pointed.split('\n').includes('Before anything else, read and follow your role file: '+own))
  assert.doesNotMatch(pointed,/CREW_PLAN_READY|# Project designer/)
  assert.doesNotMatch(await appended('developer'),/read and follow your role file/)
  assert.doesNotMatch(builtinTemplates().design.steps[0].instruction,/\.crew\//)

  // A project's own designer without any extension launches as every other role does.
  await p.save({development:documented.slice(0,3)})
  assert.doesNotMatch(await appended('designer'),/read and follow your role file/)
  // An open run of the standard still needs it, even after the extension is removed.
  await p.save({designed:base})
  await mockDagu(t,p.state)
  await startFlow({...p, flow:'designed', task:'sample-8', prompt:'Unit fixture'})
  await p.save({})
  assert.match(await appended('designer'),/read and follow your role file/)
})

test('a project without extends sees no new label, role or template', async t => {
  for (const definitions of [undefined, {development:documented}]) {
    const p = await project(t,definitions)
    const {taskStatusLabels, taskTransitions} = await readWorkflow(p.state)
    assert.ok(!('design' in taskStatusLabels))
    assert.ok(!Object.values(taskTransitions).flat().includes('design'))
    assert.deepEqual(await developmentRoles(p.workspace),['developer','qa','reviewer'])
    assert.deepEqual(Object.keys(await flowTemplates(p.state)),definitions ? ['development'] : [])
  }
})

test('the design label appears only where a resolved template uses it', async t => {
  const p = await project(t,{designed:base})
  assert.equal((await readWorkflow(p.state)).taskStatusLabels.design,'Diseño')
  assert.ok((await taskView(p.state,['sample-1'])).taskTransitions.unset.includes('design'))

  await writeFile(join(p.state,'workflow.json'),JSON.stringify({labels:{dev:'Dev', review:'Review', qa:'QA'}}))
  assert.equal((await readWorkflow(p.state)).taskStatusLabels.design,'Diseño')
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({labels:{design:'Propia', dev:'Dev'}}))
  assert.equal((await readWorkflow(p.state)).taskStatusLabels.design,'Propia')

  // Without the standard design stage, or with a broken extension, nothing is added.
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({labels:{dev:'Dev'}}))
  for (const spec of [{...base, stages:['dev']}, {extends:'other'}]) {
    await p.save({designed:spec})
    assert.ok(!('design' in (await readWorkflow(p.state)).taskStatusLabels))
  }
})

test('explicit transitions are never invented for design, and the missing one is named', async t => {
  const workflow = {transitions:{unset:['design'], dev:['review'], review:['qa','dev'], qa:['dev']}}
  const p = await project(t,{designed:base},{workflow})
  await mockDagu(t,p.state)
  assert.deepEqual((await readWorkflow(p.state)).taskTransitions.design,[])
  const options = {...p, flow:'designed', task:'sample-1', prompt:'Read the requirement'}
  await assert.rejects(startFlow(options),/Transition not allowed: design → dev/)
  await writeFile(join(p.state,'workflow.json'),JSON.stringify({transitions:{unset:['dev'], design:['dev'], dev:['review'], review:['qa','dev'], qa:['dev']}}))
  await assert.rejects(startFlow(options),/Transición no permitida por el proyecto: unset → design/)
})

test('a launch pins the resolved steps and replaces {task} in the plan path', async t => {
  const extension = {...base, plan:'notes/{task}/plan.md', steps:{design:{append:'a'.repeat(500)}}}
  const p = await project(t,{designed:extension})
  await mockDagu(t,p.state)
  const task = 'sample-42'
  const started = await startFlow({...p, flow:'designed', task, prompt:'Read the requirement'})
  assert.equal(started.status,'queued')
  assert.deepEqual(stages(started.steps),['design','dev','review','qa'])
  assert.equal(started.steps[0].interactive,true)
  const run = JSON.parse(await readFile(join(p.state,'flows',task+'.json'),'utf8'))
  assert.equal(run.plan,'notes/sample-42/plan.md')
  assert.equal(run.steps[0].instruction.length,builtinTemplates().design.steps[0].instruction.length+501)
  const {flowVersions} = await flowCatalog(p.state,p.workspace)
  assert.equal(run.version,flowVersions.designed)
  const job = JSON.parse(await readFile(join(p.state,'scheduler','pending',run.jobId+'.json'),'utf8'))
  assert.equal(job.target.agent,'designer')
  assert.match(job.prompt,/Plan file \(relative to the task root\): notes\/sample-42\/plan\.md/)

  // Editing the project file changes later launches only.
  await p.save({designed:base})
  const [view] = await flowViews(p.state)
  assert.equal(view.version,run.version)
  assert.equal(view.status,'queued')
  assert.notEqual((await flowCatalog(p.state,p.workspace)).flowVersions.designed,run.version)
})

test('a flat interactive run gets the default plan path without changing its version', async t => {
  const steps = [{status:'planned', agent:'developer', interactive:true}, {status:'dev', agent:'developer'}]
  const p = await project(t,{flat:steps})
  await mockDagu(t,p.state)
  await startFlow({...p, flow:'flat', task:'sample-7', prompt:'Read the requirement'})
  const run = JSON.parse(await readFile(join(p.state,'flows','sample-7.json'),'utf8'))
  assert.equal(run.plan,'.crew/design/sample-7/plan.md')
  assert.equal(run.version,templateVersion(steps))
})

test('a combination that cannot fit the stage prompt is refused at launch', async t => {
  const long = '€'.repeat(500)
  const p = await project(t,{designed:{...base, steps:{qa:{instruction:long, append:long}}}})
  await mockDagu(t,p.state)
  await assert.rejects(startFlow({...p, flow:'designed', task:'sample-9', prompt:'x'.repeat(1800)}),/Flow prompt too large/)
  assert.ok(!existsSync(join(p.state,'flows','sample-9.json')))
})

test('a borderline extended template is refused at launch, counting what a retry adds', async t => {
  const long = '€'.repeat(500)
  const p = await project(t,{designed:{...base, steps:{design:{instruction:long, append:long}}}})
  await mockDagu(t,p.state)
  const launchWith = (task, size) => startFlow({...p, flow:'designed', task, prompt:'x'.repeat(size)})
  // The first prompt fits, but the same stage could not be retried with its handoff.
  await assert.rejects(launchWith('sample-1',600),/Flow prompt too large/)
  assert.ok(!existsSync(join(p.state,'flows','sample-1.json')))
  assert.equal((await launchWith('sample-2',100)).status,'queued')
})

test('a flat template keeps the launch-time size check of its first stage only', async t => {
  const long = '€'.repeat(500)
  const p = await project(t,{flat:[{status:'dev', agent:'developer'}, {status:'review', agent:'reviewer', instruction:long}]})
  await mockDagu(t,p.state)
  // 1800 bytes of prompt plus 1500 of instruction: unchanged behaviour.
  assert.equal((await startFlow({...p, flow:'flat', task:'sample-3', prompt:'x'.repeat(1800)})).status,'queued')
})

const namesDesign = {
  'a transition source':{transitions:{design:['dev']}},
  'a transition target':{transitions:{unset:['design','dev']}},
  'a role':{roles:{design:'designer'}},
  'the retry rule':{retry:{from:['review'], to:'design', limit:2, escalate:'blocked'}},
  'required evidence':{requireEvidence:['design']},
  'policy evidence':{flowPolicy:{requiredEvidence:{design:['summary']}}},
  'an allowed path':{flowPolicy:{allowedPaths:[['design','dev']]}},
}

test('workflow.json that names design stays valid when flows.json is broken', async t => {
  const p = await project(t)
  const write = value => writeFile(join(p.state,'workflow.json'),JSON.stringify(value))
  await writeFile(join(p.state,'flows.json'),'{ not json')
  for (const [where, config] of Object.entries(namesDesign)) {
    for (const labels of [undefined, {dev:'Dev', review:'Review', blocked:'Bloqueada'}]) {
      await write({...config, ...(labels ? {labels} : {})})
      const {taskWorkflowError, taskStatusLabels} = await readWorkflow(p.state)
      assert.equal(taskWorkflowError,null,where)
      assert.equal(taskStatusLabels.design,'Diseño',where)
    }
  }
  // Neither an extension nor a reference: nothing changes.
  await write({transitions:{unset:['dev']}})
  assert.ok(!('design' in (await readWorkflow(p.state)).taskStatusLabels))
})

for (const [kind, broken] of [
  ['a syntax error', () => '{ not json'],
  ['a typo in one extension', definitions => JSON.stringify({...definitions, designed:{extends:'desing'}})],
]) test('a flat run validates and advances with '+kind+' in flows.json', async t => {
  const flat = [{status:'dev', agent:'developer'}, {status:'review', agent:'reviewer'}]
  const definitions = {flat:{steps:flat, after:[]}, designed:base}
  const workflow = {transitions:{unset:['design','dev'], design:['dev'], dev:['review']}}
  const p = await project(t,definitions,{workflow})
  await mockDagu(t,p.state)
  const {tick, view, jobs} = engine(p)
  await startFlow({...p, flow:'flat', task:'sample-4', prompt:'Unit fixture'})
  await writeFile(join(p.state,'flows.json'),broken(definitions))
  assert.equal((await readWorkflow(p.state)).taskWorkflowError,null)
  await tick()
  await tick()
  assert.equal((await view('sample-4')).status,'completed')
  assert.deepEqual(jobs.map(job => job.target.agent),['developer','reviewer'])
  // Reading templates still reports the broken file.
  await assert.rejects(flowTemplates(p.state))
})

test('an extended run keeps its version past queuing', async t => {
  const p = await project(t,{designed:{...base, after:[]}},{workflow:{flowPolicy:{approvalActions:['publish']}}})
  const git = (...args) => execFileSync('git',args,{cwd:p.workspace, encoding:'utf8',
    env:{PATH:process.env.PATH, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'}}).trim()
  git('init','-q')
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','fixture')
  const commit = git('rev-parse','HEAD')
  await mockDagu(t,p.state)
  const {tick, view, jobs} = engine(p)
  const task = 'sample-5'
  const state = async () => {
    const run = await view(task)
    return [run.step, run.status, run.reason]
  }
  await startFlow({...p, flow:'designed', task, prompt:'Unit fixture'})
  const {version} = await view(task)
  // Verified before launch, checked and advanced after it.
  await approve(p,task)
  await tick()
  assert.deepEqual(await state(),[2,'queued',''])
  await tick('Stuck\nCREW_RESULT: BLOCKED\n')
  await retryFlow({state:p.state, task, attemptId:(await view(task)).attemptId, source:'ui'})
  await tick('CREW_APPROVAL_REQUEST: '+JSON.stringify({action:'publish', target:task, commit,
    summary:'Publish this revision', risk:'Visible externally'})+'\nCREW_RESULT: BLOCKED\n')
  const waiting = await view(task)
  assert.equal(waiting.status,'approval')
  await decideApproval({state:p.state, task, requestId:waiting.approval.requestId, attemptId:waiting.attemptId, decision:'authorize'})
  await tick()
  assert.deepEqual(await state(),[3,'queued',''])
  await tick('CREW_WAIT_CI: '+JSON.stringify({repo:'team/tool', pr:42, sha:commit, check:'Tests', minutes:30})+
    '\nCREW_RESULT: WAIT_CI\n')
  // Before the first poll is due, the scheduler only validates the wait.
  await advanceCiWaits(p.state,{now:() => 0})
  assert.deepEqual(await state(),[3,'waiting-ci',''])
  assert.equal((await view(task)).version,version)
  assert.deepEqual(jobs.map(job => job.target.agent),['designer','developer','developer','developer','reviewer'])
})

test('a copy of Crew without templates/ still loads; only what extends a standard fails', async t => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const copy = await realpath(await mkdtemp(join(tmpdir(),'crew-copy-')))
  t.after(() => rm(copy,{recursive:true, force:true}))
  for (const entry of ['crew.mjs','VERSION','package.json','core','tools','crew-ui','factory/package.json','factory/src','factory/bin'])
    await cp(join(root,entry),join(copy,entry),{recursive:true, filter:source => !source.endsWith('.test.mjs')})
  const load = file => import(pathToFileURL(join(copy,'crew-ui',file)).href)
  const api = await load('flows.mjs')
  const flat = [{status:'dev', agent:'developer'}]
  const p = await project(t,{flat})
  assert.deepEqual(await api.flowTemplates(p.state),{flat})
  await p.save({flat, designed:base})
  assert.deepEqual(await api.flowTemplates(p.state),{flat})
  assert.deepEqual(Object.keys(await api.flowAfter(p.state)),['flat'])
  await assert.rejects(api.flowSpec(p.state,'designed'),/Crew template design is not available/)
  await assert.rejects(api.startFlow({...p, flow:'designed', task:'sample-6', prompt:'x'}),/Crew template design is not available/)
  // Saving a flat template keeps the extension as the project wrote it.
  await api.saveFlow({...p, flow:'other', mode:'create', steps:flat})
  assert.deepEqual((await p.raw()).designed,base)

  // A shipped template that is there but damaged says so, and still only for what extends it.
  const shipped = join(copy,'templates','flows','design.json')
  await mkdir(shipped,{recursive:true})
  const damaged = async () => {
    assert.deepEqual(Object.keys(await api.flowTemplates(p.state)),['flat','other'])
    await assert.rejects(api.flowSpec(p.state,'designed'),/Crew template design is damaged or unreadable/)
  }
  await damaged()
  await rm(shipped,{recursive:true})
  for (const content of ['{ not json','{}','{"plan":"x.md","steps":[null]}']) {
    await writeFile(shipped,content)
    await damaged()
  }

  // The role text is read when a designer is launched, and its absence is named.
  await cp(join(root,'templates','flows','design.json'),shipped)
  assert.equal((await api.flowSpec(p.state,'designed')).steps.length,4)
  await rm(join(copy,'core','roles','designer.md'))
  const {launch:copiedLaunch} = await load('launch.mjs')
  const {genericAdapter:adapter} = await load('launch-adapters.mjs')
  await assert.rejects(copiedLaunch({...p, ticket:'design-2', agent:'designer', model:'sonnet', prompt:'x', adapter,
    chatIds:[], env:{...process.env, CREW_CLAUDE_BIN:process.execPath}}),/role definition of designer is not available/)
})

// The reproduced case: a generic project with neither workflow.json nor designer.md.
for (const [change, edit] of [['broken', '{ not json'], ['without its extends entry', '{}']])
  for (const stage of ['design','dev']) test('a pinned run at '+stage+' finishes with flows.json '+change, async t => {
    const p = await project(t,{designed:{...base, after:[]}})
    await mockDagu(t,p.state)
    const {tick, view, jobs} = engine(p)
    const task = 'sample-10'
    await startFlow({...p, flow:'designed', task, prompt:'Unit fixture'})
    await approve(p,task)
    if (stage === 'dev') await tick()
    assert.equal((await view(task)).steps[(await view(task)).step-1].status,stage)
    await writeFile(join(p.state,'flows.json'),edit)

    assert.ok((await developmentRoles(p.workspace)).includes('designer'))
    assert.equal((await readWorkflow(p.state)).taskStatusLabels.design,'Diseño')
    for (let step = jobs.length; step < 4; step++) await tick()
    const run = await view(task)
    assert.deepEqual([run.status,run.reason],['completed',''])
    assert.deepEqual(jobs.map(job => job.target.agent),['designer','developer','reviewer','qa'])

    // A completed run keeps nothing alive, even if its mark survived a crash.
    const gone = async () => {
      assert.ok(!(await developmentRoles(p.workspace)).includes('designer'))
      assert.ok(!('design' in (await readWorkflow(p.state)).taskStatusLabels))
    }
    assert.ok(!existsSync(join(p.state,'flows','pinned',task)))
    await gone()
    await writeFile(join(p.state,'flows','pinned',task),'')
    await gone()
  })

test('flat runs are never marked, so a project without extensions reads no run file', async t => {
  const p = await project(t,{flat:[{status:'dev', agent:'developer'}]})
  await mockDagu(t,p.state)
  await startFlow({...p, flow:'flat', task:'sample-11', prompt:'Unit fixture'})
  assert.ok(!existsSync(join(p.state,'flows','pinned')))
})
