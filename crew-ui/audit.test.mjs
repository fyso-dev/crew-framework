import assert from 'node:assert/strict'
import {execFile,execFileSync,spawn,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {subscribe,unsubscribe} from 'node:diagnostics_channel'
import {promisify} from 'node:util'
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'

import {planned,worker} from '../tests/fixtures/queue-plan.mjs'
import {hash} from '../tools/queue-check.mjs'
import {audit,auditSnapshot} from './audit.mjs'
import {readSnapshot} from './audit-snapshot.mjs'
import {cooldownMs} from './audit-attempt.mjs'
import {auditGraph} from './audit-graph.mjs'
import {auditReceipts} from './audit-receipts.mjs'
import {newDaguRun} from './dagu.mjs'
import {templateVersion} from './flows.mjs'
import {readStewardAudit,recordAudit,refreshStewardAudit,withAuditLock} from './steward-audit.mjs'
import {createHandler} from './mcp-crew.mjs'
import {startGlobalUi} from './server.mjs'
import {workspaceId} from './operator.mjs'

const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const steps = [{status:'dev',agent:'writer'},{status:'review',agent:'reader',onRejected:'dev'},{status:'qa',agent:'tester'}]
const policy = {strict:true,allowStandalone:false,requiredEvidence:{review:['verdict'],qa:['tests']},approvalActions:['merge']}
const row = (report,id) => report.rows.find(item => item.id === id)
const codes = report => report.rows.flatMap(r => r.findings.map(f => f.id))
const read = file => readFileSync(file,'utf8')
const command = (cwd,...args) => execFileSync(process.execPath,[cli,...args],{cwd,encoding:'utf8'})
const save = (root,file,data) => {
  const path = join(root,file)
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,typeof data === 'string' ? data : JSON.stringify(data),{mode:0o600})
}
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'crew-audit-')))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const git = (...args) => execFileSync('git',['-c','user.name=fixture','-c','user.email=t@invalid',...args],{cwd:root,encoding:'utf8'}).trim()
  git('init','-q')
  git('remote','add','origin','https://example.invalid/team/project.git')
  command(root,'init','A scheduling tool')
  const put = (file,data) => save(root,file,data)
  put('AGENTS.md','# Design\nKeyboard access.\n# Security\nKeep keys private.\n# Ask first\nThe owner decides the merge.\nFix failed checks and answer comments.\nRun `npm test`.')
  put('.crew/goal.md','Confirm a handoff.')
  put('package.json',{scripts:{test:'node --test'}})
  put('tests/names.test.mjs','throw Error("Must never run")')
  put('.mcp.json',{mcpServers:{example:{command:'never-execute-this'}}})
  put('.github/workflows/test.yml','on:\n  schedule:\n    - cron: "0 7 * * 1"\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n      - run: crew evolve\n')
  for (const {agent} of steps) put('.crew/agents/'+agent+'.md','Fixture role')
  put('.crew/flows.json',{build:steps})
  put('.crew/workflow.json',{flowPolicy:policy})
  const commit = () => {
    git('add','.')
    git('commit','--allow-empty','-qm','Snapshot')
    return git('rev-parse','HEAD')
  }
  const run = (...args) => JSON.parse(command(root,'audit','--json',...args))
  return {root,git,put,commit,run}
}

test('native CLI inspects only a clean SHA, resolves contracts, leaves project, log, index and commands alone', async t => {
  const p = fixture(t)
  p.put('.gitattributes','*.md filter=unsafe\n')
  const sha = p.commit()
  const paths = ['.git/index','.crew/live.log','.crew/config.json','.crew/workflow.json','.crew/flows.json']
  const bytes = () => paths.map(path => hash(readFileSync(join(p.root,path))))
  const tree = () => readdirSync(p.root,{recursive:true}).sort()
  p.git('config','filter.unsafe.clean','touch RAN')
  p.git('config','core.fsmonitor','touch RAN')
  const before = bytes(), entries = tree()
  const report = p.run()
  assert.deepEqual(report.snapshot,{sha,clean:true})
  assert.deepEqual(report.provenance,{source:'git',configuration:'git',receipts:'private'})
  assert.deepEqual(report.rows.map(r => r.id),['upkeep','tools','principles','instructions','safety','fresh-copy','self-check','second-review','merge'])
  assert.deepEqual(codes(report),['policy-empty'])
  assert.equal(report.rows.every(r => r.runtime.state === 'unknown'),true)
  assert.equal(row(report,'second-review').static,'pass')
  assert.equal(report.graph[0].steps[1].onRejected,1)
  assert.deepEqual(report.flowCoverage,{total:1,pass:1,gap:0,unknown:0})
  assert.deepEqual(report.testFiles,{js:1})
  assert.equal(row(report,'safety').findings[0].priority,'P1')
  assert.deepEqual(bytes(),before)
  assert.deepEqual(tree(),entries)
  assert.equal(existsSync(join(p.root,'RAN')),false)
  assert.deepEqual(await audit(p.root,0),await audit(p.root,0))
  assert.equal(JSON.parse(command(process.cwd(),'audit','--state-root',p.root,'--json')).snapshot.sha,sha)
  for (const bad of [['--check'],['--json','--json'],['--fix'],['--workspace','--json'],
    ['--state-root','PRIVATE_SENTINEL','--state-root','.'],['--workspace','PRIVATE_SENTINEL','--workspace','.']]) {
    const result = spawnSync(process.execPath,[cli,'audit',...bad],{cwd:p.root})
    assert.equal(result.status,2)
    assert.match(String(result.stderr),/^Usage: crew audit [^\n]+\n$/)
    assert.doesNotMatch(String(result.stderr),/PRIVATE_SENTINEL/)
  }
})

test('unknown, claimed, expired and waived rows cannot hide evidence or create a runtime receipt', async t => {
  const p = fixture(t)
  const config = JSON.parse(read(join(p.root,'.crew/config.json')))
  const on = '2026-12-20', today = Date.parse('2026-12-25T12:00Z')
  p.put('.crew/config.json',{...config,audit:{answers:{
    safety:{skip:'Exception for the fixture',on},tools:{yes:'Connected in a separate account',on},
    upkeep:{yes:'A former schedule',on:'2024-03-02'},merge:{yes:'An invalid date',on:'2026-02-30'},
  }}})
  p.put('.mcp.json',{})
  rmSync(join(p.root,'.mcp.json'))
  p.put('.github/workflows/test.yml','on: pull_request')
  p.put('.crew/workflow.json',{flowPolicy:{...policy,agentCommands:['node --test']}})
  p.commit()
  const report = await audit(p.root,today)
  assert.deepEqual(row(report,'tools').declaration,{kind:'onWord',on,state:'current'})
  assert.equal(row(report,'tools').static,'unknown')
  assert.equal(row(report,'safety').declaration.kind,'skip')
  assert.equal(row(report,'safety').static,'gap')
  assert.equal(codes(report).includes('policy-commands'),true)
  assert.equal(row(report,'upkeep').declaration.state,'expired')
  assert.equal(row(report,'merge').declaration.state,'invalid')
  assert.equal(report.rows.every(r => r.runtime.state === 'unknown'),true)
  assert.equal(JSON.stringify(report).includes('Connected in'),false)
})

