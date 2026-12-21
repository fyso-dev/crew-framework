import assert from 'node:assert/strict'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {refreshBoardReport} from './board-operations.mjs'
import {createHandler} from './mcp-crew.mjs'
import {boardSnapshotTool, boardToolEnabled, crewToolList, stewardToolList} from './operator.mjs'

const name = 'crew_board_snapshot'
const config = {owner:'example',number:3,assignee:'owner',ticketPrefix:'ETP'}
const first = '2026-12-01T12:00:00Z'
const second = '2026-12-02T12:00:00Z'
const token = 'ghp_ABCDEFGHIJKLMNOP00000000'

test('MCP advertises board reads only in enabled operator and readonly sessions and paginates revisions', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-board-mcp-')))
  const state = join(workspace,'.crew')
  t.after(() => rm(workspace,{recursive:true,force:true}))
  await mkdir(state)
  const handlers = Object.fromEntries(['operator','readonly','flow','steward','supervisor']
    .map(mode => [mode,createHandler({workspace,state,mode,ticket:'scope'})]))
  const rpc = async (mode,method,params) => (await handlers[mode]({jsonrpc:'2.0',id:1,method,params})).result
  const list = async mode => (await rpc(mode,'tools/list')).tools.map(tool => tool.name)
  const call = (mode,args = {},tool = name) => rpc(mode,'tools/call',{name:tool,arguments:args})
  const result = async (...args) => {
    const response = await call(...args)
    assert.equal(response.isError,undefined,response.content[0].text)
    return JSON.parse(response.content[0].text)
  }

  assert.equal(await boardToolEnabled(workspace,state),false)
  assert.equal((await list('operator')).includes(name),false)
  assert.deepEqual(await result('operator'),{enabled:false})
  await writeFile(join(state,'board-monitor.json'),JSON.stringify(config))
  assert.equal(await boardToolEnabled(workspace,state),true)
  assert.equal(crewToolList(false,true).includes(boardSnapshotTool),true)
  assert.equal(stewardToolList(true).includes(boardSnapshotTool),false)
  for (const mode of ['operator','readonly']) {
    assert.equal((await list(mode)).includes(name),true)
    assert.equal((await result(mode)).revision,null)
  }
  for (const mode of ['flow','steward','supervisor']) {
    assert.equal((await list(mode)).includes(name),false)
    assert.equal((await call(mode)).isError,true)
  }
  assert.equal((await call('operator',{changesOnly:'true'})).isError,true)
  assert.equal((await call('operator',{decision:'approve'})).isError,true)
  for (const args of [{sinceRevision:null},{sinceRevision:'bad'}, {sinceRevision:'b'.repeat(64),refresh:true}]) {
    assert.equal((await call('operator',args)).isError,true)
  }
  assert.equal((await call('operator',{},'crew_board_decision')).isError,true)

  const items = Array.from({length:36},(_,i) => ({
    id:'PVTI_'+String(i+1).padStart(2,'0'),number:i+1,repo:'example/repo',state:'OPEN',type:'Issue',
    url:'https://github.com/example/repo/issues/'+(i+1),title:`Issue ${i+1} ${token}`,status:'Open',
    assignees:['owner'],evidenceDigest:'fixture',lastActivityAt:first,updatedAt:first,ticket:'ETP-'+(i+1),
    body:'Provider-only secret prompt',prs:[],
  }))
  const reportOne = await refreshBoardReport({workspace,state,now:Date.parse(first),fetchItems:async () => items})
  const firstPage = await result('readonly',{changesOnly:true})
  assert.equal(firstPage.revision,reportOne.revision)
  assert.equal(firstPage.counts.total,36)
  assert.equal(firstPage.changes.added,36)
  assert.equal(firstPage.totalRows,36)
  assert.equal(firstPage.items.length,10)
  assert.equal(firstPage.items[0].change,'added')
  assert.equal(JSON.stringify(firstPage).includes(token),false)
  assert.equal(JSON.stringify(firstPage).includes('Provider-only secret prompt'),false)
  assert.equal(Object.hasOwn(firstPage,'markdown'),false)
  assert.equal((await call('operator',{refresh:true,cursor:firstPage.nextCursor})).isError,true)
  const ids = firstPage.items.map(item => item.id)
  let cursor = firstPage.nextCursor
  while (cursor) {
    const page = await result('operator',{cursor})
    ids.push(...page.items.map(item => item.id))
    cursor = page.nextCursor
  }
  assert.deepEqual(ids,items.map(item => item.id))
  await refreshBoardReport({workspace,state,now:Date.parse(second),fetchItems:async () => items.slice(1)})
  const stale = await call('operator',{cursor:firstPage.nextCursor})
  assert.equal(stale.isError,true)
  assert.match(stale.content[0].text,/snapshot changed/)
  const changes = await result('operator',{changesOnly:true})
  assert.deepEqual(changes.items,[{id:items[0].id,change:'removed'}])
  const relative = await result('operator',{changesOnly:true,sinceRevision:reportOne.revision})
  assert.equal(relative.comparison,'revision')
  assert.deepEqual(relative.items,changes.items)
  const fallback = await result('operator',{changesOnly:true,sinceRevision:'b'.repeat(64)})
  assert.equal(fallback.comparison,'baseline-unavailable')
  assert.equal(fallback.totalRows,35)
  assert.equal(fallback.items.length,10)
  assert.equal((await call('operator',{cursor:fallback.nextCursor,sinceRevision:reportOne.revision})).isError,true)
  await refreshBoardReport({workspace,state,now:Date.parse(second)+60_000,fetchItems:async () => items.slice(1)})
  const fallbackNext = await result('operator',{cursor:fallback.nextCursor})
  assert.equal(fallbackNext.comparison,'baseline-unavailable')
  assert.notEqual(fallbackNext.checkedAt,fallback.checkedAt)
  assert.equal(fallbackNext.items[0].id,items[11].id)
})

