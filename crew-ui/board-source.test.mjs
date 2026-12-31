import assert from 'node:assert/strict'
import test from 'node:test'
import {diffBoardItems, fetchBoardItems, fetchDeliveryPullRequest, fetchOpenPullRequests} from './board-source.mjs'

const at = '2026-12-01T12:00:00Z'
const later = '2026-12-02T12:00:00Z'
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const repo = 'example/framework'
const url = number => `https://github.com/${repo}/pull/${number}`
const config = {owner:'example', number:3, assignee:'owner', ticketField:'Tarea', ticketPrefix:'ETP-'}
const workspace = '/example/workspace'
const next = (nodes, endCursor = null) => ({nodes, pageInfo:{hasNextPage:endCursor !== null, endCursor}})
const previous = (nodes, startCursor = null) => ({nodes, pageInfo:{hasPreviousPage:startCursor !== null, startCursor}})
const textValue = text => ({__typename:'ProjectV2ItemFieldTextValue', text})
const statusValue = name => ({__typename:'ProjectV2ItemFieldSingleSelectValue', name})
const linkedValue = (...urls) => ({__typename:'ProjectV2ItemFieldPullRequestValue', pullRequests:next(urls.map(url => ({url})))})

function row(id, overrides = {}, fields = {}) {
  const {type = 'Issue', number = 40, ...content} = overrides
  const issue = type === 'Issue' ? {closedByPullRequestsReferences:next([])} : {}
  return {id, isArchived:false, updatedAt:at, status:statusValue('Completado'), ticket:null, linked:null,
    ...fields, content:{__typename:type, id:`content_${id}`, state:'OPEN', number,
      url:`https://github.com/${repo}/${type === 'Issue' ? 'issues' : 'pull'}/${number}`,
      repository:{nameWithOwner:repo}, title:'ETP-123 Verify release', body:'Issue evidence', createdAt:at,
      comments:previous([]), assignees:next([{login:'owner'}]), ...issue, ...content}}
}

function page(nodes, cursor = null, totalCount = nodes.length) {
  return {data:{repositoryOwner:{login:'example', projectV2:{
    id:'PVT_project', number:3, closed:false, statusDefinition:{__typename:'ProjectV2SingleSelectField'},
    ticketDefinition:{__typename:'ProjectV2Field', dataType:'TEXT'},
    prDefinition:{__typename:'ProjectV2Field', dataType:'LINKED_PULL_REQUESTS'},
    items:{...next(nodes, cursor), totalCount}
  }}}}
}

function pr(number, overrides = {}) {
  return {number, url:url(number), repository:{nameWithOwner:repo}, state:'OPEN', headRefOid:head,
    baseRefName:'develop', baseRefOid:base, baseRef:{target:{oid:base}}, mergeable:'MERGEABLE', reviewDecision:'APPROVED',
    updatedAt:at, mergedAt:null, isDraft:false, mergeCommit:null,
    commits:{nodes:[{commit:{oid:head, committedDate:at, statusCheckRollup:{state:'SUCCESS'}}}]}, ...overrides}
}

function read(pages, options = {}) {
  const calls = []
  return {calls, items:fetchBoardItems({workspace, config:{...config, ...options.config}, ...options.fetch, runGraphql:async request => {
    calls.push(request)
    const {query, variables} = request
    if (query.includes('CrewBoardPage')) return pages[calls.filter(call => call.query.includes('CrewBoardPage')).length - 1]
    if (query.includes('CrewBoardOlderComments')) return options.comments
    const data = {}
    for (let i = 0; Object.hasOwn(variables, 'number' + i); i++) {
      const number = variables['number' + i]
      data['r' + i] = {pullRequest:options.findPr ? options.findPr(number) : pr(number)}
    }
    return {data}
  }})}
}

