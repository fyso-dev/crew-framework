import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {boardScheduleGate, decideBoardItems, readBoardMetadata, readBoardReport, refreshBoardReport} from './board-operations.mjs'

const clock = '2026-12-21T12:00:00.000Z'
const later = '2026-12-21T13:00:00.000Z'
const expired = '2026-12-22T12:00:00.000Z'
const repo = 'example-org/example-repo'
const config = {
  owner:'example-org', number:41, assignee:'example-user', statusField:'Status', ticketField:'Tarea', ticketPrefix:'EX',
  goal:{openStatuses:['Completado'], baseline:20, target:8, dueDate:'2027-01-31'},
  rules:{deliveryBranches:['develop'], runStatuses:['Completado'], owner:'project-owner', boardStateFormat:'etendo'},
}
const item = (number, patch = {}) => ({
  id:'PVTI_' + number, number, repo, type:'Issue', state:'OPEN', status:'Completado', title:'Issue ' + number,
  url:`https://github.com/${repo}/issues/${number}`, assignees:['example-user'],
  updatedAt:'2026-12-20T10:00:00Z', lastActivityAt:'2026-12-06T10:00:00Z', prs:[], ...patch,
})
const pull = (patch = {}) => ({
  repo, number:31, url:`https://github.com/${repo}/pull/31`, state:'MERGED',
  head:'a'.repeat(40), base:'develop', checks:'SUCCESS', mergeable:'UNKNOWN', reviewDecision:'APPROVED',
  mergedAt:'2026-12-20T09:00:00Z', updatedAt:'2026-12-20T10:00:00Z', draft:false, linkVerified:true, ...patch,
})
const query = (number, patch = {}) => ({
  kind:'datadog', repo, itemId:'PVTI_' + number, at:'2026-12-21T12:00:00Z',
  url:'https://app.datadoghq.com/logs?query=example', scope:'production example-repo incident',
  windowStart:'2026-12-07T12:00:00Z', windowEnd:'2026-12-21T12:00:00Z', occurrences:0, expiresAt:expired, ...patch,
})

async function setup(t, active = config) {
  const workspace = await mkdtemp(join(tmpdir(), 'crew-board-'))
  const state = join(workspace, '.crew')
  await mkdir(state, {mode:0o700})
  const target = join(state, 'board-state.md')
  const evidence = join(state, 'board-evidence.json')
  const settings = join(state, 'board-monitor.json')
  const writeJson = (file, value) => writeFile(file, JSON.stringify(value), {mode:0o600})
  if (active) await writeJson(settings, active)
  t.after(() => rm(workspace, {recursive:true, force:true}))
  return {paths:{workspace, state}, target, evidence, settings, writeJson}
}

test('board monitoring is opt-in and cannot read another project state', async t => {
  const {paths} = await setup(t, null)
  const fetchItems = async () => assert.fail('disabled board should not read GitHub')
  const report = await readBoardReport(paths)
  assert.equal(report.enabled, false)
  assert.deepEqual(report.audit, [])
  assert.deepEqual(await readBoardMetadata(paths), {enabled:false, revision:null, checkedAt:null, reviewAt:null})
  assert.deepEqual(await boardScheduleGate({...paths, fetchItems}), {changed:false, revision:null, reviewAgent:null})
  assert.equal(existsSync(join(paths.state, 'scheduler')), false)
  await assert.rejects(readBoardReport({...paths, state:tmpdir()}), {statusCode:400})
})