test('reviewOnly preserves aggregate counts and scopes each page to ambiguous and removed rows', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-board-mcp-review-')))
  const state = join(workspace,'.crew')
  t.after(() => rm(workspace,{recursive:true,force:true}))
  await mkdir(state)
  const now = Date.parse('2026-12-20T12:00:00Z')
  await writeFile(join(state,'board-monitor.json'),JSON.stringify({...config,goal:{openStatuses:['Assess','Waiting']},rules:{
    staleAfterDays:14,deliveryBranches:['develop'],decisionStatuses:['Assess']
  }}))
  const handle = createHandler({workspace,state})
  const call = async args => (await handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})).result
  const read = async args => {
    const result = await call(args)
    assert.equal(result.isError,undefined,result.content[0].text)
    return JSON.parse(result.content[0].text)
  }

  const row = (id,overrides = {}) => ({
    id,title:id,type:'Issue',state:'OPEN',status:'Assess',repo:'example/repo',assignees:['owner'],
    lastActivityAt:'2026-12-19T12:00:00Z',prs:[],...overrides,
  })
  const merged = {repo:'example/repo',number:1,url:'https://github.com/example/repo/pull/1',
    state:'MERGED',mergedAt:second,head:'a'.repeat(40),base:'develop',checks:'SUCCESS',linkVerified:true}
  const rows = [
    row('a_done',{prs:[merged]}),row('b_stale',{lastActivityAt:first}),
    row('c_pipeline',{status:'Waiting',prs:[{...merged,state:'OPEN',mergedAt:null,linkVerified:false}]}),
    ...Array.from({length:11},(_,i) => row('owner_'+i)),
  ]
  const firstReport = await refreshBoardReport({workspace,state,now,fetchItems:async () => [...rows,row('removed')]})
  await refreshBoardReport({workspace,state,now,fetchItems:async () => rows})
  const custom = await read({reviewOnly:true})
  assert.deepEqual(custom.deterministic,{done:1,stale:1})
  assert.equal(custom.counts.pending,13)
  assert.equal(custom.assignee,'owner')
  assert.deepEqual(custom.goal.openStatuses,['Assess','Waiting'])
  assert.equal(custom.totalRows,13)
  assert.deepEqual(custom.items.map(item => item.recommendation.category),['PIPELINE',...Array(9).fill('OWNER')])
  const pipeline = custom.items[0]
  assert.equal(pipeline.open,true)
  assert.equal(pipeline.decisionEligible,false)
  assert.equal(pipeline.prs[0].linkVerified,false)
  assert.equal((await call({cursor:custom.nextCursor,reviewOnly:false})).isError,true)
  const next = await read({cursor:custom.nextCursor})
  assert.deepEqual(next.items.at(-1),{id:'removed',change:'removed'})
  assert.ok(next.items.slice(0,-1).every(item => item.recommendation.category === 'OWNER' && item.decisionEligible))

  const full = await read({})
  assert.equal(full.totalRows,15)
  assert.deepEqual(full.items.slice(0,2).map(item => item.recommendation.category), ['DONE','STALE'])
  assert.equal(full.items[0].prs[0].linkVerified,true)
  const changes = await read({reviewOnly:true,changesOnly:true,sinceRevision:firstReport.revision})
  assert.deepEqual(changes.items,[{id:'removed',change:'removed'}])
  assert.deepEqual(changes.deterministic,{done:1,stale:1})
})