test('reads filtered pages and batches closing, project and mirror PR references', async () => {
  const mirror = `<!-- board-sync:pr -->
- <${url(9)}>
- [duplicate](${url(10)})
- ` + 'https://elsewhere.test/redirect?url=https://github.com/example/framework/pull/99\n<!-- /board-sync:pr -->'
  const issue = row('PVTI_issue', {
    body:`Main evidence\n${mirror}`,
    closedByPullRequestsReferences:next([{url:url(10)}])
  }, {ticket:textValue('Jira ETP-567'), linked:linkedValue(url(11))})
  const pull = row('PVTI_pr', {type:'PullRequest', number:10})
  const wrongUser = row('PVTI_other', {assignees:next([{login:'another'}])})
  const archived = row('PVTI_archived', {}, {isArchived:true})
  const closed = row('PVTI_closed', {state:'CLOSED'})
  const draft = row('PVTI_draft', {type:'DraftIssue'})
  const onlyMirror = row('PVTI_zmirror', {body:`<!-- board-sync:pr --> ${url(11)} <!-- /board-sync:pr -->`})
  const {items, calls} = read([page([issue, wrongUser, archived], 'next', 7), page([pull, closed, draft, onlyMirror], null, 7)], {
    findPr:number => number === 11 ? pr(11, {state:'MERGED', mergedAt:later, mergeCommit:{oid:base}}) : pr(number)
  })
  const [result, pullItem, mirrorItem] = await items
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(call => call.variables.after), [null, 'next', undefined])
  assert.equal(calls[0].variables.filter, 'is:open assignee:owner')
  assert.equal(calls[0].timeout, 15000)
  assert.ok(calls.every(call => call.workspace === workspace && call.query.trim().startsWith('query ')))
  assert.deepEqual([result.id, result.ticket, result.status, result.type, result.state],
    ['PVTI_issue', 'ETP-567', 'Completado', 'Issue', 'OPEN'])
  assert.deepEqual(result.prs.map(pull => [pull.number,pull.linkVerified]).sort((a, b) => a[0] - b[0]),
    [[9,false],[10,true],[11,true]])
  assert.equal(result.lastActivityAt, '2026-12-02T12:00:00.000Z')
  assert.equal(result.prs.find(pull => pull.number === 11).mergeCommit, base)
  assert.equal(pullItem.ticket, 'ETP-123')
  assert.equal(pullItem.prs[0].checks, 'SUCCESS')
  assert.equal(pullItem.prs[0].linkVerified, true)
  assert.deepEqual(mirrorItem.prs.map(pr => [pr.number,pr.linkVerified]),[[11,false]])
  assert.ok(!Object.hasOwn(result, 'body'))
})

test('closed cards and a status filter are opt-in, and positions follow the board across pages', async () => {
  const pages = () => [page([row('z', {state:'CLOSED'})], 'next', 3),
    page([row('a', {type:'PullRequest', number:10, state:'MERGED'}), row('m')], null, 3)]
  const open = read(pages())
  assert.deepEqual((await open.items).map(item => [item.id, item.position]), [['m', 2]])
  assert.equal(open.calls[0].variables.filter, 'is:open assignee:owner')
  const all = read(pages(), {fetch:{includeClosed:true, statuses:['Requiere humano', 'Completado']}})
  assert.deepEqual((await all.items).map(item => [item.id, item.state, item.position]), [['m', 'OPEN', 2], ['z', 'CLOSED', 0]])
  assert.deepEqual(all.calls.slice(0, 2).map(call => call.variables.filter),
    Array(2).fill('assignee:owner status:"Requiere humano","Completado"'))
  for (const statuses of [['Done" is:open'], ['a\nb'], []])
    await assert.rejects(read(pages(), {fetch:{statuses}}).items, /invalid status names/)
})

test('a single pull request reports its title and whether it comes from a fork', async () => {
  const reference = {repo, number:10, key:repo + '#10'}
  for (const [isCrossRepository, expected] of [[false, false], [true, true], [undefined, true]]) {
    const result = await fetchDeliveryPullRequest({workspace, reference, runGraphql:async ({query}) => {
      assert.match(query, /title isCrossRepository/)
      return {data:{r0:{pullRequest:{...pr(10), headRefName:'feature/ETP-1', title:'ETP-1 Fix', isCrossRepository}}}}
    }})
    assert.deepEqual([result.title, result.headBranch, result.crossRepository], ['ETP-1 Fix', 'feature/ETP-1', expected])
  }
})