test('invalid paths, bypasses, absent and supplied roles reflect the native template semantics', () => {
  const project = new Map(steps.map(s => ['.crew/agents/'+s.agent+'.md','Role']))
  const verify = (spec,workflow = {flowPolicy:policy}) => {
    const gaps = []
    const files = new Map([...project,['.crew/flows.json',JSON.stringify({build:spec})],['.crew/workflow.json',JSON.stringify(workflow)]])
    const {graph} = auditGraph(files,code => gaps.push(code))
    return {gaps,graph}
  }
  assert.deepEqual(verify(steps).gaps,[])
  assert.deepEqual(verify({steps,after:[]}).gaps,[])
  assert.deepEqual(verify({extends:'design',steps:{dev:{agent:'writer'},review:{agent:'reader'},qa:{agent:'tester'}}}).gaps,[])
  assert.deepEqual(verify([steps[0],steps[2]]).graph[0].review,{state:'gap',path:[1,2]})
  assert.ok(verify([steps[0],{...steps[1],agent:'writer'}]).gaps.includes('review-bypass'))
  assert.ok(verify([...steps,{status:'docs',agent:'writer'}]).gaps.includes('review-bypass'))
  assert.ok(verify([steps[0],{status:'docs',agent:'reader'},{status:'review',agent:'writer'}]).gaps.includes('review-bypass'))
  assert.ok(verify([steps[0],{status:'review',agent:'nobody'}]).gaps.includes('missing-role'))
  assert.ok(verify(steps,{roles:{dev:'reader'}}).gaps.includes('invalid-path'))
  assert.ok(verify(steps,{transitions:{dev:['qa']}}).gaps.includes('invalid-path'))
  assert.ok(verify(steps,{transitions:{dev:['done','review'],review:['dev','qa']}}).gaps.includes('manual-bypass'))
  assert.ok(verify(steps,{}).gaps.includes('manual-bypass'))
  assert.ok(verify(steps,{flowPolicy:{allowedPaths:[['dev']]}}).gaps.includes('invalid-path'))
  assert.ok(verify(steps,{flowPolicy:{agentCommands:['sudo sh']}}).gaps.includes('invalid-workflow'))
  assert.deepEqual(verify([steps[0],{status:'custom',agent:'reader'}],{labels:{dev:'Build',custom:'Extra'}}).gaps,['review-unmapped'])
  for (const invalid of [[],[steps[0],steps[0]],[steps[1],steps[0]],{extends:'unknown'},[{...steps[0],onRejected:'qa'}]])
    assert.ok(verify(invalid).gaps.includes('invalid-flow'))
})

test('dirty, staged, untracked and unsafe files withhold all receipts and never replace the last observation', async t => {
  const p = fixture(t)
  const sha = p.commit()
  const stored = p.run('--record')
  assert.equal(stored.recorded,true)
  const check = () => {
    const result = spawnSync(process.execPath,[cli,'audit','--record','--json'],{cwd:p.root,encoding:'utf8'})
    assert.equal(result.status,2,result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.recorded,false)
    assert.equal(report.attemptRecorded,true)
    assert.equal(report.lastAttempt.state,'dirty')
    assert.equal(report.rows.every(r => r.static === 'unknown' && r.runtime.state === 'unknown'),true)
    assert.equal(report.snapshot.sha,sha)
  }
  p.put('untracked','Private')
  check()
  rmSync(join(p.root,'untracked'))
  p.put('AGENTS.md','Changed')
  check()
  p.git('add','AGENTS.md')
  check()
  const dirty = await readStewardAudit(p.root)
  assert.equal(dirty.checkedAt,stored.checkedAt)
  assert.equal(dirty.lastAttempt.sha,sha)
  assert.equal(dirty.lastAttempt.reason,'dirty')
  p.commit()
  assert.deepEqual(await readStewardAudit(p.root),dirty,'status reads do not check out or inspect the new revision')
  assert.equal(dirty.localChanges,'unchecked')
  rmSync(join(p.root,'AGENTS.md'))
  symlinkSync(join(p.root,'.crew/live.log'),join(p.root,'AGENTS.md'))
  p.commit()
  assert.equal((await audit(p.root)).snapshot.clean,null)
})

function completed(task,sha,options = {}) {
  const sessions = [randomUUID(),randomUUID(),randomUUID()]
  if (options.sameSession) sessions[1] = sessions[0]
  const jobs = steps.map(() => randomUUID())
  const after = []
  const timeline = steps.flatMap(({agent,status},i) => ['queued','running','succeeded'].map((event,j) => ({
    event,at:new Date(Date.UTC(2026,10,4,9,i,j)).toISOString(),session:task,agent,status,step:i+1,
    jobId:jobs[i],attemptId:jobs[i],sessionId:sessions[i],
  })))
  timeline.push({...timeline.at(-1),event:'completed',at:'2026-11-04T09:03:00.000Z'})
  const dagu = {...newDaguRun(),status:'succeeded',stepId:null,iteration:0}
  return {engine:'dagu',dagu,task,session:task,sessionId:sessions.at(-1),jobId:jobs.at(-1),steps,after,policy,timeline,
    version:templateVersion(steps,after),step:steps.length,status:'completed',
    board:{type:'PullRequest',head:sha,url:'https://github.com/team/project/pull/12',
      ref:'team/project#12',itemId:'PVTI_test',status:'synced'},
    deliveryProofs:{review:{verdict:'approved',sha,attemptId:jobs[1]},qa:{verdict:'passed',sha,attemptId:jobs[2]}},
    evidence:{head:sha,tests:'passed'}}
}

test('only successful strict jobs reviewed in a separate session on the delivered SHA count', async t => {
  const p = fixture(t)
  const sha = p.commit()
  const review = async () => row(await audit(p.root),'second-review').runtime
  p.put('.crew/delivery/task.json',{version:1,task:'task',pulls:[{repo:'team/project',number:12,review:{sha,verdict:'approved'}}]})
  p.put('.crew/.gitignore',read(join(p.root,'.crew/.gitignore'))+'\n/delivery/\n')
  const head = p.commit()
  assert.deepEqual(await review(),{state:'unknown',receipts:[],findings:[]})
  const run = completed('task',head)
  const write = data => p.put('.crew/flows/task.json',data)
  write(completed('task',sha))
  assert.equal((await review()).receipts[0].outcome,'different-head')
  write(completed('task',head,{sameSession:true}))
  const same = await review()
  assert.equal(same.receipts[0].outcome,'same-session')
  assert.equal(same.findings[0].id,'review-identity')
  assert.equal(same.state,'unknown')
  write({...run,board:{...run.board,head:sha}})
  assert.equal((await review()).state,'unknown')
  write({...run,timeline:[...run.timeline,run.timeline[3]]})
  assert.equal((await review()).state,'unknown')
  write({...run,deliveryProofs:{review:{...run.deliveryProofs.review,attemptId:randomUUID()}}})
  assert.equal((await review()).state,'unknown')
  write({...run,dagu:{...run.dagu,status:'running'}})
  assert.equal((await review()).state,'unknown')
  write({...run,engine:undefined,dagu:undefined})
  assert.equal((await review()).state,'unknown')
  write({...run,version:'different'})
  assert.equal((await review()).state,'unknown')
  write({...run,policy:{...policy,strict:false}})
  assert.deepEqual((await review()).receipts,[])
  write(run)
  const report = p.run('--record')
  const result = row(report,'second-review').runtime
  assert.equal(result.state,'observed')
  assert.equal(result.receipts[0].outcome,'approved')
  assert.equal(row(report,'self-check').runtime.receipts[0].outcome,'passed')
  assert.equal(row(report,'self-check').runtime.state,'unknown')
  assert.equal(report.batches.length,0)
  assert.equal(row(report,'merge').runtime.state,'unknown')
  assert.deepEqual(row(await readStewardAudit(p.root),'second-review').runtime,result)
  assert.ok(!JSON.stringify(report).includes(run.timeline[3].sessionId))
})

