import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {boardScheduleGate, decideBoardItems, readBoardMetadata, readBoardReport, readBoardReviewAgent, refreshBoardReport, submitBoardReview} from './board-operations.mjs'

const at = '2026-12-21T12:00:00.000Z'
const next = '2026-12-21T13:00:00.000Z'
const expiresAt = '2026-12-22T12:00:00.000Z'
const repo = 'example/project'
const link = `https://github.com/${repo}`
const card = (number, patch = {}) => ({
  id:'PVTI_' + number, number, repo, state:'OPEN', type:'Issue', status:'Review', title:`Issue ${number}`,
  url:`${link}/issues/${number}`, lastActivityAt:'2026-12-20T07:00:00Z', assignees:['member'], prs:[], ...patch,
})
const pull = {repo, number:99, url:`${link}/pull/99`, state:'OPEN', head:'a'.repeat(40), base:'main',
  baseOid:'b'.repeat(40), baseVerified:true, checks:'FAILURE', linkVerified:true, updatedAt:at}
const config = {owner:'example', number:2, assignee:'member',
  rules:{owner:'configured-owner', deliveryBranches:['main'], decisionStatuses:['Review']}}
const observation = {kind:'datadog', itemId:'PVTI_6', repo, at, url:'https://app.datadoghq.com/logs?query=example',
  scope:'Production incident', windowStart:'2026-12-07T12:00:00Z', windowEnd:at, occurrences:1, expiresAt}
const contextFor = (revision, sinceRevision, agent = 'board-pm') => ({sessionId:randomUUID(), jobId:randomUUID(), agent, revision, sinceRevision})
const payloadFor = (revision, patch = {}) => ({revision, summary:'PM board review', changes:[], decisions:[], unverified:[], ...patch})

async function setup(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'crew-board-review-'))
  t.after(() => rm(workspace, {recursive:true, force:true}))
  const state = join(workspace, '.crew')
  const paths = {workspace, state}
  const configPath = join(state, 'board-monitor.json')
  const recordPath = join(state, 'scheduler/board-monitor/review.json')
  const snapshotPath = join(state, 'scheduler/board-monitor/snapshot.json')
  const decisionsPath = join(state, 'board-state.md')
  await mkdir(join(state, 'agents'), {recursive:true, mode:0o700})
  await writeFile(configPath, JSON.stringify(config), {mode:0o600})
  await writeFile(decisionsPath, '# Owner notes\n')
  const quiet = {...observation, itemId:'PVTI_7', occurrences:0}
  await writeFile(join(state, 'board-evidence.json'), JSON.stringify({version:1, observations:[observation, quiet]}), {mode:0o600})
  assert.equal(await readBoardReviewAgent(paths), null)
  await writeFile(join(state, 'agents', 'board-pm.md'), '# Board PM\n')
  await writeFile(join(state, 'agents', 'developer.md'), '# Developer\n')
  assert.equal(await readBoardReviewAgent(paths), 'board-pm')
  const previous = await refreshBoardReport({...paths, now:at, fetchItems:async () => [card(1), card(2), card(3)]})
  const cards = [
    card(1, {prs:[pull], title:'Issue 1 token=example-private-value'}),
    card(2), card(4, {prs:[{...pull, state:'MERGED', checks:'SUCCESS', mergeable:'UNKNOWN', mergedAt:at}]}),
    card(5, {status:'Out of decision scope'}), card(6), card(7),
  ]
  const current = await refreshBoardReport({...paths, now:at, fetchItems:async () => cards})
  return {paths, configPath, recordPath, snapshotPath, decisionsPath, previous, current, cards}
}