test('uses body keys only after field and title, and leaves ambiguous keys unassigned', async () => {
  const first = row('a', {title:'Title', body:'Tracked by ETP-123'}, {ticket:textValue('No key yet')})
  const second = row('b', {title:'ETP-125 and ETP-126', body:'ETP-123'})
  const third = row('c', {title:'Title', body:'<!-- board-sync:jira -->ETP-127<!-- /board-sync:jira -->'})
  const result = await read([page([first, second, third])]).items
  assert.deepEqual(result.map(item => item.ticket), ['ETP-123', null, null])
})

test('falls back to prior substantive discussion behind mirror comments', async () => {
  const mirror = {body:'<!-- jira-mirror -->\n### Seguimiento en Jira: ETP-123', createdAt:at, lastEditedAt:later}
  const issue = row('PVTI_discussion', {comments:previous([mirror], 'older')})
  const {items, calls} = read([page([issue])], {
    comments:{data:{node:{id:issue.content.id, comments:previous([{body:'Test plan verified. Marker example: <!-- jira-mirror -->', createdAt:at}])}}}
  })
  const [result] = await items
  assert.equal(calls[1].variables.before, 'older')
  assert.equal(result.lastActivityAt, '2026-12-01T12:00:00.000Z')
})

test('ignores mirror writes but detects PR head, status, assignees and substantive content', async () => {
  const original = row('a', {closedByPullRequestsReferences:next([{url:url(10)}])})
  const mirror = structuredClone(original)
  mirror.updatedAt = later
  mirror.content.body += '\n<!-- board-sync:status -->2026-12-02T12:00:00Z<!-- /board-sync:status -->'
  mirror.content.comments = previous([{body:'<!-- jira-mirror:status -->Synced<!-- /jira-mirror -->', createdAt:later}])
  const first = await read([page([original])]).items
  const mirrored = await read([page([mirror])], {findPr:number => pr(number, {updatedAt:later})}).items
  assert.deepEqual(diffBoardItems(first, mirrored), {added:[], changed:[], removed:[], unchanged:['a']})

  for (const edits of [
    item => { item.prs[0].head = base },
    item => { item.prs[0].checks = 'FAILURE' },
    item => { item.prs[0].linkVerified = false },
    item => { item.status = 'Review' },
    item => { item.assignees.push('other') },
    item => { item.evidenceDigest = 'different' },
    item => { item.lastActivityAt = later }
  ]) {
    const changed = structuredClone(mirrored)
    edits(changed[0])
    assert.deepEqual(diffBoardItems(first, changed).changed, ['a'])
  }
  assert.deepEqual(diffBoardItems(first, [{...first[0], id:'new'}]),
    {added:['new'], changed:[], removed:['a'], unchanged:[]})
})

test('fails refresh on partial pages, missing PRs and unverifiable head evidence', async () => {
  await assert.rejects(read([page([], 'cursor', 1)]).items, /invalid project page cursor/)
  await assert.rejects(read([page([], null, 1)]).items, /incomplete project item listing/)
  await assert.rejects(read([{...page([]), errors:[{message:'private detail'}]}]).items, /incomplete GraphQL/)
  await assert.rejects(read([{data:{repositoryOwner:{login:'example', projectV2:null}}}]).items, /project unavailable/)
  const issue = row('a', {closedByPullRequestsReferences:next([{url:url(10)}])})
  // Each of these repeats on every refresh, so it names what the owner has to fix or unlink.
  const card = `https://github.com/${repo}/issues/40`
  await assert.rejects(read([page([issue])], {findPr:() => null}).items,
    error => /inaccessible referenced pull request/.test(error.message) &&
      error.message.endsWith(`(pull request ${repo}#10, linked from ${card})`))
  await assert.rejects(read([page([row('b', {closedByPullRequestsReferences:next([null])})])]).items,
    error => error.message.endsWith(`(card ${card})`))
  const refused = page([issue])
  refused.errors = [{path:['repositoryOwner','projectV2','items','nodes',0,'content']}]
  await assert.rejects(read([refused]).items, error => error.message.endsWith(`(card ${card})`))
  await assert.rejects(read([page([issue])], {findPr:number => pr(number, {headRefOid:base})}).items, /missing check evidence/)
  const [unknown] = await read([page([issue])], {
    findPr:number => pr(number, {commits:{nodes:[{commit:{oid:head, committedDate:at, statusCheckRollup:null}}]}})
  }).items
  assert.equal(unknown.prs[0].checks, null)
})