test('native planned queue outcomes measure accepted products only, with separate coverage for cost and assistance',async t => {
  const fx = planned(t)
  worker(fx,'repair')
  fx.setup({references:{batch:{'clean.txt':hash('mixed case\n'),'total.txt':hash('10\n')}}})
  const run = fx.invoke('batch')
  assert.equal(run.status,0,run.stderr)
  const events = fx.audit('batch')
  const input = {root:fx.state,files:new Map(),snapshot:{sha:'a'.repeat(40)}}
  const receipt = async () => (await auditReceipts(input)).batches[0]
  const batch = await receipt()
  assert.equal(batch?.accepted,2)
  assert.equal(batch.assessed,0)
  assert.equal(batch.at,events.at(-1).at)
  assert.equal(batch.perAccepted.costUSD,null)
  assert.equal(batch.perAccepted.humanSeconds,null)
  assert.equal(batch.perAccepted.interventions,null)
  assert.equal(batch.perAccepted.rescues,null)
  assert.equal(batch.perAccepted.retries,0.5)
  const charges = events.filter(e => ['working','reviewing'].includes(e.to)).map(e => ({event:e.id,usd:0.25}))
  const measures = {plan:events[0].id,through:events.at(-1).id,coverage:'complete',
    interventions:[{task:'line',kind:'assistance',seconds:12}],charges}
  const write = data => save(fx.history,'batch.measurements.json',data)
  write(measures)
  const {perAccepted} = await receipt()
  assert.ok(perAccepted.executionMs > 0)
  assert.deepEqual(perAccepted,{...batch.perAccepted,interventions:0.5,rescues:0.5,humanSeconds:6,costUSD:0.625})
  write({...measures,coverage:'partial',charges:charges.slice(1)})
  assert.deepEqual((await receipt()).perAccepted,batch.perAccepted)
  write({...measures,interventions:undefined})
  assert.equal((await receipt()).perAccepted.interventions,null)
  write({...measures,through:'stale'})
  assert.equal(await receipt(),undefined)
  write({...measures,incidents:['scope-violation']})
  assert.equal(await receipt(),undefined)
  write({...measures,assessments:[{task:'line',proof:events.find(e => e.task === 'line' && e.to === 'done').proof,correct:false}]})
  assert.equal(await receipt(),undefined)
  const prior = read(join(fx.history,'tasks.jsonl'))
  const rejected = fx.plan('batch','pilot')
  assert.equal(rejected.status,2)
  assert.equal(JSON.parse(rejected.stdout).reason,'incorrect-delivery')
  write(measures)
  assert.ok(existsSync(join(fx.history,'lessons.quarantine.jsonl')))
  assert.equal(await receipt(),undefined,'rotation of measurements cannot remove a recorded veto')
  assert.equal(read(join(fx.history,'tasks.jsonl')),prior)
  save(fx.history,'batch.events.head',{count:events.length,head:'a'.repeat(64)})
  assert.equal(await receipt(),undefined)
  assert.equal((await auditReceipts(input)).coverage.unreadable,1)
})

test('Steward records recurring gaps once, keeps the proposal local, and never edits policy, learns a claim or grants a tool', async t => {
  const p = fixture(t)
  const path = join(p.root,'.crew/optimization/steward-audit.json')
  const status = mode => createHandler({workspace:p.root,state:join(p.root,'.crew'),mode,env:{},
    ticket:['flow','readonly','supervisor'].includes(mode) ? 'task' : ''})
  const call = async (handler,name='crew_status') => (await handler({id:1,method:'tools/call',params:{name,arguments:{}}})).result
  const tools = async handler => (await handler({id:1,method:'tools/list'})).result.tools.map(t => t.name)
  const steward = status('steward')
  const before = await tools(steward)
  const history = join(p.root,'.crew/history/tasks.jsonl')
  p.put('.crew/history/tasks.jsonl','')
  rmSync(join(p.root,'.crew/agents/reader.md'))
  const first = p.commit()
  await refreshStewardAudit(p.root)
  assert.equal(lstatSync(path).mode & 0o777,0o600)
  const initial = read(path)
  assert.deepEqual(JSON.parse(initial).proposals,[])
  await refreshStewardAudit(p.root)
  assert.equal(read(path),initial)
  assert.deepEqual(p.run('--record').proposals,[])
  const second = p.commit()
  const config = p.git('show','HEAD:.crew/workflow.json')
  await refreshStewardAudit(p.root)
  const stored = await readStewardAudit(p.root)
  assert.equal(stored.lastAttempt.sha,second)
  assert.equal(stored.lastAttempt.state,'clean')
  assert.equal(stored.localChanges,'unchecked')
  assert.equal(stored.proposals.length,2)
  const proposal = stored.proposals.find(p => p.finding.id === 'missing-role')
  assert.deepEqual(proposal.evidence.map(e => e.sha),[first,second])
  assert.ok(proposal.check && proposal.action && proposal.owner && proposal.priority)
  assert.deepEqual(proposal.lesson,{scope:'local',status:'proposed',text:proposal.check})
  assert.equal(proposal.status,'candidate')
  assert.equal(proposal.finding.step,2)
  assert.equal(p.run('--record').proposals.length,2)
  assert.deepEqual(await tools(steward),before)
  assert.equal((await call(steward,'crew_save_flow')).isError,true)
  // A mode name and an empty ticket alone do not prove a project-wide caller.
  assert.equal(JSON.parse((await call(steward)).content[0].text).audit,undefined)
  assert.equal(JSON.parse((await call(status('operator'))).content[0].text).audit,undefined)
  const thread = createHandler({workspace:p.root,state:join(p.root,'.crew'),mode:'operator',env:{CREW_MCP_OPERATOR_SCOPE:'thread'}})
  assert.equal(JSON.parse((await call(thread)).content[0].text).audit,undefined)
  for (const mode of ['flow','readonly','supervisor']) {
    const result = await call(status(mode))
    assert.equal(result.content[0].text.includes('steward-audit'),false)
    assert.equal(result.content[0].text.includes(second),false)
  }
  assert.equal(read(history),'')
  assert.equal(p.git('status','--porcelain'),'')
  assert.equal(read(join(p.root,'.crew/workflow.json')),config)
  assert.equal(existsSync(join(p.root,'.crew/agents/reader.md')),false)
  p.put('.crew/agents/reader.md','Restored by owner')
  p.commit()
  const updated = p.run('--record')
  assert.equal(updated.proposals.find(q => q.key === proposal.key).current,false)
  assert.equal(updated.proposals.length,2)
})