test('a scoped PM review is stored privately and uses canonical facts without changing approvals or board evidence', async t => {
  const {paths, recordPath, snapshotPath, decisionsPath, previous, current} = await setup(t)
  const context = contextFor(current.revision, previous.revision)
  const beforeState = await readFile(decisionsPath, 'utf8')
  const beforeBoard = await readFile(snapshotPath, 'utf8')
  const args = payloadFor(current.revision, {
    summary:'Please review. token=fixture-private-value',
    changes:[{id:'PVTI_1', reason:'The current PR needs attention.'}, {id:'PVTI_3', reason:'Removed from the monitored set.'}],
    decisions:[{id:'PVTI_1', reason:'Investigate the CI failure.'}, {id:'PVTI_6', reason:'Confirm scope.'}],
    unverified:['Datadog source auth token=other-private-value'],
  })
  const review = await submitBoardReview({...paths, context, args, now:next})
  assert.deepEqual(review.counts, current.counts)
  assert.equal(review.checkedAt, current.checkedAt)
  assert.equal(review.submittedAt, next)
  assert.equal(review.expiresAt, expiresAt)
  assert.equal(review.comparison, 'revision')
  assert.equal(review.sinceRevision, previous.revision)
  assert.deepEqual(review.changes.map(row => [row.id, row.change]), [['PVTI_1','changed'], ['PVTI_3','removed']])
  assert.equal(review.changes[1].title, null)
  assert.equal(review.decisions[0].category, 'PIPELINE')
  assert.equal(review.decisions[0].owner, 'member')
  assert.equal(review.decisions[0].next, current.items[0].recommendation.action)
  assert.equal(review.decisions[0].evidence.find(row => row.kind === 'pr').baseVerified, true)
  assert.equal(review.decisions[1].owner, 'configured-owner')
  assert.equal(review.decisions[1].evidence.find(row => row.kind === 'datadog').url, observation.url)
  assert.match(review.summary, /\[oculto\]/)
  const stored = await readFile(recordPath, 'utf8')
  assert.doesNotMatch(stored, /(?:example|fixture|other)-private-value/)
  assert.equal((await stat(recordPath)).mode & 0o777, 0o600)
  assert.equal(await readFile(decisionsPath, 'utf8'), beforeState)
  assert.equal(await readFile(snapshotPath, 'utf8'), beforeBoard)
  const report = await readBoardReport({...paths, now:next})
  assert.deepEqual(report.review, review)
  assert.deepEqual(report.pending, current.pending)
  assert.equal(report.markdown, current.markdown)
  assert.deepEqual(await readBoardMetadata({...paths, now:next}), {
    enabled:true, revision:current.revision, checkedAt:at, reviewAt:next,
  })
  assert.deepEqual(await submitBoardReview({...paths, context, args, now:next}), review)
  assert.equal(await readFile(recordPath, 'utf8'), stored)
})

test('review validation enforces role, revision, exact shape and eligible comparison IDs', async t => {
  const {paths, recordPath, previous, current, cards} = await setup(t)
  const context = contextFor(current.revision, previous.revision)
  const post = (patch, trusted = context) =>
    submitBoardReview({...paths, context:trusted, args:payloadFor(current.revision, patch), now:next})
  await assert.rejects(post({}, {...context, agent:'developer'}), {statusCode:403})
  await assert.rejects(post({}, {...context, jobId:'unverified'}), {statusCode:403})
  await assert.rejects(post({revision:previous.revision}), {statusCode:409})
  await assert.rejects(post({}, {...context, revision:previous.revision}), {statusCode:409})
  await assert.rejects(post({authorization:'approve'}), {statusCode:400})
  await assert.rejects(post({changes:[{id:'PVTI_1', reason:'A', owner:'someone'}]}), {statusCode:400})
  await assert.rejects(post({changes:[{id:'PVTI_other', reason:'A'}]}), {statusCode:400})
  await assert.rejects(post({changes:[{id:'PVTI_2', reason:'Unchanged'}]}), {statusCode:400})
  await assert.rejects(post({changes:[{id:'PVTI_4', reason:'Delivery already classified'}]}), {statusCode:400})
  await assert.rejects(post({changes:[{id:'PVTI_7', reason:'Zero recurrence already classified'}]}), {statusCode:400})
  for (const [id, reason] of [['PVTI_2','Unchanged'], ['PVTI_3','Removed'], ['PVTI_4','Deterministic'], ['PVTI_5','Out of scope'],
    ['PVTI_7','Deterministic zero recurrence']]) {
    await assert.rejects(post({decisions:[{id, reason}]}), {statusCode:400})
  }
  await assert.rejects(post({decisions:[{id:'PVTI_1', reason:'A'}, {id:'PVTI_1', reason:'B'}]}), {statusCode:400})
  await assert.rejects(readFile(recordPath, 'utf8'), {code:'ENOENT'})
  await decideBoardItems({...paths, now:next, fetchItems:async () => cards, human:true,
    revision:current.revision, ids:['PVTI_1'], decision:'approve'})
  await assert.rejects(post({decisions:[{id:'PVTI_1', reason:'Already reviewed'}]}), {statusCode:400})
  const full = await post({changes:[{id:'PVTI_2', reason:'First inventory'}]}, {...context, sinceRevision:null})
  assert.equal(full.comparison, 'initial-inventory')
  assert.equal(full.changes[0].change, 'inventory')
})