test('goal counts, traceability and delivery evidence follow distinct policies', async t => {
  const {paths, evidence, target, writeJson} = await setup(t)
  await writeJson(evidence, {version:1, observations:[
    query(5), query(6, {at:'2026-12-21T11:59:00Z', windowEnd:'2026-12-21T11:59:00Z', expiresAt:'2026-12-22T11:59:00Z',
      windowStart:'2026-12-07T11:59:00Z'}), query(6, {occurrences:undefined, outcome:'failed'}),
    query(7, {windowStart:'2026-12-08T12:00:00Z'}),
    {kind:'dagu', repo, itemId:'PVTI_1', at:'2026-12-20T09:00:00Z', expiresAt:expired,
      url:'https://dagu.example.com/dags/example', outcome:'succeeded'},
  ]})
  const cards = [
    item(1), item(2, {ticket:'EX-2'}), item(3, {prs:[pull()]}),
    item(4, {prs:[pull(), pull({number:32, state:'OPEN', checks:'FAILURE', mergeable:'CONFLICTING'})]}),
    item(5), item(6), item(7), item(8, {status:'Requiere humano'}),
    item(9, {prs:[pull({base:'feature/old'})]}),
  ]
  const fetchItems = async () => cards
  const report = await refreshBoardReport({...paths, fetchItems, now:clock})
  assert.equal(report.assignee, config.assignee)
  assert.deepEqual(report.counts, {total:9, open:8, unresolved:7, unevidenced:5, traceable:1, delivered:1, pending:9})
  assert.equal(report.goal.openCount, 8)
  assert.equal(report.goal.unresolvedCount, 7)
  assert.deepEqual(report.pending, cards.map(card => card.id))
  assert.deepEqual(report.items.map(row => row.recommendation.category), [
    'OWNER', 'OWNER', 'DONE', 'PIPELINE', 'STALE', 'OWNER', 'OWNER', 'OWNER', 'OWNER',
  ])
  assert.equal(report.items[1].evidence.find(row => row.kind === 'ticket').at, clock)
  assert.equal(report.items[4].evidence.find(row => row.kind === 'datadog').at, clock)
  assert.match(report.markdown, /Verified delivery 1/)
  assert.equal(existsSync(target), false)
  assert.equal((await stat(join(paths.state, 'scheduler/board-monitor/snapshot.json'))).mode & 0o777, 0o600)
  const fresh = await refreshBoardReport({...paths, fetchItems, now:later})
  assert.equal(fresh.revision, report.revision)
  assert.equal(fresh.items[1].evidence.find(row => row.kind === 'ticket').at, clock)
  assert.deepEqual(fresh.changes.changed, [])
})

test('a merged PR verifies delivery only when its board item relationship is verified', async t => {
  const {paths} = await setup(t)
  const cards = [
    item(1, {prs:[pull({linkVerified:false})]}),
    item(2, {prs:[pull({linkVerified:undefined})]}),
    item(3, {prs:[pull({linkVerified:false, state:'OPEN', checks:'FAILURE', mergedAt:null})]}),
  ]
  const opts = {...paths, fetchItems:async () => cards, now:clock}
  const first = await refreshBoardReport(opts)
  assert.equal(first.counts.delivered, 0)
  assert.equal(first.counts.unevidenced, 3)
  assert.deepEqual(first.items.map(row => row.recommendation.category), ['OWNER', 'OWNER', 'PIPELINE'])
  assert.ok(first.items.every(row => row.evidence.find(evidence => evidence.kind === 'pr').linkVerified === false))
  cards[0].prs[0].linkVerified = true
  const second = await refreshBoardReport(opts)
  assert.notEqual(second.revision, first.revision)
  assert.deepEqual(second.changes.changed, ['PVTI_1'])
  assert.equal(second.counts.delivered, 1)
})