test('rejects malformed settings before invoking GitHub and accepts an empty accessible board', async () => {
  const invalid = read([page([])], {config:{assignee:'who is:closed'}})
  await assert.rejects(invalid.items, /invalid project settings/)
  assert.equal(invalid.calls.length, 0)
  assert.deepEqual(await read([page([])]).items, [])
})

test('explicit ticket and PR field definitions must exist with supported types even on an empty board', async () => {
  for (const [key, value, message] of [
    ['ticketDefinition',null,/ticket field unavailable/],
    ['ticketDefinition',{__typename:'ProjectV2Field',dataType:'NUMBER'},/ticket field unavailable/],
    ['prDefinition',null,/pull request field unavailable/],
    ['prDefinition',{__typename:'ProjectV2Field',dataType:'TEXT'},/pull request field unavailable/],
  ]) {
    const response = page([])
    response.data.repositoryOwner.projectV2[key] = value
    await assert.rejects(read([response],{config:{prField:'Linked pull requests'}}).items,message)
  }
  const valid = read([page([])],{config:{prField:'Linked pull requests'}})
  assert.deepEqual(await valid.items,[])
  assert.equal(valid.calls[0].variables.verifyPrField,true)
  const implicit = page([])
  implicit.data.repositoryOwner.projectV2.prDefinition = null
  assert.deepEqual(await read([implicit]).items,[])
})

test('a moving base branch changes evidence without a new PR head and a deleted base keeps merge evidence', async () => {
  const issue = row('base-change', {}, {linked:linkedValue(url(20))})
  const before = await read([page([issue])]).items
  const nextBase = 'c'.repeat(40)
  const after = await read([page([issue])], {findPr:number => pr(number, {baseRef:{target:{oid:nextBase}}})}).items
  assert.equal(after[0].prs[0].head,before[0].prs[0].head)
  assert.equal(after[0].prs[0].baseOid,nextBase)
  assert.equal(after[0].prs[0].baseVerified,true)
  assert.deepEqual(diffBoardItems(before,after).changed,['base-change'])

  const [merged] = await read([page([issue])], {findPr:number => pr(number, {
    state:'MERGED', mergedAt:later, mergeCommit:{oid:nextBase}, baseRef:null
  })}).items
  assert.equal(merged.prs[0].baseOid,null)
  assert.equal(merged.prs[0].baseVerified,false)
  assert.equal(merged.prs[0].state,'MERGED')
  assert.equal(merged.prs[0].mergeCommit,nextBase)
  const mergedWithBase = await read([page([issue])], {findPr:number => pr(number, {
    state:'MERGED', mergedAt:later, mergeCommit:{oid:nextBase}, baseRef:{target:{oid:base}}
  })}).items
  assert.deepEqual(diffBoardItems([merged],mergedWithBase).unchanged,['base-change'])
})

test('open pull requests are listed across pages, and a listing that is not whole fails', async () => {
  const pull = number => ({number,url:`https://github.com/owner/repo/pull/${number}`,title:'T' + number,headRefName:'h'})
  const page = (nodes, next) => ({data:{repository:{pullRequests:{nodes,
    pageInfo:{hasNextPage:Boolean(next),endCursor:next ?? null}}}}})
  const list = (...answers) => fetchOpenPullRequests({workspace:'/tmp',repo:'owner/repo',
    runGraphql:async ({variables}) => { assert.equal(variables.name,'repo'); return answers.shift() }})
  const pulls = await list(page([pull(1)],'next'),page([pull(2)]))
  assert.deepEqual(pulls.map(item => [item.number,item.title,item.head]),[[1,'T1','h'],[2,'T2','h']])
  for (const [name,...answers] of [['no access',{data:{repository:null}}],
    ['refused field',{data:{repository:null},errors:[{path:['repository']}]}],
    ['hidden entry',page([null])],
    ['lost page',page([pull(1)],'next'),page([],'next')]])
    await assert.rejects(list(...answers),/GitHub board source/,name)
})
