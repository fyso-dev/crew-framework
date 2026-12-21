import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createHandler} from './mcp-crew.mjs'
import {startGlobalUi} from './server.mjs'
import {scheduleNew} from './scheduler.mjs'

const config = {owner:'example', number:3, assignee:'owner', ticketPrefix:'ETP'}
const itemId = 'PVTI_fixture'

test('local board endpoints read the cached report, validate human decisions and keep scheduler data private', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-board-http-')))
  const state = join(workspace,'.crew')
  const bin = join(workspace,'bin')
  const callsFile = join(workspace,'github-calls')
  const fixtureFile = join(workspace,'github-fixture.json')
  const previousEnv = Object.fromEntries(['PATH','CREW_UI_PORT','CREW_SCHEDULER','CLAUDE_CONFIG_DIR','CODEX_HOME']
    .map(key => [key,process.env[key]]))
  let server
  t.after(async () => {
    if (server) await server.drain()
    for (const [key,value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(workspace,{recursive:true,force:true})
  })
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(bin)
  await writeFile(join(state,'agents','developer.md'),'# Developer\n')
  await writeFile(join(state,'live.log'),'')
  await writeFile(callsFile,'')
  await writeFile(join(bin,'gh'),`#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] !== 'api' || args[1] !== 'graphql' || !args.some(arg => arg.includes('query CrewBoardPage'))) process.exit(1)
fs.appendFileSync(${JSON.stringify(callsFile)},'read\\n')
process.stdout.write(fs.readFileSync(${JSON.stringify(fixtureFile)},'utf8'))
`,{mode:0o700})
  const pageInfo = {hasNextPage:false,endCursor:null}
  const updatedAt = '2026-12-01T12:00:00Z'
  const row = {id:itemId,isArchived:false,updatedAt,linked:null,status:{__typename:'ProjectV2ItemFieldSingleSelectValue',name:'Open'},
    content:{__typename:'Issue',id:'I_fixture',state:'OPEN',number:1,title:'ETP-1 Open issue',url:'https://github.com/example/demo/issues/1',
      createdAt:updatedAt,body:'Body only in provider',repository:{nameWithOwner:'example/demo'},
      assignees:{pageInfo,nodes:[{login:'owner'}]},closedByPullRequestsReferences:{pageInfo,nodes:[]},
      comments:{nodes:[],pageInfo:{hasPreviousPage:false,startCursor:null}}}}
  const payload = {data:{repositoryOwner:{login:'example',projectV2:{
    id:'PVT_fixture',number:3,closed:false,statusDefinition:{__typename:'ProjectV2SingleSelectField'},
    items:{totalCount:1,pageInfo,nodes:[row]}
  }}}}
  await writeFile(fixtureFile,JSON.stringify(payload))
  Object.assign(process.env,{PATH:bin+':'+previousEnv.PATH,CREW_UI_PORT:'0',CREW_SCHEDULER:'0',
    CLAUDE_CONFIG_DIR:join(workspace,'claude'),CODEX_HOME:join(workspace,'codex')})
  server = await startGlobalUi(workspace,{dev:true,mode:'--claude'})
  const origin = 'http://127.0.0.1:'+server.address().port
  const project = createHash('sha256').update(workspace).digest('hex').slice(0,16)
  const link = origin+'/projects/'+project+'/'
  const post = (path,body,headers = {}) => fetch(link+path,{method:'POST',headers:{
    origin,'content-type':'application/json','x-crew-request':path === 'board-decision' ? 'approval' : 'project-session',...headers
  },body:JSON.stringify(body)})
  const calls = async () => (await readFile(callsFile,'utf8')).trim().split('\n').filter(Boolean).length

  assert.deepEqual(await (await fetch(link+'board-report')).json(),{enabled:false})
  await writeFile(join(state,'board-monitor.json'),JSON.stringify(config))
  assert.equal((await (await fetch(link+'board-report')).json()).revision,null)
  assert.equal((await fetch(link+'board-report',{headers:{origin:'https://example.invalid'}})).status,403)
  assert.equal((await post('board-refresh',{assignee:'other'})).status,400)
  assert.equal(await calls(),0)
  const response = await post('board-refresh',{})
  assert.equal(response.status,200,await response.clone().text())
  const report = await response.json()
  assert.match(report.revision,/^[a-f0-9]{64}$/)
  assert.equal(report.items[0].id,itemId)
  assert.equal(JSON.stringify(report).includes('Body only in provider'),false)
  assert.equal(await calls(),1)
  const cached = await (await fetch(link+'board-report')).json()
  assert.equal(cached.revision,report.revision)
  assert.equal(await calls(),1)

  const decision = {revision:report.revision,ids:[itemId],decision:'reject'}
  for (const headers of [{origin:'https://example.invalid'},{'x-crew-request':'project-session'},
    {'x-crew-agent':'operator'},{'mcp-session-id':'fixture'},{'user-agent':'codex-cli'}]) {
    assert.equal((await post('board-decision',decision,headers)).status,403)
  }
  assert.equal((await post('board-decision',{...decision,human:true})).status,400)
  assert.equal((await post('board-decision',{...decision,ids:[itemId,itemId]})).status,400)
  assert.equal(await calls(),1)
  const denied = await post('board-decision',{...decision,revision:'a'.repeat(64)})
  assert.equal(denied.status,409)
  assert.equal((await denied.json()).report.revision,report.revision)
  assert.equal(await calls(),1)
  const rejected = await post('board-decision',decision)
  assert.equal(rejected.status,200,await rejected.clone().text())
  assert.equal((await rejected.json()).items[0].decision.decision,'reject')
  assert.match(await readFile(join(state,'board-state.md'),'utf8'),/Board monitor rejection batch/)
  assert.equal(await calls(),2)

  await scheduleNew({workspace,state,at:new Date(Date.now()+60_000).toISOString(),agent:'developer',model:'sonnet',prompt:'Private fixture prompt'})
  const events = await (await fetch(link+'events')).json()
  assert.equal(events.boardMonitor.revision,report.revision)
  assert.equal(events.schedulePreview.length,1)
  assert.equal(JSON.stringify(events.schedulePreview).includes('Private fixture prompt'),false)
  assert.equal(await calls(),2)
  const operatorState = await fetch(link+'operator-ui/state',{method:'POST',headers:{
    origin,'content-type':'text/plain','x-crew-request':'operator'
  },body:JSON.stringify({session:'',live:false,schedulerRunning:true})})
  assert.equal(operatorState.status,200,await operatorState.clone().text())
  const mcp = createHandler({workspace,state})
  const snapshot = await mcp({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ui_snapshot'}})
  assert.deepEqual(JSON.parse(snapshot.result.content[0].text).scheduler,{running:false,pending:1,overdue:0})
})