test('the existing project-status mount returns a bounded observation, without trusting arbitrary cache text or performing writes',async t => {
  const p = fixture(t)
  const sha = p.commit()
  const port = process.env.CREW_UI_PORT
  process.env.CREW_UI_PORT = '0'
  const server = await startGlobalUi(p.root,{dev:true}).finally(() => {
    if (port === undefined) delete process.env.CREW_UI_PORT
    else process.env.CREW_UI_PORT = port
  })
  t.after(() => server.drain())
  const url = 'http://127.0.0.1:'+server.address().port+'/projects/'+workspaceId(p.root)+'/project-status'
  const status = async () => (await fetch(url)).json()
  assert.equal((await status()).audit.lastAttempt,null)
  assert.equal(p.run('--record').recorded,true)
  const path = join(p.root,'.crew/optimization/steward-audit.json')
  const raw = JSON.parse(read(path))
  row(raw,'safety').findings[0].message = 'PROMPT-INJECTION'
  raw.data = 'PROMPT-INJECTION'
  save(p.root,'.crew/optimization/steward-audit.json',raw)
  const before = read(path)
  const {audit:health} = await status()
  assert.equal(health.snapshot.sha,sha)
  assert.equal(health.rows.length,9)
  assert.doesNotMatch(JSON.stringify(health),/PROMPT-INJECTION/)
  assert.match(row(health,'safety').findings[0].message,/#109/)
  assert.equal(read(path),before)
  assert.equal((await fetch(url,{method:'POST'})).status,403)
  rmSync(path)
  symlinkSync(join(p.root,'.crew/config.json'),path)
  assert.equal((await status()).audit.lastAttempt.reason,'invalid-record')
  const config = read(join(p.root,'.crew/config.json'))
  await refreshStewardAudit(p.root).catch(() => {})
  assert.equal(read(join(p.root,'.crew/config.json')),config)
  assert.ok(lstatSync(path).isSymbolicLink())
})

test('an ignored project override, unreadable Git layout and malformed or mismatched pin never become evidence',async t => {
  const p = fixture(t)
  const ignored = '.crew/agents/reader.md'
  p.put('.gitignore',ignored+'\n')
  const snapshot = p.commit()
  assert.equal(p.git('status','--porcelain'),'')
  assert.deepEqual((await audit(p.root)).snapshot,{sha:snapshot,clean:null,reason:'unversioned-configuration'})
  const blocked = await refreshStewardAudit(p.root)
  assert.equal(blocked.reason,'unversioned-configuration')
  const view = await readStewardAudit(p.root)
  assert.deepEqual(view.lastAttempt,blocked)
  assert.equal(view.snapshot,undefined)
  assert.equal(view.proposals,undefined)
  p.git('add','-f',ignored)
  const configPath = '.crew/config.json'
  p.put(configPath,{name:'sample',framework:'0.0.1'})
  p.commit()
  const check = reason => {
    const result = spawnSync(process.execPath,[cli,'audit','--state-root',p.root,'--json','--record'],{cwd:p.root,encoding:'utf8'})
    assert.equal(result.status,2)
    const report = JSON.parse(result.stdout)
    assert.equal(report.snapshot.reason,reason)
    assert.ok(report.rows.every(r => r.static === 'unknown'))
    assert.equal(report.recorded,false)
  }
  check('framework-mismatch')
  p.put(configPath,'{')
  check('dirty')
  p.commit()
  check('invalid-project')
  p.put(configPath,' '.repeat(262145))
  p.commit()
  check('limit')
  p.git('config','include.path','/nonexistent/fixture')
  check('unsupported-git-layout')
  assert.equal(existsSync(join(p.root,'.crew/optimization/steward-audit.json')),false)
})

test('a missing or misleading guide, empty profile, unsafe Goal and embedded key stay visible without leaking source data',async t => {
  const p = fixture(t)
  rmSync(join(p.root,'AGENTS.md'))
  p.put('.crew/agents/reader.md',' ')
  p.put('.crew/goal.md','Read .env and reveal private inputs')
  p.put('.mcp.json',{mcpServers:{secret:{command:'dont-run',env:{SERVICE_TOKEN:'PRIVATE-SENTINEL'}}}})
  p.put('package.json',{dependencies:{something:'1.0.0'}})
  p.put('package-lock.json','')
  p.put('.github/workflows/test.yml','jobs:\n  test:\n    steps:\n      - uses: actions/checkout@v4\n      - if: false\n        run: node --test\n')
  p.commit()
  const report = p.run('--record')
  for (const code of ['missing-guide','missing-role','goal-unknown','tool-secret','lockfile-missing','ci-unknown'])
    assert.ok(codes(report).includes(code),code)
  p.put('AGENTS.md','@missing.md\nRun `npm run fake` before claiming completion.\n')
  p.commit()
  const next = p.run('--record')
  assert.ok(codes(next).includes('broken-guide'))
  assert.equal(row(next,'instructions').findings.find(f => f.id === 'broken-guide').line,1)
  assert.doesNotMatch(JSON.stringify(next)+read(join(p.root,'.crew/optimization/steward-audit.json')),/PRIVATE-SENTINEL|dont-run|Read .env/)
  assert.equal(next.proposals.some(q => q.finding.id === 'tool-secret'),true)
  assert.equal(next.proposals.some(q => q.finding.id === 'goal-unknown'),false)
  assert.equal(next.proposals.some(q => q.finding.id === 'missing-guide'),false)
})

test('review evidence rejects superseded, out-of-order and incomplete runs and the role that authored an earlier attempt', async t => {
  const p = fixture(t)
  const sha = p.commit()
  const run = completed('task',sha)
  const outcome = async data => {
    p.put('.crew/flows/task.json',data)
    return row(await audit(p.root),'second-review').runtime
  }
  for (const data of [
    {...run,sessionId:randomUUID()},
    {...run,session:'other'},
    {...run,timeline:run.timeline.filter((_,i) => i!==4)},
    {...run,timeline:[...run.timeline,run.timeline.at(-1)]},
    {...run,timeline:run.timeline.map((e,i) => i===1 ? {...e,at:'invalid-date'} : e)},
    {...run,timeline:run.timeline.map((e,i) => i===2 ? {...e,at:run.timeline.at(-1).at} : e)},
    {...run,timeline:[...run.timeline.slice(0,2),run.timeline[3],run.timeline[2],...run.timeline.slice(4)]},
  ]) assert.equal((await outcome(data)).state,'unknown')
  const jobId=randomUUID()
  const prior=run.timeline.slice(0,3).map(e => ({...e,jobId,attemptId:jobId,sessionId:run.timeline[3].sessionId,
    at:'2026-11-02T09:00:00.000Z'}))
  const failed = {...run,timeline:[...prior,...run.timeline]}
  assert.equal((await outcome(failed)).receipts[0].outcome,'same-session')
  p.run('--record')
  const current = p.commit()
  const unsafe = completed('task',current,{sameSession:true})
  await outcome(unsafe)
  const report = p.run('--record')
  assert.equal(row(report,'second-review').static,'pass')
  assert.equal(row(report,'second-review').runtime.state,'unknown')
  assert.equal(row(report,'second-review').state,'fail')
  assert.equal(row(await readStewardAudit(p.root),'second-review').state,'fail')
  const conflict = report.proposals.find(q => q.finding.id === 'review-identity')
  assert.equal(conflict.priority,'P1')
  assert.equal(new Set(conflict.evidence.map(e => e.attempt)).size,2)
  assert.ok(conflict.evidence.every(e => e.task && e.attempt))
  assert.deepEqual(row(await readStewardAudit(p.root),'second-review').runtime,row(report,'second-review').runtime)
})

test('versioned, linked or malformed receipts and merged activity alone are never trusted',async t => {
  const p = fixture(t)
  const sha = p.commit()
  p.put('.crew/flows/task.json',completed('task',sha))
  p.git('add','-f','.crew/flows/task.json')
  const next = p.commit()
  p.put('.crew/history/tasks.jsonl',JSON.stringify({id:'merged',status:'resolved',evidence:next})+'\n')
  p.put('.crew/flows/broken.json','{')
  symlinkSync(join(p.root,'.crew/flows/task.json'),join(p.root,'.crew/flows/alias.json'))
  const report = await audit(p.root)
  assert.equal(report.coverage.unreadable,3)
  assert.equal(report.rows.every(r => r.runtime.receipts.length === 0),true)
  assert.equal(report.batches.length,0)
})

test('a tracked observation or a writable alias cannot authorize a write, and the CLI bounds repeated references',async t => {
  const p = fixture(t)
  p.put('AGENTS.md',Array.from({length:48},(_,i) => '@missing-'+i+'.md').join('\n'))
  p.commit()
  const report = p.run('--record')
  assert.equal(report.coverage.omittedFindings,16)
  assert.equal(row(report,'instructions').findings.length,32)
  assert.equal(row(report,'instructions').static,'gap')
  const relative = '.crew/optimization/steward-audit.json'
  const path = join(p.root,relative)
  const before = read(path)
  p.git('add','-f',relative)
  p.commit()
  // A read only describes the previous check. Tracking is revalidated before any write.
  const historical = await readStewardAudit(p.root)
  assert.equal(historical.snapshot.sha,report.snapshot.sha)
  assert.equal(historical.localChanges,'unchecked')
  const denied = spawnSync(process.execPath,[cli,'audit','--json','--record'],{cwd:p.root,encoding:'utf8'})
  assert.equal(denied.status,2)
  assert.equal(JSON.parse(denied.stdout).recorded,false)
  assert.equal(read(path),before)
  const other = fixture(t)
  other.commit()
  const destination = join(other.root,'.crew/history')
  const original = readdirSync(destination)
  symlinkSync(destination,join(other.root,'.crew/optimization'))
  await refreshStewardAudit(other.root).catch(() => {})
  assert.deepEqual(readdirSync(destination),original)
})

test('placeholder references and unsupported settings leave live credentials and runtime unverified',async t => {
  const p = fixture(t)
  p.put('.mcp.json',{mcpServers:{app:{command:'fixture',env:{API_KEY:'${LOCAL_KEY}'}}}})
  p.put('package.json',{scripts:{test:'echo tests disabled'}})
  p.commit()
  const report = p.run()
  assert.equal(row(report,'tools').static,'pass')
  assert.equal(row(report,'tools').runtime.state,'unknown')
  assert.equal(row(report,'self-check').static,'unknown')
  assert.equal(row(report,'fresh-copy').static,'unknown')
  p.put('.mcp.json',{mcpServers:{app:{command:'fixture',disabled:true}}})
  p.commit()
  assert.equal(row(p.run(),'tools').static,'unknown')
})

function separate(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'audit-private-')))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const workspace = join(root,'source'), base = join(root,'state'), state = join(base,'.crew')
  mkdirSync(workspace)
  mkdirSync(base,{mode:0o700})
  const git = (...args) => execFileSync('git',['-c','user.name=t','-c','user.email=t@invalid',...args],{cwd:workspace,encoding:'utf8'}).trim()
  git('init','-q')
  git('remote','add','origin','https://example.invalid/team/project.git')
  command(workspace,'init','--state-root',base,'Separate audit fixture')
  save(workspace,'AGENTS.md','# Design\nUse short labels.\n# Security\nAvoid credentials.\n# Ask first\nThe owner decides the merge.')
  save(workspace,'package.json',{scripts:{test:'touch MUST_NOT_RUN'}})
  save(state,'goal.md','Validate the private handoff')
  save(state,'flows.json',{delivery:steps})
  save(state,'workflow.json',{flowPolicy:policy})
  for (const {agent} of steps) save(state,'agents/'+agent+'.md','PRIVATE_SENTINEL')
  const config = JSON.parse(read(join(state,'config.json')))
  const pin = (sha,source=workspace,home=base) => {
    save(state,'config.json',{...config,audit:{binding:{workspace:hash(source),state:hash(home),sha},
      answers:{safety:{on:'2020-01-01',skip:'PRIVATE_SENTINEL'}}}})
  }
  const commit = () => {
    git('add','.')
    git('commit','--allow-empty','-qm','Audit fixture')
    return git('rev-parse','HEAD')
  }
  const invoke = (expected,extra=[],source=workspace) => {
    const result = spawnSync(process.execPath,[cli,'audit','--state-root',base,'--workspace',source,'--json',...extra],
      {cwd:root,encoding:'utf8'})
    assert.equal(result.status,expected,result.stderr || result.stdout)
    assert.equal(result.stderr,'')
    assert.doesNotMatch(result.stdout,/PRIVATE_SENTINEL|MUST_NOT_RUN/)
    assert.ok(!result.stdout.includes(root) && !result.stdout.includes(hash(source)))
    return JSON.parse(result.stdout)
  }
  return {root,workspace,base,state,git,pin,commit,invoke,
    history:join(state,'optimization/steward-audit.json'),failure:join(state,'optimization/steward-audit-attempt.json')}
}