test('cleanup audit proposes eligible open issues and uses verified relationships as hints', async t => {
  const {paths, target} = await setup(t, {...config, rules:{...config.rules,
    decisionStatuses:['Completado', 'Requiere humano'], staleAfterDays:30}})
  const cards = [
    item(1, {prs:[pull()]}),
    item(2, {status:'Requiere humano', ticket:'EX-54', prs:[pull({number:32, url:`https://github.com/${repo}/pull/32`,
      state:'OPEN', checks:'FAILURE', mergedAt:null})]}),
    item(3, {ticket:'EX-54'}),
    item(4, {status:'En espera', prs:[pull()]}),
    item(5),
    item(6, {lastActivityAt:'2026-10-06T10:00:00Z'}),
    item(7, {prs:[pull({linkVerified:false})]}),
    item(8, {prs:[pull({number:33, url:`https://github.com/${repo}/pull/33`, state:'CLOSED', mergedAt:null})]}),
    item(9, {state:'CLOSED', ticket:'EX-54'}),
    item(10, {type:'PullRequest', ticket:'EX-54'}),
  ]
  const opts = {...paths, fetchItems:async () => cards, now:clock}
  const report = await refreshBoardReport(opts)
  const proposals = Object.fromEntries(report.audit.map(row => [row.id, row]))
  assert.deepEqual(Object.fromEntries(report.audit.map(row => [row.id, row.kind])), {
    PVTI_1:'delivery', PVTI_2:'pipeline', PVTI_3:'pipeline', PVTI_5:'needs-ticket', PVTI_6:'stale', PVTI_7:'owner', PVTI_8:'owner',
  })
  const ref = number => ({repo, number, url:`https://github.com/${repo}/issues/${number}`})
  assert.deepEqual(proposals.PVTI_1.related, [ref(4)])
  assert.deepEqual(proposals.PVTI_2.related, [ref(3)])
  assert.deepEqual(proposals.PVTI_7.related, [])
  assert.match(proposals.PVTI_2.action, /checks fallidos/)
  assert.equal(proposals.PVTI_1.owner, 'project-owner')
  assert.equal(report.items.find(row => row.id === 'PVTI_5').recommendation.category, 'OWNER')
  assert.match(report.markdown, /## Propuestas de limpieza/)
  assert.match(report.markdown, /Fecha de evidencia/)
  assert.match(report.markdown, /2026-12-20T09:00:00\.000Z/)
  assert.equal(existsSync(target), false)
  assert.deepEqual((await readBoardReport(paths)).audit, report.audit)

  const decided = await decideBoardItems({...opts, revision:report.revision, ids:['PVTI_1'], decision:'reject', human:true})
  assert.ok(!decided.audit.some(row => row.id === 'PVTI_1'))
  assert.equal(decided.items.find(row => row.id === 'PVTI_1').decision.decision, 'reject')
})

test('moving a shared base tip changes pending PR evidence without reopening merged delivery decisions', async t => {
  const {paths} = await setup(t)
  const cards = [item(1, {prs:[pull({baseOid:'b'.repeat(40), baseVerified:true})]}),
    item(2, {prs:[pull({baseOid:'b'.repeat(40), baseVerified:true, state:'OPEN', mergedAt:null})]})]
  const opts = {...paths, fetchItems:async () => cards, now:clock}
  const first = await refreshBoardReport(opts)
  assert.equal(first.items[0].delivered, true)
  await decideBoardItems({...opts, revision:first.revision, ids:['PVTI_1'], decision:'approve', human:true})
  cards.forEach(card => { card.prs[0].baseOid = 'c'.repeat(40) })
  const advanced = await refreshBoardReport(opts)
  assert.deepEqual(advanced.changes.changed, ['PVTI_2'])
  assert.equal(advanced.items[0].prs[0].baseOid, 'c'.repeat(40))
  assert.equal(advanced.items[0].decision.decision, 'approve')
})

test('configured inactivity is only a stale recommendation and defers to contradictory Datadog', async t => {
  const {paths, settings, evidence, writeJson} = await setup(t, {...config, rules:{...config.rules, staleAfterDays:7}})
  await writeJson(evidence, {version:1, observations:[
    query(2, {occurrences:1, at:'2026-12-21T11:59:00Z', windowEnd:'2026-12-21T11:59:00Z', expiresAt:'2026-12-22T11:59:00Z'}),
    query(2, {windowStart:'2026-12-20T12:00:00Z'}),
    query(3), query(4, {outcome:'failed', occurrences:undefined}),
    query(8), query(8, {occurrences:1, at:'2026-12-21T11:59:00Z', windowEnd:'2026-12-21T11:59:00Z', expiresAt:'2026-12-22T11:59:00Z'}),
  ]})
  const cards = [
    item(1), item(2), item(3), item(4), item(5, {lastActivityAt:null}),
    item(6, {lastActivityAt:'2026-12-14T12:00:00Z'}),
    item(7, {prs:[pull({linkVerified:false})]}), item(8),
  ]
  const opts = {...paths, fetchItems:async () => cards, now:clock}
  const report = await refreshBoardReport(opts)
  assert.deepEqual(report.items.map(row => row.recommendation.category), ['STALE', 'OWNER', 'STALE', 'OWNER', 'OWNER', 'OWNER', 'OWNER', 'OWNER'])
  assert.equal(report.items[0].recommendation.reason, 'inactivity')
  assert.equal(report.items[0].unevidenced, true)
  assert.equal(report.items[0].delivered, false)
  assert.equal(report.items[2].recommendation.reason, 'datadog')
  assert.equal(report.items[2].unevidenced, false)
  await writeJson(settings, {...config, rules:{...config.rules, staleAfterDays:0}})
  await assert.rejects(refreshBoardReport(opts), /rules.staleAfterDays/)
})

test('a detected substantive edit invalidates earlier Datadog proof until a new window covers the edit', async t => {
  const {paths, evidence, writeJson} = await setup(t)
  await writeJson(evidence, {version:1, observations:[query(1), query(2)]})
  const cards = [item(1, {evidenceDigest:'old'}), item(2, {evidenceDigest:'old'})]
  const opts = {...paths, fetchItems:async () => cards, now:clock}
  const first = await refreshBoardReport(opts)
  assert.ok(first.items.every(row => row.recommendation.category === 'STALE'))
  cards[0].updatedAt = later
  const mirror = await refreshBoardReport({...opts, now:later})
  assert.equal(mirror.revision, first.revision)
  assert.equal(mirror.items[0].detectedActivityAt, null)
  cards[0].evidenceDigest = 'substantive'
  cards[1].title = 'A substantive title edit'
  const edited = await refreshBoardReport({...opts, now:later})
  assert.deepEqual(edited.changes.changed, ['PVTI_1', 'PVTI_2'])
  assert.ok(edited.items.every(row => row.recommendation.category === 'OWNER' && row.detectedActivityAt === later))
  assert.ok(edited.items.every(row => row.evidence.some(evidence =>
    evidence.label === 'Substantive board edit observed' && evidence.at === later)))
  const unchanged = await refreshBoardReport({...opts, now:'2026-12-21T14:00:00Z'})
  assert.equal(unchanged.revision, edited.revision)
  assert.ok(unchanged.items.every(row => row.detectedActivityAt === later))
  await writeJson(evidence, {version:1, observations:[query(1, {at:later, windowEnd:later})]})
  const fresh = await refreshBoardReport({...opts, now:'2026-12-21T14:00:00Z'})
  assert.deepEqual(fresh.items.map(row => row.recommendation.category), ['STALE', 'OWNER'])
})

test('the schedule observes content changes, evidence expiry and removals, and preserves last good evidence on fetch failure', async t => {
  const {paths, target, writeJson, evidence} = await setup(t)
  await writeJson(evidence, {version:1, observations:[query(2)]})
  const cards = [item(1, {prs:[pull({state:'OPEN', mergedAt:null, checks:'PENDING'})]}), item(2)]
  const fetchItems = async () => cards.toReversed()
  const gate = (previousRevision, now = later) => boardScheduleGate({...paths, fetchItems, previousRevision, now})
  const first = await gate(undefined, clock)
  assert.equal(first.changed, true)
  cards[0].updatedAt = later
  cards[0].prs[0].updatedAt = later
  assert.deepEqual(await gate(first.revision), {changed:false, revision:first.revision, reviewAgent:null})
  cards[0].prs[0].head = 'b'.repeat(40)
  const head = await gate(first.revision)
  assert.equal(head.changed, true)
  assert.deepEqual((await readBoardReport(paths)).changes.changed, ['PVTI_1'])
  cards[0].prs[0].checks = 'SUCCESS'
  const checks = await gate(head.revision)
  assert.equal(checks.changed, true)
  cards[0].lastActivityAt = later
  const activity = await gate(checks.revision)
  assert.equal(activity.changed, true)
  const expiry = await gate(activity.revision, expired)
  assert.equal(expiry.changed, true)
  assert.deepEqual((await readBoardReport(paths)).changes.changed, ['PVTI_2'])
  cards.pop()
  const absence = await gate(expiry.revision, expired)
  assert.equal(absence.changed, true)
  assert.deepEqual((await readBoardReport(paths)).changes.removed, ['PVTI_2'])
  await assert.rejects(boardScheduleGate({...paths, now:expired, fetchItems:async () => { throw Error('offline') }}), /offline/)
  assert.equal((await readBoardMetadata(paths)).revision, absence.revision)
  assert.equal(existsSync(target), false)
})

test('comparison spans manual refreshes and a failed dispatch retry from its last successful revision', async t => {
  const {paths, settings, writeJson} = await setup(t)
  let cards = [item(1, {prs:[pull()]}), item(2), item(3)]
  const opts = {...paths, fetchItems:async () => cards, now:clock}
  const a = await refreshBoardReport(opts)
  cards = [item(1, {prs:[pull({head:'b'.repeat(40)})]}), item(3), item(4)]
  const b = await refreshBoardReport(opts)
  cards = [cards[0], item(3, {title:'Updated by operator'}), item(4), item(5)]
  const c = await refreshBoardReport({...opts, now:later})
  // Simulate two board gates with no successful launch between them.
  const first = await boardScheduleGate({...opts, previousRevision:a.revision})
  const retry = await boardScheduleGate({...opts, previousRevision:a.revision, now:later})
  assert.deepEqual(first, {changed:true, revision:c.revision, reviewAgent:null})
  assert.deepEqual(retry, first)
  assert.deepEqual((await readBoardReport(paths)).changes,
    {added:[], changed:[], removed:[], unchanged:['PVTI_1', 'PVTI_3', 'PVTI_4', 'PVTI_5']})
  const comparison = await readBoardReport({...paths, sinceRevision:a.revision})
  assert.equal(comparison.comparison, 'revision')
  assert.deepEqual(comparison.changes,
    {added:['PVTI_4', 'PVTI_5'], changed:['PVTI_1', 'PVTI_3'], removed:['PVTI_2'], unchanged:[]})
  assert.deepEqual((await readBoardReport({...paths, sinceRevision:b.revision})).changes,
    {added:['PVTI_5'], changed:['PVTI_3'], removed:[], unchanged:['PVTI_1', 'PVTI_4']})
  assert.deepEqual((await readBoardReport({...paths, sinceRevision:c.revision})).changes,
    {added:[], changed:[], removed:[], unchanged:[]})
  for (const sinceRevision of [null, 'f'.repeat(64)]) {
    const fallback = await readBoardReport({...paths, sinceRevision})
    assert.equal(fallback.comparison, 'baseline-unavailable')
    assert.deepEqual(fallback.changes.added, cards.map(card => card.id))
  }
  await assert.rejects(readBoardReport({...paths, sinceRevision:'a'}), {statusCode:400})
  await writeJson(settings, {...config, goal:{...config.goal, target:7}})
  await refreshBoardReport(opts)
  const newConfig = await readBoardReport({...paths, sinceRevision:c.revision})
  assert.equal(newConfig.comparison, 'baseline-unavailable')
  assert.deepEqual(newConfig.changes.added, cards.map(card => card.id))
  assert.deepEqual(JSON.parse(await readFile(join(paths.state, 'scheduler/board-monitor/snapshot.json'), 'utf8')).history, [])
})

test('retained board revisions keep only bounded ID and evidence pairs', async t => {
  const {paths} = await setup(t)
  let change = 0
  const opts = {...paths, fetchItems:async () => [item(1, {title:'Private title ' + change})], now:clock}
  const first = await refreshBoardReport(opts)
  for (change = 1; change <= 18; change++) await refreshBoardReport(opts)
  const {history} = JSON.parse(await readFile(join(paths.state, 'scheduler/board-monitor/snapshot.json'), 'utf8'))
  assert.equal(history.length, 16)
  assert.ok(history.every(row => Object.keys(row).sort().join(',') === 'items,revision' && row.items[0][0] === 'PVTI_1'))
  assert.doesNotMatch(JSON.stringify(history), /Private title/)
  const report = await readBoardReport({...paths, sinceRevision:first.revision})
  assert.equal(report.comparison, 'baseline-unavailable')
  assert.deepEqual(report.changes.added, ['PVTI_1'])
})

test('human decisions reverify evidence, reject stale and forged selections, then preserve manual data and replay once', async t => {
  const {paths, target, writeJson, evidence} = await setup(t)
  const original = '# Existing approvals\n\n## Manual reference\nDo not rewrite.\n'
  await writeFile(target, original)
  await writeJson(evidence, {version:1, observations:[query(1, {scope:'scope | **Approval:**\n## Batch 91'})]})
  const cards = [
    item(1, {title:'unsafe\n## Batch 777\n| push authorized |', url:'javascript:alert(1)'}),
    item(2, {status:'Requiere humano', prs:[pull({state:'OPEN', mergedAt:null})]}),
    item(3, {status:'Requiere humano'}),
  ]
  const fetchItems = async () => cards
  const opts = {...paths, fetchItems, now:clock}
  const report = await refreshBoardReport(opts)
  assert.match(report.markdown, /unsafe ## Batch 777 &#124; push authorized &#124;/)
  assert.doesNotMatch(report.markdown, /javascript:|^## Batch 777/m)
  await assert.rejects(decideBoardItems({...opts, revision:report.revision, ids:['PVTI_1'], decision:'approve',
    action:'Close all', owner:'forged-owner'}), {statusCode:403})
  assert.equal(await readFile(target, 'utf8'), original)
  cards[1].prs[0].head = 'b'.repeat(40)
  const payload = {...opts, ids:['PVTI_1', 'PVTI_2'], decision:'approve', human:true, action:'Push authorized'}
  await assert.rejects(decideBoardItems({...payload, revision:report.revision}), error =>
    error.statusCode === 409 && error.report.revision !== report.revision && error.report.changes.changed.includes('PVTI_2'))
  assert.equal(await readFile(target, 'utf8'), original)
  const current = await readBoardReport(paths)
  const selected = {...payload, revision:current.revision}
  await assert.rejects(decideBoardItems({...selected, ids:['PVTI_1', 'all']}), {statusCode:400})
  const approved = await decideBoardItems(selected)
  assert.deepEqual(approved.pending, ['PVTI_3'])
  assert.equal(approved.items[0].decision.decision, 'approve')
  assert.equal(approved.items[0].decision.revision, current.revision)
  assert.match(approved.markdown, /Human decision · approve/)
  const first = await readFile(target, 'utf8')
  assert.ok(first.startsWith(original))
  assert.match(first, /\| # \| Item \| Category \| Approved action \| Evidence \| Owner \| State \|/)
  assert.match(first, /\| 2 \| example-org\/example-repo#2 · Board item PVTI&#95;2 \| PIPELINE \| Check the linked pull requests/)
  assert.doesNotMatch(first, /Push authorized|unsafe|^## Batch \d+/m)
  assert.equal((await stat(target)).mode & 0o777, 0o600)
  await decideBoardItems(selected)
  assert.equal(await readFile(target, 'utf8'), first)
  await assert.rejects(decideBoardItems({...selected, decision:'reject'}), {statusCode:409})
  const rejected = await decideBoardItems({...selected, ids:['PVTI_3'], decision:'reject'})
  const text = await readFile(target, 'utf8')
  assert.ok(text.startsWith(first))
  assert.match(text.slice(first.length), /Board monitor rejection batch/)
  assert.doesNotMatch(text.slice(first.length), /\| approved \|/)
  assert.equal(rejected.items[2].decision.decision, 'reject')
  assert.deepEqual(rejected.pending, [])
  cards[1].prs[0].head = 'c'.repeat(40)
  assert.deepEqual((await refreshBoardReport(opts)).pending, ['PVTI_2'])
  cards[1].prs[0].head = 'b'.repeat(40)
  assert.deepEqual((await refreshBoardReport(opts)).pending, ['PVTI_2'])
})

test('concurrent refresh and confirmation serialize without duplicate decisions or overwritten updates', async t => {
  const {paths, target} = await setup(t)
  let releaseRead
  let observeFetch
  const ready = new Promise(resolve => { observeFetch = resolve })
  const held = new Promise(resolve => { releaseRead = resolve })
  let calls = 0
  const fetchItems = async () => {
    if (++calls === 2) {
      observeFetch()
      await held
    }
    return [item(1), item(2)]
  }
  const opts = {...paths, fetchItems, now:clock}
  const report = await refreshBoardReport(opts)
  const base = {...opts, revision:report.revision, decision:'approve', human:true}
  const first = decideBoardItems({...base, ids:['PVTI_1']})
  await ready
  const second = decideBoardItems({...base, ids:['PVTI_2']})
  const refresh = refreshBoardReport({...opts, now:later})
  releaseRead()
  await Promise.all([first, second, refresh])
  assert.deepEqual((await readBoardReport(paths)).pending, [])
  assert.equal((await readFile(target, 'utf8')).match(/<!-- crew-board-decision /g).length, 2)
  assert.equal(calls, 4)
})

test('goal metadata updates preserve unchanged decisions within the same board source and scope', async t => {
  const {paths, settings, writeJson} = await setup(t)
  const opts = {...paths, fetchItems:async () => [item(1)], now:clock}
  const first = await refreshBoardReport(opts)
  const approved = await decideBoardItems({...opts, revision:first.revision, human:true, ids:['PVTI_1'], decision:'approve'})
  assert.deepEqual(approved.pending, [])
  await writeJson(settings, {...config, goal:{...config.goal, baseline:21, target:7, dueDate:'2027-02-01'}})
  const metadata = await refreshBoardReport(opts)
  assert.equal(metadata.goal.target, 7)
  assert.notEqual(metadata.revision, first.revision)
  assert.deepEqual(metadata.pending, [])
  assert.deepEqual(metadata.items[0].decision, approved.items[0].decision)
  await writeJson(settings, {...config, number:79})
  const otherBoard = await refreshBoardReport(opts)
  assert.equal(otherBoard.items[0].decision, null)
  assert.deepEqual(otherBoard.pending, ['PVTI_1'])
})

test('a board refresh lock timeout is a retryable scheduler busy error', async t => {
  const {paths} = await setup(t)
  const {promise:entered, resolve:enter} = Promise.withResolvers()
  const {promise:held, resolve:release} = Promise.withResolvers()
  const first = refreshBoardReport({...paths, now:clock, fetchItems:async () => {
    enter()
    await held
    return [item(1)]
  }})
  await entered
  let time = Date.now()
  const timer = t.mock.method(Date, 'now', () => time += 31_000)
  try {
    await assert.rejects(boardScheduleGate({...paths, fetchItems:async () => assert.fail('lock held')}),
      {code:'busy', statusCode:503})
  } finally {
    timer.mock.restore()
    release()
    await first
  }
})

test('private files reject unsafe links and decision scope can be narrower than monitoring', async t => {
  const narrow = {...config, rules:{...config.rules, decisionStatuses:['Requiere humano']}}
  const {paths, target, evidence, writeJson} = await setup(t, narrow)
  const outside = join(paths.workspace, 'manual.md')
  await writeFile(outside, 'Keep these contents')
  await link(outside, target)
  const opts = {...paths, now:clock, fetchItems:async () => [item(1), item(2, {status:'Requiere humano'})]}
  await assert.rejects(refreshBoardReport(opts), {statusCode:400})
  assert.equal(await readFile(outside, 'utf8'), 'Keep these contents')
  await rm(target)
  await symlink(outside, evidence)
  await assert.rejects(refreshBoardReport(opts), {statusCode:400})
  await rm(evidence)
  await writeJson(evidence, {version:1, observations:[query(1, {scope:''})]})
  await assert.rejects(refreshBoardReport(opts), {statusCode:400})
  await rm(evidence)
  const report = await refreshBoardReport(opts)
  assert.equal(report.counts.open, 1)
  assert.deepEqual(report.pending, ['PVTI_2'])
  await assert.rejects(decideBoardItems({...opts, revision:report.revision, decision:'approve', human:true, ids:['PVTI_1']}), {statusCode:400})
  assert.equal(existsSync(target), false)
})