test('review replacement preserves replay receipts and expires on changed evidence, role or referenced observation', async t => {
  const {paths, configPath, previous, current, cards} = await setup(t)
  const context = contextFor(current.revision, previous.revision)
  const args = payloadFor(current.revision, {decisions:[{id:'PVTI_6', reason:'Needs owner review'}]})
  const opts = {...paths, context, args, now:next}
  const first = await submitBoardReview(opts)
  assert.equal((await readBoardReport({...paths, now:expiresAt})).review, null)
  assert.equal((await readBoardMetadata({...paths, now:expiresAt})).reviewAt, null)
  await assert.rejects(submitBoardReview({...opts, now:expiresAt}), {statusCode:409})
  await assert.rejects(submitBoardReview({...opts, args:{...args, summary:'Different'}}), {statusCode:409})
  const updatedAt = '2026-12-21T13:10:00Z'
  const second = await submitBoardReview({...opts, context:contextFor(current.revision, previous.revision), now:updatedAt})
  assert.notEqual(second.jobId, first.jobId)
  assert.equal((await readBoardMetadata({...paths, now:updatedAt})).reviewAt, second.submittedAt)
  await assert.rejects(submitBoardReview(opts), {statusCode:409})
  await writeFile(configPath, JSON.stringify({...config, reviewAgent:'developer'}))
  assert.equal(await readBoardReviewAgent(paths), 'developer')
  assert.equal((await readBoardMetadata({...paths, now:next})).revision, current.revision)
  assert.equal((await readBoardReport({...paths, now:next})).review, null)
  await assert.rejects(submitBoardReview(opts), {statusCode:403})
  const post = {...opts, context:contextFor(current.revision, previous.revision, 'developer')}
  await submitBoardReview(post)
  cards[0].prs[0].checks = 'SUCCESS'
  const changed = await refreshBoardReport({...paths, now:next, fetchItems:async () => cards})
  assert.notEqual(changed.revision, current.revision)
  assert.equal(changed.review, null)
  await assert.rejects(submitBoardReview(post), {statusCode:409})
})

test('later human confirmation removes a PM proposal from live reads and replays without changing the artifact', async t => {
  const {paths, recordPath, previous, current, cards} = await setup(t)
  const context = contextFor(current.revision, previous.revision)
  const opts = {...paths, context, args:payloadFor(current.revision, {decisions:[{id:'PVTI_1', reason:'Review failure'}]}), now:next}
  const review = await submitBoardReview(opts)
  assert.equal(review.decisions.length, 1)
  const saved = await readFile(recordPath, 'utf8')
  const after = await decideBoardItems({...paths, now:next, fetchItems:async () => cards, human:true,
    revision:current.revision, ids:['PVTI_1'], decision:'approve'})
  assert.deepEqual(after.review.decisions, [])
  assert.deepEqual((await readBoardReport({...paths, now:next})).review.decisions, [])
  assert.deepEqual((await submitBoardReview(opts)).decisions, [])
  assert.equal(await readFile(recordPath, 'utf8'), saved)
})

test('the scheduler gate pins the PM role from the configuration used for that refresh', async t => {
  const {paths, configPath, current, cards} = await setup(t)
  const pin = await boardScheduleGate({...paths, now:next, fetchItems:async ({config:used}) => {
    assert.equal(used.reviewAgent, 'board-pm')
    await writeFile(configPath, JSON.stringify({...config, reviewAgent:'developer'}))
    return cards
  }})
  assert.deepEqual(pin, {changed:true, revision:current.revision, reviewAgent:'board-pm'})
  assert.equal(await readBoardReviewAgent(paths), 'developer')
  const following = await boardScheduleGate({...paths, now:next, previousRevision:pin.revision, fetchItems:async () => cards})
  assert.deepEqual(following, {changed:false, revision:pin.revision, reviewAgent:'developer'})
  const report = await readBoardReport({...paths, now:next})
  assert.equal(Object.hasOwn(report, 'reviewAgent'), false)
  assert.equal(Object.hasOwn(await readBoardMetadata({...paths, now:next}), 'reviewAgent'), false)
})