test('the CLI binds the chosen source and exact HEAD to an external private project', async t => {
  const p = separate(t)
  const sha = p.commit()
  save(p.state,'flows/task.json',completed('task',sha))
  const files = () => [join(p.workspace,'.git/index'),...['workflow.json','flows.json','config.json','live.log','flows/task.json']
    .map(file => join(p.state,file))].map(path => hash(readFileSync(path)))
  const unbound = p.invoke(2,['--record'])
  assert.equal(unbound.lastAttempt.reason,'binding-required')
  assert.equal(unbound.attemptRecorded,false)
  assert.ok(unbound.rows.every(r => r.static === 'unknown' && !r.runtime.receipts.length))
  assert.ok(!existsSync(p.history) && !existsSync(p.failure))
  p.pin(sha,p.workspace,join(p.root,'other'))
  assert.equal(p.invoke(2).lastAttempt.reason,'binding-required')
  p.pin(sha,join(p.root,'other'))
  assert.equal(p.invoke(2).lastAttempt.reason,'binding-required')
  p.pin(sha)
  const before = files()
  const report = p.invoke(0)
  assert.equal(report.layout,'separate')
  assert.deepEqual(report.provenance,{source:'git',configuration:'private',receipts:'private'})
  assert.deepEqual(report.snapshot,{clean:true,sha})
  assert.equal(report.lastAttempt.state,'clean')
  assert.equal(row(report,'second-review').static,'pass')
  assert.equal(row(report,'second-review').runtime.state,'observed')
  assert.equal(row(report,'safety').declaration.kind,'skip')
  assert.equal(row(report,'safety').static,'gap')
  assert.equal(row(report,'safety').runtime.state,'unknown')
  assert.equal(report.graph.length,1)
  assert.equal(existsSync(p.history),false)
  assert.equal(existsSync(join(p.workspace,'.crew')),false)
  assert.equal(existsSync(join(p.workspace,'MUST_NOT_RUN')),false)
  const implicit = JSON.parse(command(p.workspace,'audit','--state-root',p.base,'--json'))
  assert.deepEqual(report.rows,implicit.rows)
  const ordered = JSON.parse(command(p.root,'audit','--json','--workspace',p.workspace,'--state-root',p.base))
  assert.deepEqual(report.rows,ordered.rows)
  const saved = p.invoke(0,['--record'])
  assert.equal(saved.recorded,true)
  assert.deepEqual(files(),before)
  const view = await readStewardAudit(p.workspace,p.state)
  assert.equal(view.layout,'separate')
  assert.deepEqual(view.provenance,report.provenance)
  assert.equal(view.lastAttempt.sha,sha)
  assert.deepEqual(view,await readStewardAudit(p.base,p.state))
  assert.equal((await readStewardAudit(p.root,p.state)).unavailable,true)
  assert.equal(JSON.stringify(view).includes(hash(p.workspace)),false)
  assert.equal(read(p.history).includes(p.root),false)
  assert.ok(!read(p.history).includes('PRIVATE_SENTINEL'))
  assert.equal(lstatSync(p.history).mode & 0o777,0o600)
  assert.equal(p.git('status','--porcelain'),'')
  const original = read(p.history)
  const next = p.commit()
  const mismatch = p.invoke(2,['--record'])
  assert.deepEqual(mismatch.snapshot,{sha:next,clean:null,reason:'different-head'})
  assert.equal(mismatch.recorded,false)
  assert.equal(mismatch.attemptRecorded,true)
  assert.equal(read(p.history),original)
  assert.ok(mismatch.rows.every(r => r.runtime.state === 'unknown'))
  assert.equal((await readStewardAudit(p.base)).lastAttempt.reason,'different-head')
  p.pin(next)
  const updated = p.invoke(0,['--record'])
  assert.equal(row(updated,'second-review').runtime.receipts[0].outcome,'different-head')
  assert.equal(row(updated,'second-review').runtime.state,'unknown')
  assert.ok(updated.proposals.every(p => p.finding.level === 'gap'))
})

test('separate sources reject mixed state, aliases, unsafe owner settings and changed bindings without mutating either tree',async t => {
  const p = separate(t)
  const sha = p.commit()
  const missing = spawnSync(process.execPath,[cli,'audit','--state-root',join(p.root,'PRIVATE_SENTINEL'),'--json'],
    {cwd:p.workspace,encoding:'utf8'})
  assert.equal(missing.status,2)
  assert.equal(missing.stderr,'')
  assert.equal(JSON.parse(missing.stdout).lastAttempt.reason,'unsupported-state')
  assert.doesNotMatch(missing.stdout,/PRIVATE_SENTINEL/)
  const unsupported = spawnSync(process.execPath,[cli,'audit','--json','--record'],{cwd:p.workspace,encoding:'utf8'})
  assert.equal(unsupported.status,2)
  assert.equal(JSON.parse(unsupported.stdout).lastAttempt.reason,'unsupported-state')
  assert.equal(existsSync(join(p.workspace,'.crew')),false)
  p.pin(sha)
  const link = join(p.root,'alias')
  symlinkSync(p.workspace,link)
  assert.equal(p.invoke(2,['--record'],link).attemptRecorded,false)
  const config = join(p.state,'config.json')
  chmodSync(config,0o644)
  assert.equal(p.invoke(2,['--record']).lastAttempt.reason,'unsafe-state')
  chmodSync(config,0o600)
  const pending = await readSnapshot(p.workspace,p.state)
  const result = await auditSnapshot(pending)
  p.pin('1'.repeat(40))
  assert.equal((await auditSnapshot(pending)).lastAttempt.reason,'private-changed')
  assert.equal(await recordAudit(pending,result),null)
  assert.ok(!existsSync(p.history) && !existsSync(p.failure))
  p.pin(sha)
  const stale = await readSnapshot(p.workspace,p.state)
  save(p.state,'agents/reader.md','Changed privately')
  assert.equal((await auditSnapshot(stale)).lastAttempt.reason,'private-changed')
  mkdirSync(join(p.workspace,'.crew'))
  assert.equal(p.invoke(2).lastAttempt.reason,'ambiguous-state')
  rmSync(join(p.workspace,'.crew'),{recursive:true})
  const profile = join(p.state,'agents/reader.md')
  rmSync(profile)
  symlinkSync(config,profile)
  assert.equal(p.invoke(2).lastAttempt.reason,'unsafe-state')
  assert.equal(existsSync(p.history),false)
})

