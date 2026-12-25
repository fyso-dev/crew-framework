import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'

import {planned,worker} from '../tests/fixtures/queue-plan.mjs'
import {hash} from '../tools/queue-check.mjs'
import {audit} from './audit.mjs'
import {auditGraph} from './audit-graph.mjs'
import {auditReceipts} from './audit-receipts.mjs'
import {templateVersion} from './flows.mjs'
import {readStewardAudit,refreshStewardAudit} from './steward-audit.mjs'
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
  assert.deepEqual(report.rows.map(r => r.id),['upkeep','tools','principles','instructions','safety','fresh-copy','self-check','second-review','merge'])
  assert.deepEqual(codes(report),['policy-empty'])
  assert.equal(report.rows.every(r => r.runtime.state === 'unknown'),true)
  assert.equal(row(report,'second-review').static,'pass')
  assert.equal(report.graph[0].steps[1].onRejected,1)
  assert.equal(row(report,'safety').findings[0].priority,'P1')
  assert.deepEqual(bytes(),before)
  assert.deepEqual(tree(),entries)
  assert.equal(existsSync(join(p.root,'RAN')),false)
  assert.deepEqual(await audit(p.root,0),await audit(p.root,0))
  assert.equal(JSON.parse(command(process.cwd(),'audit','--state-root',p.root,'--json')).snapshot.sha,sha)
  for (const bad of [['--check'],['--json','--json'],['--fix']]) {
    const result = spawnSync(process.execPath,[cli,'audit',...bad],{cwd:p.root})
    assert.equal(result.status,2)
    assert.match(String(result.stderr),/Usage/)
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
  assert.equal((await readStewardAudit(p.root)).checkedAt,stored.checkedAt)
  p.commit()
  assert.equal((await readStewardAudit(p.root)).headMatches,false)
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
  return {task,session:task,sessionId:sessions.at(-1),jobId:jobs.at(-1),steps,after,policy,timeline,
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
  write({...run,engine:'dagu',dagu:{status:'running'}})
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
  assert.equal(stored.headMatches,true)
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
  assert.equal(JSON.parse((await call(steward)).content[0].text).audit.snapshot.sha,second)
  assert.equal(JSON.parse((await call(status('operator'))).content[0].text).audit.snapshot.sha,second)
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
  assert.equal((await status()).audit,undefined)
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
  assert.deepEqual((await status()).audit,{unavailable:true})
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
  assert.deepEqual(await readStewardAudit(p.root),{unavailable:true})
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