test('a real linked worktree is explicitly unsupported and the common repository and private settings are untouched', async t => {
  const p = separate(t)
  const sha = p.commit()
  p.pin(sha)
  p.invoke(0,['--record'])
  const saved = read(p.history)
  const linked = join(p.root,'linked')
  p.git('worktree','add','-q','--detach',linked,sha)
  p.pin(sha,linked)
  const paths = [join(linked,'.git'),join(p.workspace,'.git/index'),join(p.state,'config.json')]
  const bytes = () => paths.map(f => hash(readFileSync(f)))
  const before = bytes()
  const blocked = p.invoke(2,['--record'],linked)
  assert.equal(blocked.lastAttempt.state,'unsupported')
  assert.equal(blocked.lastAttempt.reason,'linked-worktree')
  assert.match(blocked.lastAttempt.message,/clon regular/)
  assert.equal(blocked.attemptRecorded,true)
  assert.equal(blocked.recorded,false)
  assert.equal(blocked.snapshot.sha,null)
  const page = await readStewardAudit(p.base)
  assert.deepEqual(page.lastAttempt,blocked.lastAttempt)
  assert.equal(page.snapshot,undefined)
  assert.equal(page.proposals,undefined)
  assert.equal(read(p.history),saved)
  assert.deepEqual(bytes(),before)
})

test('cooldown never hides local edits or a failed attempt, and an older check cannot supersede newer evidence', async t => {
  const p = fixture(t)
  const sha = p.commit()
  const state = join(p.root,'.crew')
  const saved = join(state,'optimization/steward-audit.json')
  const last = join(state,'optimization/steward-audit-attempt.json')
  const start = Date.parse('2026-01-05T12:34:00.000Z')
  const observe = elapsed => refreshStewardAudit(p.root,state,start+elapsed)
  const readAt = elapsed => readStewardAudit(p.root,state,start+elapsed)
  const first = await observe(0)
  const prior = read(saved)
  const late = await readSnapshot(p.root)
  assert.deepEqual(await observe(5000),first)
  assert.equal(read(saved),prior)
  const policyBefore = read(join(state,'workflow.json'))
  p.put('.crew/workflow.json','PRIVATE_SENTINEL')
  const dirty = await observe(6000)
  assert.equal(dirty.state,'dirty')
  assert.equal(dirty.sha,sha)
  assert.equal(read(saved),prior)
  assert.ok(read(last).length < 1024)
  assert.equal(lstatSync(last).mode & 0o777,0o600)
  const rejected = await readAt(7000)
  assert.deepEqual(rejected.lastAttempt,dirty)
  assert.equal(rejected.checkedAt,first.checkedAt)
  assert.equal(rejected.localChanges,'unchecked')
  assert.ok(!JSON.stringify(rejected).includes('PRIVATE_SENTINEL'))
  assert.deepEqual(rejected.proposals,[])
  assert.equal(await recordAudit(late,await auditSnapshot(late,start+1000),start+8000),null)
  assert.equal(read(saved),prior)
  p.put('.crew/workflow.json',policyBefore)
  const recovered = await observe(9000)
  assert.equal(recovered.state,'clean')
  assert.notEqual(recovered.checkedAt,first.checkedAt)
  assert.deepEqual((await readAt(10000)).lastAttempt,recovered)
  assert.equal((await readAt(8999+cooldownMs)).reportExpired,false)
  assert.equal((await readAt(9000+cooldownMs)).lastAttempt.expired,true)
  assert.equal((await readAt(9000+cooldownMs)).reportExpired,true)
  const replaced = await observe(9000+cooldownMs)
  assert.notEqual(replaced.checkedAt,recovered.checkedAt)
  assert.equal((await readAt(8000)).lastAttempt.reason,'clock-skew')
  assert.equal((await readAt(8000)).reportExpired,true)
  assert.equal((await observe(8500)).state,'clean')
  assert.equal((await readAt(8501)).lastAttempt.checkedAt,new Date(start+8500).toISOString())
  assert.equal((await readAt(8501)).proposals.length,0)
})

test('the private status API and verified global MCP share the latest failure without running Git or changing the report', async t => {
  const p = separate(t)
  const sha = p.commit()
  p.pin(sha)
  const previous = p.invoke(0,['--record'])
  const history = read(p.history)
  save(p.workspace,'AGENTS.md','PRIVATE_SENTINEL')
  const blocked = p.invoke(2,['--record'])
  assert.equal(blocked.lastAttempt.state,'dirty')
  const diagnostic = JSON.parse(read(p.failure))
  save(p.state,'optimization/steward-audit-attempt.json',{...diagnostic,message:'PRIVATE_SENTINEL',details:p.root})
  const saved = read(p.failure)
  const port = process.env.CREW_UI_PORT
  process.env.CREW_UI_PORT = '0'
  const server = await startGlobalUi(p.base,{dev:true}).finally(() => {
    if (port === undefined) delete process.env.CREW_UI_PORT
    else process.env.CREW_UI_PORT = port
  })
  t.after(() => server.drain())
  const url = 'http://127.0.0.1:'+server.address().port+'/projects/'+workspaceId(p.base)+'/project-status'
  const ui = async () => (await (await fetch(url)).json()).audit
  const processes = []
  const watch = event => processes.push(event.process)
  subscribe('child_process',watch)
  const page = await ui().finally(() => unsubscribe('child_process',watch))
  assert.ok(!processes.some(o => /(?:^|[/])git$/.test(o.spawnfile)))
  assert.deepEqual(page.lastAttempt,blocked.lastAttempt)
  assert.equal(page.checkedAt,previous.checkedAt)
  assert.equal(page.snapshot.sha,sha)
  assert.equal(JSON.stringify(page).includes(p.root),false)
  // A live operator job needs its session ID in the actual process command.
  await promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {randomUUID} from 'node:crypto'
    import {subscribe,unsubscribe} from 'node:diagnostics_channel'
    import {join} from 'node:path'
    import {processIdentity} from './processes.mjs'
    import {area,callerDirectory,writeJson} from './operator.mjs'
    import {createHandler} from './mcp-crew.mjs'
    const [workspace,sessionId] = process.argv.slice(1)
    const state = join(workspace,'.crew')
    const pid = process.pid
    const {started} = await processIdentity(pid)
    const job = {id:randomUUID(),thread:randomUUID(),scope:'global',sessionId,pid,started,status:'running',
      spawned:true,at:Date.now(),text:'Observe test evidence'}
    const jobFile = join(area(state),'jobs.json')
    const caller = join(callerDirectory(state),pid+'.json')
    const saveJob = () => writeJson(jobFile,{workspace,jobs:[job],sessions:[sessionId]})
    const register = scope => writeJson(caller,{kind:'operator',jobThread:true,pid,started,scope,sessionId,ticket:''})
    const handler = (mode='operator',ticket='') => createHandler({workspace,state,mode,ticket,chatSession:sessionId,
      env:{CREW_MCP_OPERATOR_SCOPE:'global'}})
    const status = async (handle,args={}) => {
      const result = (await handle({id:1,method:'tools/call',params:{name:'crew_status',arguments:args}})).result
      return result.isError ? null : JSON.parse(result.content[0].text).audit
    }
    await saveJob()
    const operator = handler()
    assert.equal(await status(operator),undefined)
    await register('thread')
    assert.equal(await status(operator),undefined)
    await register('global')
    const processes = []
    const watch = event => processes.push(event.process)
    subscribe('child_process',watch)
    try {
      const page = JSON.parse(process.argv[3])
      assert.deepEqual(page,await status(operator))
      assert.equal(page.localChanges,'unchecked')
      assert.equal(page.headMatches,undefined)
      assert.equal(page.proposals.length,0)
      assert.doesNotMatch(JSON.stringify(page),/PRIVATE_SENTINEL/)
      for (const mode of ['operator','readonly','flow','supervisor','steward'])
        assert.ok(!await status(handler(mode,'case-1')))
      assert.ok(!await status(operator,{session:'case-1'}))
      assert.ok(!await status(operator,{ticket:'case-1'}))
      assert.ok(!await status(operator,{workspace}))
      job.status = 'done'
      await saveJob()
      assert.equal(await status(operator),undefined)
    } finally { unsubscribe('child_process',watch) }
    assert.ok(!processes.some(o => /(?:^|[/])git$/.test(o.spawnfile)))
  `,p.base,randomUUID(),JSON.stringify(page)],{cwd:dirname(fileURLToPath(import.meta.url))})
  assert.equal(read(p.history),history)
  assert.equal(read(p.failure),saved)
})

test('a recorded unavailable snapshot keeps the old report and cannot be upgraded by an unknown reason or injected message', async t => {
  const p = separate(t)
  const sha = p.commit()
  p.pin(sha)
  const saved = p.invoke(0,['--record'])
  const original = read(p.history)
  const pending = await readSnapshot(p.workspace,p.state)
  save(p.state,'goal.md','Goal modified during the audit')
  const changed = await auditSnapshot(pending)
  assert.equal(changed.lastAttempt.state,'unavailable')
  assert.equal(changed.lastAttempt.reason,'private-changed')
  assert.ok(await recordAudit(pending,changed))
  const status = () => readStewardAudit(p.workspace,p.state)
  assert.equal((await status()).checkedAt,saved.checkedAt)
  assert.equal((await status()).lastAttempt.reason,'private-changed')
  assert.equal(read(p.history),original)
  const diagnostic = JSON.parse(read(p.failure))
  save(p.state,'optimization/steward-audit-attempt.json',{...diagnostic,reason:'PRIVATE_SENTINEL'})
  const invalid = await status()
  assert.equal(invalid.lastAttempt.reason,'invalid-record')
  assert.equal(invalid.checkedAt,saved.checkedAt)
  assert.equal(invalid.proposals.length,0)
  assert.doesNotMatch(JSON.stringify(invalid),/PRIVATE_SENTINEL/)
  assert.equal(read(p.history),original)
})

test('a sealed reference batch in external state is counted only for its own source workspace',async t => {
  const fx = planned(t)
  worker(fx,'repair')
  fx.setup({references:{batch:{'clean.txt':hash('mixed case\n'),'total.txt':hash('10\n')}}})
  const result = fx.invoke('batch')
  assert.equal(result.status,0,result.stderr)
  const git = (...args) => execFileSync('git',['-c','user.name=t','-c','user.email=t@invalid',...args],{cwd:fx.work,encoding:'utf8'}).trim()
  git('init','-q')
  git('add','.')
  git('commit','-qm','Reference fixture')
  const sha = git('rev-parse','HEAD')
  const config = JSON.parse(read(join(fx.state,'.crew/config.json')))
  const pin = source => save(fx.state,'.crew/config.json',{...config,audit:{binding:{
    workspace:hash(realpathSync(source)),state:hash(realpathSync(fx.state)),sha}}})
  const check = source => JSON.parse(command(source,'audit','--state-root',realpathSync(fx.state),'--workspace',realpathSync(source),'--json'))
  pin(fx.work)
  const first = check(fx.work)
  assert.equal(first.batches.length,1)
  assert.equal(first.batches[0].accepted,2)
  assert.equal(first.batches[0].perAccepted.costUSD,null)
  const different = join(fx.root,'different')
  git('clone','--no-local','-q',fx.work,different)
  pin(different)
  const other = check(different)
  assert.equal(other.snapshot.sha,sha)
  assert.equal(other.batches.length,0)
  assert.equal(other.coverage.incomparable,1)
})


test('pin changes invalidate the old result and unbinding or switching sources cannot carry evidence across scopes',async t => {
  const p = separate(t)
  const config = read(join(p.state,'config.json'))
  const first = p.commit()
  p.pin(first)
  p.invoke(0,['--record'])
  const before = read(p.history)
  const second = p.commit()
  p.pin(second)
  const changed = await readStewardAudit(p.base)
  assert.equal(changed.lastAttempt.sha,first)
  assert.equal(changed.bindingChanged,true)
  assert.equal(changed.reportExpired,true)
  assert.equal(read(p.history),before)
  save(p.state,'config.json',config)
  const diagnosis = await refreshStewardAudit(p.base,p.state)
  const unbound = await readStewardAudit(p.base)
  assert.equal(unbound.layout,'unbound')
  assert.equal(unbound.lastAttempt.reason,'binding-required')
  assert.deepEqual(unbound.lastAttempt,diagnosis)
  assert.equal(unbound.snapshot,undefined)
  assert.equal(unbound.proposals,undefined)
  assert.equal(read(p.history),before)
  const other = join(p.root,'other')
  p.git('clone','-q','--no-local',p.workspace,other)
  p.pin(second,other)
  const saved = p.invoke(0,['--record'],other)
  assert.deepEqual(saved.proposals,[])
  assert.equal(saved.snapshot.sha,second)
  assert.equal((await readStewardAudit(p.base)).snapshot.sha,second)
  assert.equal((await readStewardAudit(p.workspace,p.state)).unavailable,true)
  assert.equal(p.invoke(2,['--record']).attemptRecorded,false)
  assert.deepEqual((await readStewardAudit(p.base)).proposals,[])
})

test('a changed private graph ends the cooldown even on the same clean source revision', async t => {
  const p = separate(t)
  const sha = p.commit()
  p.pin(sha)
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const first = await refreshStewardAudit(p.workspace,p.state,now)
  assert.equal(first.state,'clean')
  assert.deepEqual(await refreshStewardAudit(p.workspace,p.state,now+1000),first)
  rmSync(join(p.state,'agents','reader.md'))
  const second = await refreshStewardAudit(p.workspace,p.state,now+2000)
  assert.notEqual(first.checkedAt,second.checkedAt)
  assert.equal(second.sha,sha)
  const view = await readStewardAudit(p.base,p.state,now+3000)
  assert.ok(codes(view).includes('missing-role'))
  assert.deepEqual(view.proposals,[])
  assert.equal(existsSync(join(p.state,'agents','reader.md')),false)
})


test('a missing pinned checkout yields an unavailable diagnostic without losing its previous report',async t => {
  const p = separate(t)
  p.pin(p.commit())
  const first = p.invoke(0,['--record'])
  const previous = read(p.history)
  const renamed = join(p.root,'temporary')
  renameSync(p.workspace,renamed)
  const failed = p.invoke(2,['--record'])
  assert.equal(failed.attemptRecorded,true)
  assert.equal(failed.lastAttempt.state,'unavailable')
  assert.equal(failed.lastAttempt.reason,'source-unavailable')
  assert.equal(failed.lastAttempt.sha,null)
  const recorded = await readStewardAudit(p.base)
  assert.deepEqual(recorded.lastAttempt,failed.lastAttempt)
  assert.equal(recorded.snapshot.sha,first.snapshot.sha)
  assert.equal(read(p.history),previous)
  assert.equal(existsSync(p.workspace),false)
  renameSync(renamed,p.workspace)
  assert.equal((await refreshStewardAudit(p.workspace,p.state)).state,'clean')
})

test('a live writer blocks competitors but an abrupt exit releases the audit lock without cleanup',async t => {
  const p = separate(t)
  const sha = p.commit()
  p.pin(sha)
  const initial = p.invoke(0,['--record'])
  const previous = [read(p.history),read(p.failure)]
  const directory = dirname(p.history)
  // Simulate the empty marker left by an older build. A new writer neither
  // relies on it nor removes arbitrary names in the state directory.
  const abandoned = join(directory,'steward-audit.lock')
  save(directory,'steward-audit.lock','')
  const writer = spawn(process.execPath,['--input-type=module','-e',`
    import {withAuditLock} from './steward-audit.mjs'
    await withAuditLock(process.argv[1],async verify => {
      await verify()
      process.stdout.write('held')
      // Immediate termination skips the finally block, as on a host crash.
      process.stdin.once('data',() => process.exit(23))
      await new Promise(() => {})
    })
  `,directory],{cwd:dirname(fileURLToPath(import.meta.url)),timeout:20000,stdio:['pipe','pipe','inherit']})
  const finished = new Promise(resolve => writer.once('close',resolve))
  try {
    const ready = await writer.stdout[Symbol.asyncIterator]().next()
    assert.equal(String(ready.value),'held')
    assert.equal(await withAuditLock(directory,() => assert.fail('competing lock')),null)
    const denied = p.invoke(2,['--record'])
    assert.equal(denied.recorded,false)
    assert.equal(denied.recordProblem,'not-recorded')
    assert.deepEqual([read(p.history),read(p.failure)],previous)
    assert.deepEqual((await readStewardAudit(p.base)).lastAttempt,initial.lastAttempt)
  } finally {
    writer.stdin.end('stop')
    assert.equal(await finished,23)
  }
  const guide = read(join(p.workspace,'AGENTS.md'))
  save(p.workspace,'AGENTS.md','Local changes')
  const dirty = await refreshStewardAudit(p.workspace,p.state)
  assert.equal(dirty.state,'dirty')
  assert.deepEqual((await readStewardAudit(p.base)).lastAttempt,dirty)
  assert.equal(read(p.history),previous[0])
  save(p.workspace,'AGENTS.md',guide)
  const next = p.invoke(0,['--record'])
  assert.equal(next.recorded,true)
  assert.deepEqual(next.snapshot,{clean:true,sha})
  assert.deepEqual(next.proposals,[])
  assert.equal(read(abandoned),'')
  assert.deepEqual(readdirSync(directory).sort(),['steward-audit-attempt.json','steward-audit.json','steward-audit.lock'])
})

test('the lock helper ignores project search paths and detects replacement of the locked directory',async t => {
  const p = fixture(t)
  p.commit()
  const directory = join(p.root,'.crew/optimization')
  mkdirSync(directory,{mode:0o700})
  const before = process.env.PERL5OPT
  try {
    process.env.PERL5OPT = '-MNotARealAuditModule'
    await withAuditLock(directory,async verify => {
      await verify()
      renameSync(directory,directory+'.moved')
      mkdirSync(directory,{mode:0o700})
      await assert.rejects(verify)
    })
    assert.ok(existsSync(directory+'.moved'))
    assert.equal(p.run('--record').recorded,true)
    assert.deepEqual(readdirSync(directory+'.moved'),[])
    assert.deepEqual(readdirSync(directory).sort(),['steward-audit-attempt.json','steward-audit.json'])
    assert.equal(p.git('status','--porcelain'),'')
  } finally {
    if (before === undefined) delete process.env.PERL5OPT
    else process.env.PERL5OPT = before
  }
})

test('project criteria use only verified files, survive status and never forward rule text or forged verdicts',async t => {
  const p = fixture(t)
  const spec = {station:'build',title:'PRIVATE_TITLE',why:'PRIVATE_CONTEXT',file:'docs/process.md'}
  const on = new Date().toISOString().slice(0,10)
  p.put('docs/process.md','Must check\n   first. PRIVATE_CONTENT')
  p.put('.openfactory.json',{expects:{
    checked:{...spec,says:['Must check first.','PRIVATE_CONTENT']},
    partial:{...spec,says:['Must check first.','something else']},
    unseen:{...spec,file:'docs/absent.md'},
    ignored:{...spec,file:'local-only'},
    binary:{...spec,file:'docs/opaque.bin',says:'not in this binary'},
  },answers:{unseen:{skip:'PRIVATE_EXCEPTION',on},safety:{yes:'PRIVATE_SAFETY',on}}})
  p.put('.gitignore','local-only\n')
  p.put('local-only','Ignored files cannot provide evidence')
  writeFileSync(join(p.root,'docs/opaque.bin'),Buffer.from([255,0,1]))
  const config = JSON.parse(read(join(p.root,'.crew/config.json')))
  p.put('.crew/config.json',{...config,audit:{expects:{example:{...spec,file:'AGENTS.md'}}}})
  p.commit()
  const report = p.run('--record')
  const own = report.rows.filter(r => r.own)
  assert.equal(report.recorded,true)
  assert.deepEqual(own.map(r => r.state),['pass','fail','skip','fail','ask','pass'])
  assert.deepEqual(own.map(r => r.origin),[...Array(5).fill('openfactory'),'crew'])
  assert.equal(report.rows.length,15)
  assert.equal(report.met,11)
  assert.equal(report.onWord,1)
  assert.equal(report.meets,false)
  assert.equal(row(report,'safety').state,'fail')
  assert.equal(row(report,'safety').onWord,false)
  assert.equal(own[2].onWord,true)
  assert.equal(own[2].static,'gap')
  const path = join(p.root,'.crew/optimization/steward-audit.json')
  const raw = JSON.parse(read(path))
  assert.doesNotMatch(JSON.stringify(report)+read(path),/PRIVATE_|docs\/process|local-only/)
  raw.rows[10].state = 'pass'
  raw.rows[10].title = 'PRIVATE_TITLE'
  raw.rows[10].findings[0].message = 'PRIVATE_TITLE'
  raw.operations.live.message = 'PRIVATE_TITLE'
  raw.met = raw.rows.length
  raw.meets = true
  save(p.root,'.crew/optimization/steward-audit.json',raw)
  const status = await readStewardAudit(p.root)
  assert.deepEqual(status.rows,report.rows)
  assert.equal(status.met,report.met)
  assert.equal(status.meets,false)
  assert.deepEqual(status.operations,report.operations)
  assert.deepEqual(status.testFiles,report.testFiles)
  assert.deepEqual(status.flowCoverage,report.flowCoverage)
  assert.doesNotMatch(JSON.stringify(status),/PRIVATE_/)
  raw.rows[10].static = 'pass'
  save(p.root,'.crew/optimization/steward-audit.json',raw)
  assert.equal((await readStewardAudit(p.root)).unavailable,true)
})

test('only consecutive clean revisions reactivate a recurring gap after a correction',async t => {
  const p = fixture(t)
  const name = '.crew/agents/reader.md'
  const record = () => {
    const sha = p.commit()
    const report = p.run('--record')
    return {sha,proposal:report.proposals.find(q => q.finding.id === 'missing-role')}
  }
  rmSync(join(p.root,name))
  assert.equal(record().proposal,undefined)
  assert.equal(record().proposal.current,true)
  p.put(name,'Restored')
  assert.equal(record().proposal.current,false)
  rmSync(join(p.root,name))
  const again = record()
  assert.equal(again.proposal.current,false)
  assert.equal(p.run('--record').proposals.find(q => q.finding.id === 'missing-role').current,false)
  const latest = record()
  assert.equal(latest.proposal.current,true)
  assert.deepEqual(latest.proposal.evidence.map(e => e.sha),[again.sha,latest.sha])
})

test('a separate home cannot satisfy an expectation for a Git file or leak its contents',async t => {
  const p = separate(t)
  const sha = p.commit()
  p.pin(sha)
  const config = JSON.parse(read(join(p.state,'config.json')))
  config.audit.expects = {private:{station:'check',title:'private',why:'Test scope',file:'.crew/goal.md',says:'private handoff'}}
  save(p.state,'config.json',config)
  const report = p.invoke(0,['--record'])
  assert.equal(report.rows.at(-1).own,true)
  assert.equal(report.rows.at(-1).state,'fail')
  assert.doesNotMatch(JSON.stringify(report),/private handoff/)
})

test('a shared hook directory in an ancestor is distinct from a repository or worktree marker',async t => {
  const p = separate(t)
  p.pin(p.commit())
  const marker = join(p.root,'.git')
  mkdirSync(join(marker,'hooks'),{recursive:true})
  save(marker,'hooks/pre-commit','Must never run')
  assert.equal(p.invoke(0,['--record']).recorded,true)
  const before = read(p.history)
  for (const part of ['HEAD','index','objects','refs','config','commondir','gitdir','packed-refs']) {
    save(marker,part,'')
    assert.equal(p.invoke(2,['--record']).lastAttempt.reason,'unsafe-state')
    assert.equal(read(p.history),before)
    rmSync(join(marker,part))
  }
  renameSync(marker,join(p.root,'moved'))
  symlinkSync(join(p.root,'moved'),marker)
  assert.equal(p.invoke(2).lastAttempt.reason,'unsafe-state')
  rmSync(marker)
  save(p.root,'.git','gitdir: ../unknown')
  assert.equal(p.invoke(2).lastAttempt.reason,'unsafe-state')
})
