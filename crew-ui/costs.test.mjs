// The cost of each task: the report, the sums the page repeats over a period, the /costs route and the view.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {sessions, writeFixture} from '../tests/fixtures/insights-fixture.mjs'
import {createCostsReader} from './costs-reader.mjs'
import {costByDelivery, costExpensive, costMarkRepeats, costRange, costRangeText, costSpanText, costView, sortCostTickets} from './costs-summary.mjs'
import {costReport} from './costs.mjs'
import {computeInsights} from './insights.mjs'
import {startGlobalUi, template} from './server.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const html = dashboardSource
const view = html.slice(html.indexOf('// costs:start'), html.indexOf('// costs:end'))

async function fixtureProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-costs-')))
  t.after(() => rm(root, {recursive:true, force:true}))
  return writeFixture(root)
}
const sum = values => Math.round(values.reduce((total, value) => total + (value ?? 0), 0) * 1e6) / 1e6
const byId = report => Object.fromEntries(report.tickets.map(ticket => [ticket.ticket, ticket]))
const column = (object, key) => Object.values(object).map(item => item[key])

/** Every number on screen comes from these equalities. */
function assertAgrees({tickets, totals, stages, models, mixedModelsUsd}) {
  const total = totals.costUsd ?? 0
  assert.equal(totals.tickets, tickets.length)
  assert.equal(totals.ticketsWithCost, tickets.filter(ticket => ticket.costUsd !== null).length)
  assert.equal(sum(tickets.map(ticket => ticket.costUsd)), total)
  assert.equal(sum([...column(stages, 'costUsd'), totals.unattributedCostUsd]), total)
  assert.equal(sum([...column(models, 'costUsd'), mixedModelsUsd]), total)
  assert.equal(sum(column(stages, 'attributedCostUsd')), totals.attributedCostUsd ?? 0)
  for (const kind of ['failed', 'rejected', 'repeated']) {
    assert.equal(sum(column(stages, kind + 'CostUsd')), totals[kind + 'CostUsd'] ?? 0)
    assert.equal(sum(tickets.map(ticket => ticket[kind + 'CostUsd'])), totals[kind + 'CostUsd'] ?? 0)
    assert.equal(sum(column(stages, kind + 'Attempts')), totals[kind + 'Attempts'])
  }
  assert.equal(totals.undelivered, costByDelivery(tickets, 'no').length)
  assert.equal(sum(costByDelivery(tickets, 'no').map(ticket => ticket.costUsd)), totals.undeliveredUsd ?? 0)
  const attempts = sum(tickets.map(ticket => ticket.attempts))
  assert.equal(sum(column(stages, 'attempts')), attempts)
  assert.equal(sum(column(models, 'attempts')) + totals.notRunAttempts, attempts, 'an attempt of several models is counted once')
  for (const ticket of tickets) {
    assert.equal(ticket.attempts, ticket.runs.length)
    assert.equal(sum([...column(ticket.stages, 'costUsd'), ticket.unattributedCostUsd]), ticket.costUsd ?? 0, ticket.ticket)
    assert.equal(sum([...ticket.runs.map(run => run.costUsd), ...ticket.shared.map(session => session.costUsd)]), ticket.costUsd ?? 0)
    assert.equal(sum(column(ticket.stages, 'attempts')), ticket.attempts)
    assert.equal(ticket.tokens?.total ?? 0, sum(ticket.runs.map(run => run.tokens?.total)))
  }
}

test('the report of the fixture: shared sessions, unknown costs and totals that agree with the insights', async t => {
  const {crew, home} = await fixtureProject(t)
  const insights = computeInsights(crew, {home, sharedCost:true})
  const report = costReport(insights)
  const tickets = byId(report)
  assertAgrees(report)
  assert.equal(report.totals.costUsd, sum(column(insights.tickets, 'costUsd')))
  for (const [name, data] of Object.entries(insights.tickets)) {
    assert.equal(tickets[name].costUsd, data.costUsd, name)
    assert.equal(tickets[name].returns, data.returns, name)
    assert.equal(tickets[name].tokens?.total ?? 0, data.tokens.total, name)
  }
  // Only the cost view asks for the cost of shared sessions: the report of `crew insights` is as it was.
  assert.ok(computeInsights(crew, {home}).attempts.every(row => !('sessionCostUsd' in row)))

  // ETP-1: the context session is one attempt (0.5); two dev attempts share a session of 2, which is the cost of dev.
  const one = tickets['ETP-1']
  assert.equal(one.delivered, true)
  assert.equal(one.costUsd, 2.5)
  assert.equal(one.unattributedCostUsd, 0)
  const dev = one.runs.filter(run => run.stage === 'dev')
  assert.deepEqual(dev.map(run => [run.tryIndex, run.costUsd, run.costShared]), [[0, null, true], [1, null, true]])
  assert.deepEqual(one.shared.map(({costUsd, stages, attempts, models}) => ({costUsd, stages, attempts, models})),
    [{costUsd:2, stages:['dev'], attempts:2, models:['claude-sonnet-5-6']}])
  assert.equal(one.stages.dev.costUsd, 2)
  assert.equal(one.stages.dev.sharedCostUsd, 2)
  assert.equal(one.stages.context.costUsd, .5)
  // The blocked dev attempt is inside a shared session: what it cost is unknown, not zero, and it is counted apart.
  const stage = one.stages.dev
  assert.deepEqual([stage.failedCostUsd, stage.failedAttempts, stage.failedUnpriced], [null, 1, 1])
  assert.deepEqual([stage.repeatedCostUsd, stage.repeatedAttempts], [0, 0], 'its retry is not of a stage that had passed')
  assert.equal(report.totals.attributedCostUsd, .5, 'the shares are over the cost of single attempts')
  assert.equal(one.missing, one.runs.filter(run => run.costUsd === null && !run.costShared).length)
  assert.equal(one.tokens.total, one.tokens.input + one.tokens.cacheRead + one.tokens.cacheWrite + one.tokens.output)
  assert.equal(one.lastAt, '2026-12-20T16:20:00.000Z')

  // No transcript at all: unknown everywhere, never zero.
  for (const name of ['ETP-2', 'ETP-3', 'ETP-5']) {
    assert.equal(tickets[name].costUsd, null, name)
    assert.equal(tickets[name].tokens, null, name)
    assert.equal(tickets[name].unattributedCostUsd, null, name)
    assert.ok(tickets[name].runs.every(run => run.costUsd === null), name)
  }
  assert.equal(report.totals.costUsd, 2.5)
  assert.equal(report.totals.deliveredWithCost, 1)
  assert.equal(report.totals.meanDeliveredUsd, 2.5)
  assert.equal(report.totals.medianDeliveredUsd, 2.5)
  assert.equal(report.tickets[0].ticket, 'ETP-1', 'the most expensive first, unknown last')

  const text = JSON.stringify(report)
  for (const hidden of [...Object.values(sessions), 'a-dev-1', '/Users/', home, crew, 'sha256:', 'sessionId', 'attemptId', 'Missing or invalid'])
    assert.ok(!text.includes(hidden), hidden)
})

/** A time of December 2026 in the zone of whoever runs the test: periods are calendar days there. */
const at = (day, hour = 12, minute = 0, second = 0, ms = 0) => new Date(2026, 11, day, hour, minute, second, ms).toISOString()
const now = Date.parse(at(23, 20))

/**
 * A: a blocked dev and its retry on the 20th, a review today. B: a dev attempt on the 1st and a dev session shared by two retries,
 * yesterday and today. C: an attempt with no cost. D: a session shared by qa and push, yesterday and today, and a qa
 * retry today. E: both sides of midnight, one attempt with two models.
 */
function insights() {
  const attempt = (ticket, stage, tryIndex, costUsd, end, extra = {}) => ({ticket, stage, agent:stage, tryIndex, returnIndex:0,
    outcome:'succeeded', costUsd, queuedAt:end, runningAt:end, endedAt:end, runMin:1, models:['sonnet'], ...extra})
  const shared = (session, sessionCostUsd) => ({costShared:true, sessionId:session, sessionCostUsd})
  const ticket = delivered => ({delivered})
  return {
    tickets:{A:ticket(true), B:ticket(true), C:ticket(false), D:ticket(false), E:ticket(false)},
    attempts:[
      attempt('A', 'dev', 0, 6, at(20), {outcome:'blocked'}),
      attempt('A', 'dev', 1, 3, at(20, 13)),
      attempt('A', 'review', 0, 1, at(23, 9), {returnIndex:1, tokens:{total:10, input:1, cacheRead:2, cacheWrite:3, output:4}}),
      attempt('B', 'dev', 0, 1, at(1)),
      attempt('B', 'dev', 1, null, at(22), shared('one', 3)),
      attempt('B', 'dev', 2, null, at(23, 10), shared('one', 3)),
      attempt('C', 'qa', 0, null, at(23, 11), {models:[]}),
      attempt('D', 'qa', 0, null, at(22), shared('two', 5)),
      attempt('D', 'push', 0, null, at(23, 14), {...shared('two', 5), outcome:'blocked'}),
      attempt('D', 'qa', 1, 2, at(23, 15), {models:['haiku'], returnIndex:1}),
      attempt('E', 'context', 0, .25, at(22, 23, 59, 59, 999), {queuedAt:at(22, 22), runningAt:at(22, 22)}),
      attempt('E', 'context', 1, .5, at(23, 0, 0), {queuedAt:at(22, 23), runningAt:at(22, 23), models:['haiku', 'sonnet'], outcome:'rejected'}),
    ],
  }
}
const filtered = options => costView(costReport(insights()).tickets, {now, ...options})
const runsOf = result => Object.fromEntries(result.tickets.map(ticket => [ticket.ticket, ticket.attempts]))

test('a period selects attempts by when they ended, in calendar days of the reader', () => {
  const today = filtered({period:'1'})
  // E's first attempt ended a millisecond before midnight; the retry started before it and ended on it.
  assert.deepEqual(runsOf(today), {A:1, B:1, C:1, D:2, E:1})
  const tickets = byId(today)
  assert.deepEqual([tickets.A.costUsd, tickets.A.failedCostUsd, tickets.A.repeatedCostUsd, tickets.A.returns], [1, 0, 0, 1])
  assert.equal(tickets.A.tokens.total, 10)
  // A retry keeps its number, and the stage had passed, although the attempt that passed is outside the period.
  assert.deepEqual([tickets.E.runs[0].tryIndex, tickets.E.runs[0].repeated, tickets.E.repeatedCostUsd, tickets.E.costUsd], [1, true, .5, .5])
  assert.equal(tickets.C.costUsd, null)

  assert.deepEqual(costRange({period:'1', now}), {from:Date.parse(at(23, 0)), to:Date.parse(at(24, 0)), invalid:false})
  assert.equal(costRange({period:'7', now}).from, Date.parse(at(17, 0)))
  assert.equal(costRange({period:'30', now}).from, new Date(2026, 10, 24).getTime())
  assert.deepEqual(costRange({period:'0', now}), {from:null, to:null, invalid:false})
  assert.deepEqual(runsOf(filtered({period:'7'})), {A:3, B:2, C:1, D:3, E:2})
  assert.equal(filtered({period:'30'}).totals.costUsd, filtered({}).totals.costUsd)

  // Without an end it counts at its start, and without that when it was queued.
  const open = {tickets:{X:{delivered:false}}, attempts:[
    {ticket:'X', stage:'dev', tryIndex:0, returnIndex:0, costUsd:1, queuedAt:at(20), runningAt:at(23, 1), endedAt:null},
    {ticket:'X', stage:'dev', tryIndex:1, returnIndex:0, costUsd:2, queuedAt:at(23, 2), runningAt:null, endedAt:null},
    {ticket:'X', stage:'dev', tryIndex:2, returnIndex:0, costUsd:4, queuedAt:at(23, 3), runningAt:at(22), endedAt:null},
  ]}
  assert.equal(costView(costReport(open).tickets, {period:'1', now}).totals.costUsd, 3)
})

test('a shared session belongs to its stage when it has one, and is left out of a stage when it has several', () => {
  const all = filtered({})
  const tickets = byId(all)
  // B's session is all dev: it is the cost of dev, and none of it counts in either figure.
  assert.deepEqual([tickets.B.stages.dev.costUsd, tickets.B.unattributedCostUsd, tickets.B.costUsd], [4, 0, 4])
  assert.deepEqual([tickets.B.repeatedCostUsd, tickets.B.repeatedAttempts, tickets.B.repeatedUnpriced], [null, 2, 2])
  // D's session is qa and push: it is in no stage.
  assert.deepEqual([tickets.D.costUsd, tickets.D.unattributedCostUsd, tickets.D.stages.qa.costUsd], [7, 5, 2])
  assert.equal(all.totals.unattributedCostUsd, 5)
  // A's retry followed a block, so it is no repeat. E's rejected retry of a passed stage is a repeat and a rejection,
  // which is not an attempt without success.
  const {totals} = all
  assert.deepEqual([totals.failedCostUsd, totals.failedAttempts, totals.failedUnpriced], [6, 2, 1])
  assert.deepEqual([totals.rejectedCostUsd, totals.rejectedAttempts, totals.rejectedUnpriced], [.5, 1, 0])
  assert.deepEqual([totals.repeatedCostUsd, totals.repeatedAttempts, totals.repeatedUnpriced], [2.5, 4, 2])
  assert.deepEqual([totals.undeliveredUsd, totals.undelivered], [7.75, 3])
  assert.equal(all.totals.attributedCostUsd, 13.75)
  assert.equal(all.leftOutUsd, null)
  assert.equal(all.earlierSharedUsd, null)

  const qa = filtered({stage:'qa'})
  assert.deepEqual(Object.keys(qa.stages), ['qa'])
  assert.deepEqual([qa.totals.costUsd, qa.leftOutUsd, qa.totals.unattributedCostUsd], [2, 5, 0])
  assert.deepEqual(runsOf(qa), {C:1, D:2})
  assert.equal(byId(qa).D.returns, null, 'returns are of the whole ticket')

  // Placed by its last activity, whole: the one of B is today's although it began yesterday.
  const today = filtered({period:'1'})
  assert.equal(byId(today).B.costUsd, 3)
  assert.equal(today.earlierSharedUsd, 8)
  const devToday = filtered({period:'1', stage:'dev'})
  assert.deepEqual([devToday.totals.costUsd, devToday.earlierSharedUsd, devToday.leftOutUsd], [3, 3, null])
  const pushToday = filtered({period:'1', stage:'push'})
  assert.deepEqual([pushToday.totals.costUsd, pushToday.totals.tickets, pushToday.leftOutUsd], [null, 1, 5])
})

test('yesterday and chosen dates: both days included, either end open, and an inverted range reported', () => {
  const yesterday = filtered({period:'ayer'})
  // B's attempt of yesterday belongs to a session that went on today, where it counts.
  assert.deepEqual(runsOf(yesterday), {B:1, D:1, E:1})
  assert.equal(yesterday.totals.costUsd, .25)
  assert.deepEqual([yesterday.laterSharedUsd, yesterday.earlierSharedUsd], [8, null])
  assert.equal(byId(yesterday).B.costUsd, null)

  const range = (since, until) => filtered({period:'range', since, until})
  // The end day is included up to its last millisecond.
  assert.deepEqual(runsOf(range('2026-12-20', '2026-12-22')), {A:2, B:1, D:1, E:1})
  assert.equal(range('2026-12-20', '2026-12-22').totals.costUsd, 9.25)
  assert.deepEqual(runsOf(range('2026-12-23', '2026-12-23')), runsOf(filtered({period:'1'})))
  assert.deepEqual(runsOf(range('', '2026-12-20')), {A:2, B:1})
  assert.deepEqual(runsOf(range('2026-12-23', '')), runsOf(filtered({period:'1'})))
  assert.deepEqual(runsOf(range('', '')), runsOf(filtered({})))
  const inverted = range('2026-12-23', '2026-12-20')
  assert.equal(inverted.range.invalid, true)
  assert.deepEqual([inverted.tickets, inverted.totals.costUsd], [[], null])

  // Returns reached after the dates are not taken from those reached within them.
  assert.equal(byId(range('2026-12-20', '2026-12-20')).A.returns, 0)
  assert.equal(byId(filtered({period:'1'})).A.returns, 1)

  const words = choice => costRangeText(costRange({...choice, now}), filtered({}).tickets)
  assert.equal(words({period:'1'}), '23/12/2026')
  assert.equal(words({period:'7'}), '17/12/2026 al 23/12/2026')
  assert.equal(words({period:'0'}), '01/12/2026 al 23/12/2026')
  assert.equal(words({period:'range', since:'2026-12-20'}), 'desde 20/12/2026')
  assert.equal(words({period:'range', until:'2026-12-22'}), 'hasta 22/12/2026')
  assert.equal(words({period:'range', since:'2026-12-23', until:'2026-12-20'}), '')

  // Each ticket carries its first and last activity within the filter.
  const d = byId(filtered({period:'1'})).D
  assert.equal(costSpanText(d.firstAt, d.lastAt), '23/12/2026 14:00 a 15:00')
  assert.equal(costSpanText(at(22, 9), at(23, 10)), '22/12/2026 09:00 a 23/12/2026 10:00')
})

test('a day that changes its clock is one calendar day', t => {
  const zone = process.env.TZ
  process.env.TZ = 'America/New_York'
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })
  const hours = ({from, to}) => (to - from) / 3600000
  // Clocks go back on 1 November 2026 and forward on 8 March 2026.
  assert.equal(hours(costRange({period:'range', since:'2026-11-01', until:'2026-11-01'})), 25)
  assert.equal(hours(costRange({period:'range', since:'2026-03-08', until:'2026-03-08'})), 23)
  const week = costRange({period:'7', now:new Date(2026, 10, 3, 12).getTime()})
  assert.equal(week.from, new Date(2026, 9, 28).getTime())
  assert.equal(hours(week), 7 * 24 + 1)
  assert.equal(costRange({period:'ayer', now:new Date(2026, 2, 9, 0, 30).getTime()}).from, new Date(2026, 2, 8).getTime())
})

test('the sums agree for every period and stage', () => {
  const periods = [{}, {period:'1'}, {period:'ayer'}, {period:'7'}, {period:'30'}, {period:'range', since:'2026-12-20', until:'2026-12-22'},
    {period:'range', until:'2026-12-22'}, {period:'range', since:'2026-12-22'}]
  for (const period of periods) for (const stage of ['', 'context', 'dev', 'review', 'qa', 'push', 'design']) assertAgrees(filtered({...period, stage}))
  assert.deepEqual(filtered({stage:'design'}).totals.costUsd, null)
})

test('models: an attempt of two is counted once, and a session of several belongs to none', () => {
  const all = filtered({})
  assert.deepEqual(Object.keys(all.models), ['', 'haiku', 'haiku + sonnet', 'sonnet'])
  assert.deepEqual([all.models['haiku + sonnet'].attempts, all.models['haiku + sonnet'].costUsd], [1, .5])
  assert.deepEqual([all.models.haiku.attempts, all.models.haiku.costUsd], [1, 2])
  assert.equal(all.models[''].costUsd, null)
  assert.equal(all.mixedModelsUsd, null)
  const mixed = insights()
  mixed.attempts.find(row => row.ticket === 'D' && row.stage === 'push').models = ['opus']
  const result = costView(costReport(mixed).tickets)
  assertAgrees(result)
  assert.equal(result.mixedModelsUsd, 5)
  assert.equal(result.models.opus.costUsd, null)
})

test('a repeat is decided over the whole history, in the order the attempts were queued', () => {
  const run = (stage, outcome, day) => ({stage, outcome, queuedAt:at(day)})
  const runs = costMarkRepeats([run('qa', 'succeeded', 22), run('qa', 'blocked', 20), run('qa', 'completed', 23), run('dev', 'succeeded', 21),
    run('qa', 'failed', 21), run('dev', 'answered', 23), run('dev', 'rejected', 24)])
  assert.deepEqual(runs.map(item => item.repeated), [false, false, true, false, false, true, true])
})

test('an attempt that never ran says so, costs nothing and is not missing data', () => {
  const row = (tryIndex, extra) => ({ticket:'N', stage:'context', tryIndex, returnIndex:0, outcome:'blocked',
    queuedAt:at(23, 9), runningAt:at(23, 9), endedAt:at(23, 10), ...extra})
  const report = costReport({tickets:{N:{delivered:false}}, attempts:[
    row(0, {runningAt:null}),
    // It ran and left no transcript, it left one without a running time, or it has not ended: all of them unknown.
    row(1),
    row(2, {runningAt:null, transcript:true}),
    row(3, {runningAt:null, endedAt:null, outcome:'open'}),
  ]})
  assertAgrees(report)
  const [ticket] = report.tickets
  assert.deepEqual(ticket.runs.map(run => run.notRun), [true, false, false, false])
  assert.deepEqual([ticket.missing, report.totals.missingAttempts, report.totals.notRunAttempts], [3, 3, 1])
  assert.deepEqual([report.totals.failedAttempts, report.totals.failedUnpriced, report.totals.failedCostUsd], [2, 2, null])
  assert.equal(report.models[''].attempts, 3)
  assert.equal(report.totals.undeliveredUsd, null)
})

test('a ticket is expensive over twice the median delivered one, from five delivered tickets on', () => {
  const ticket = (name, costUsd, delivered = true) => ({ticket:name, costUsd, delivered})
  const list = [ticket('a', 1), ticket('b', 1), ticket('c', 2), ticket('d', 2), ticket('e', 3), ticket('f', 4, false),
    ticket('g', 4.5, false), ticket('h', null)]
  const {medianUsd, thresholdUsd, costs} = costExpensive(list)
  assert.deepEqual([medianUsd, thresholdUsd, [...costs]], [2, 4, [['g', 4.5]]])
  assert.equal(costExpensive(list.filter(item => item.ticket !== 'a')), null)
})

test('the order: by cost with the unknown last, or by last activity', () => {
  const {tickets} = filtered({})
  assert.deepEqual(sortCostTickets(tickets, 'cost').map(ticket => ticket.ticket), ['A', 'D', 'B', 'E', 'C'])
  assert.deepEqual(sortCostTickets(tickets, 'recent').map(ticket => ticket.ticket), ['D', 'C', 'B', 'A', 'E'])
  assert.equal(costView([]).totals.costUsd, null)
})

async function snapshot(dir) {
  const files = {}
  for (const entry of await readdir(dir, {recursive:true})) {
    const info = await stat(join(dir, entry))
    if (info.isFile()) files[entry] = [info.size, info.mtimeMs]
  }
  return files
}
/** fetch does not let a test choose the Host header. */
const statusWithHost = (port, path, host) => new Promise((done, fail) =>
  request({host:'127.0.0.1', port, path, headers:{host}}, res => { res.resume(); done(res.statusCode) }).on('error', fail).end())

async function serve(t, workspace, home) {
  const previous = Object.fromEntries(['HOME', 'CREW_UI_PORT', 'CREW_SCHEDULER'].map(key => [key, process.env[key]]))
  Object.assign(process.env, {HOME:home, CREW_UI_PORT:'0', CREW_SCHEDULER:'0'})
  const server = await startGlobalUi(workspace)
  t.after(() => {
    server.closeAllConnections()
    server.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const {port} = server.address()
  const path = '/projects/' + createHash('sha256').update(workspace).digest('hex').slice(0, 16) + '/'
  return {port, path, link:'http://127.0.0.1:' + port + path}
}

test('GET /costs answers the report, keeps the read guards and writes nothing', async t => {
  const {project, crew, home} = await fixtureProject(t)
  const {port, path, link} = await serve(t, project, home)
  const before = await snapshot(crew)
  const [response, twin] = await Promise.all([fetch(link + 'costs'), fetch(link + 'costs')])
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const report = await response.json()
  assert.deepEqual(await twin.json(), report)
  assert.deepEqual(report, costReport(computeInsights(crew, {home, sharedCost:true})))
  assert.deepEqual(await snapshot(crew), before)

  assert.equal((await fetch(link + 'costs', {headers:{origin:'https://example.invalid'}})).status, 403)
  // fetch drops Sec- headers a script sets, so this one goes over http too.
  assert.equal(await new Promise((done, fail) => request({host:'127.0.0.1', port, path:path + 'costs',
    headers:{'sec-fetch-site':'cross-site'}}, res => { res.resume(); done(res.statusCode) }).on('error', fail).end()), 403)
  assert.equal(await statusWithHost(port, path + 'costs', 'example.invalid'), 403)
  assert.equal((await fetch(link + 'costs', {method:'POST'})).status, 403)
  assert.equal((await fetch(link + 'costs?x=1')).status, 404)
})

test('a project without flows has an empty report, and a failure names no path', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-costs-empty-')))
  t.after(() => rm(root, {recursive:true, force:true}))
  await mkdir(join(root, '.crew'))
  const {link} = await serve(t, root, join(root, 'home'))
  const empty = await fetch(link + 'costs')
  assert.equal(empty.status, 200)
  const report = await empty.json()
  assert.deepEqual([report.tickets, report.stages, report.totals.costUsd, report.totals.tickets], [[], {}, null, 0])

  // A file where a folder is expected: the read fails with the path in its message.
  await writeFile(join(root, '.crew', 'flows-archive'), 'not a folder')
  const failed = await fetch(link + 'costs')
  assert.equal(failed.status, 503)
  const text = await failed.text()
  assert.deepEqual(JSON.parse(text), {error:'No se pudo calcular el costo de las tareas.'})
  assert.ok(!text.includes(root) && !text.includes('flows'))
})

test('the reader computes off the event loop, once at a time, and again only after a change', async t => {
  const {crew, home} = await fixtureProject(t)
  const read = createCostsReader({state:crew, home})
  let ticks = 0
  const timer = setInterval(() => ticks++, 1)
  t.after(() => clearInterval(timer))
  const first = read()
  assert.equal(read(), first, 'concurrent reads share one computation')
  const body = await first
  assert.ok(ticks > 0, 'timers ran while it computed')
  assert.notEqual(read(), first)
  assert.equal(await read(), body)
  await appendFile(join(home, '.claude', 'projects', '-synthetic-project', sessions.ctx + '.jsonl'),
    JSON.stringify({type:'cost-state', totalCostUSD:.75, hasUnknownModelCost:false}) + '\n')
  assert.equal(JSON.parse(await read()).totals.costUsd, 2.75)
})

test('a computation that does not end is stopped, and the next read starts over', async t => {
  const {crew, home} = await fixtureProject(t)
  const busy = new URL('data:text/javascript,for(;;){}')
  const read = createCostsReader({state:crew, home, timeoutMs:200, worker:busy})
  const first = read()
  await assert.rejects(first, /could not be computed/)
  const second = read()
  assert.notEqual(second, first)
  await assert.rejects(second, /could not be computed/)
})

const between = (from, to) => {
  const start = template.indexOf(from), end = template.indexOf(to, start)
  assert.ok(start >= 0 && end > start, from)
  return template.slice(start, end)
}
// The script of the view as the page serves it, with the sums it takes from costs-summary.mjs.
const script = (await readFile(new URL('./costs-summary.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '') +
  between('function costsView()', '// conversation-history:start') + between('function kpi(', 'function formatBytes') +
  between('// costs:start', '// costs:end')

function node(tag, text = '') {
  return {tag, textContent:text, children:[], dataset:{}, style:{}, className:'', hidden:false, open:false, scrollTop:0, value:'', attributes:{},
    append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = items },
    setAttribute(name, value) { this.attributes[name] = value },
  }
}
const textOf = item => typeof item === 'string' ? item : [item.textContent, ...item.children.map(textOf)].filter(Boolean).join(' ')
/** What is not hidden. */
const shownText = item => item.hidden ? '' : [item.textContent, ...item.children.map(shownText)].filter(Boolean).join(' ')
const all = (item, test) => [...test(item) ? [item] : [], ...item.children.flatMap(child => all(child, test))]

function page() {
  const nodes = new Map()
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, node(selector))
    return nodes.get(selector)
  }
  const document = {querySelector:$, activeElement:null}
  const calls = [], timers = []
  const ctx = {document, location:{hash:'#view=costs'}, URLSearchParams, Date, setInterval:(run, every) => timers.push({run, every}),
    flowStageName:stage => stage === 'dev' ? 'Desarrollo' : stage, clock:{format:() => '10:00'},
    element:(tag, text, css) => {
      const made = Object.assign(node(tag, text), css ? {className:css} : {})
      made.focus = () => { document.activeElement = made }
      return made
    },
    fetch:path => new Promise(resolve => calls.push({path, answer:value => resolve({ok:!!value, json:async () => value})}))}
  runInNewContext(script + '\nthis.api = {renderCosts, closeCosts, costsState, formatUsd}', ctx)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  return {ctx, $, calls, timers, document, api:ctx.api, settle, text:selector => textOf($(selector)),
    tickets:() => $('#costs-tickets').children,
    ids() { return this.tickets().map(row => row.dataset.ticket) },
    ticket(name) { return this.tickets().find(row => row.dataset.ticket === name) },
    choose(selector, value) { $(selector).value = value; $(selector).onchange({target:$(selector)}) },
    async answer(value) { calls.at(-1).answer(value); await settle() }}
}

test('the view reads once when it opens and on Actualizar, and drops an answer that arrives too late', async () => {
  const view = page()
  view.api.renderCosts()
  view.api.renderCosts()
  assert.deepEqual(view.calls.map(call => call.path), ['costs'])
  assert.equal(view.$('#costs-status').textContent, 'Calculando costos…')
  assert.equal(view.$('#costs-refresh').disabled, true)

  // Left before the answer: it is ignored, and coming back reads again.
  view.api.closeCosts()
  view.api.renderCosts()
  assert.equal(view.calls.length, 2)
  view.calls[0].answer(costReport(insights()))
  await view.settle()
  assert.equal(view.api.costsState.report, null)

  await view.answer(costReport(insights()))
  assert.equal(view.$('#costs-content').hidden, false)
  assert.equal(view.$('#costs-status').textContent, 'Actualizado · 10:00')
  view.api.renderCosts()
  assert.equal(view.calls.length, 2, 'the periodic renders of the page read nothing')
  view.$('#costs-refresh').onclick()
  assert.equal(view.calls.length, 3)
  assert.equal(view.$('#costs-status').textContent, 'Actualizando…')

  // A failed refresh keeps what is on screen and offers a retry.
  await view.answer(null)
  assert.equal(view.$('#costs-refresh').textContent, 'Reintentar')
  assert.match(view.$('#costs-status').textContent, /No se pudo actualizar/)
  assert.equal(view.tickets().length, 5)
})

test('filters recompute the figures and say that they are a part', async t => {
  t.mock.timers.enable({apis:['Date'], now})
  const view = page()
  view.ctx.Date = Date
  view.api.renderCosts()
  await view.answer(costReport(insights()))

  assert.match(view.text('#costs-kpis'), /Costo de los flujos US\$ 21,75 4 de 5 tickets con costo · 1 intento sin dato/)
  assert.match(view.text('#costs-kpis'), /Promedio por ticket entregado US\$ 7,00/)
  assert.match(view.text('#costs-kpis'), /Intentos sin éxito US\$ 6,00 44 % del costo atribuido · 2 intentos · 1 sin costo propio, no suman · aparte, rechazos: US\$ 0,50 \(1\)/)
  assert.match(view.text('#costs-stages'), /context US\$ 0,75 2 intentos · rechazos US\$ 0,50 \(1\) · repetidas US\$ 0,50 \(1\)/)
  assert.match(view.text('#costs-kpis'), /Etapas repetidas tras aprobarse US\$ 2,50 18 % .* · 4 intentos · 2 sin costo propio/)
  assert.match(view.text('#costs-kpis'), /Sin entregar US\$ 7,75 3 tickets de 5, según su estado actual/)
  assert.doesNotMatch(view.text('#costs-content') + view.text('#costs-kpis'), /reintento/i)
  assert.equal(view.$('#costs-threshold').textContent, 'Sin marca de «Caro»: hacen falta 5 tickets entregados con costo.')
  // The list alone is filtered by delivery, so the tile and the list say the same.
  view.choose('#costs-delivery', 'no')
  assert.deepEqual(view.ids(), ['D', 'E', 'C'])
  assert.match(view.text('#costs-kpis'), /Costo de los flujos US\$ 21,75/)
  view.choose('#costs-delivery', 'yes')
  assert.deepEqual(view.ids(), ['A', 'B'])
  view.choose('#costs-delivery', '')
  assert.match(view.text('#costs-stages'), /Sesiones compartidas US\$ 5,00/)
  assert.match(view.text('#costs-stages'), /Desarrollo US\$ 13,00 .*incluye US\$ 3,00 de sesiones compartidas/)
  assert.match(view.text('#costs-models'), /haiku \+ sonnet US\$ 0,50 1 intento · usaron varios modelos/)
  assert.match(view.text('#costs-models'), /Modelo sin dato sin dato/)
  assert.equal(view.$('#costs-note').hidden, true)
  assert.deepEqual(view.$('#costs-stage').children.map(option => [option.value, option.textContent]),
    [['', 'Todas'], ['context', 'context'], ['dev', 'Desarrollo'], ['push', 'push'], ['qa', 'qa'], ['review', 'review']])

  view.choose('#costs-period', '1')
  assert.match(view.text('#costs-kpis'), /Costo del período US\$ 11,50/)
  assert.match(view.text('#costs-kpis'), /Promedio por ticket en el filtro US\$ 2,88/)
  assert.doesNotMatch(view.text('#costs-kpis'), /entregado/)
  assert.match(view.$('#costs-note').textContent, /solo del período elegido, no el costo completo/)
  assert.match(view.$('#costs-note').textContent, /Incluye US\$ 8,00 de sesiones compartidas que empezaron antes/)

  view.choose('#costs-stage', 'qa')
  assert.match(view.text('#costs-kpis'), /Costo de la etapa en el período US\$ 2,00/)
  assert.match(view.$('#costs-note').textContent, /del período elegido y de la etapa qa/)
  assert.match(view.$('#costs-note').textContent, /Quedan fuera US\$ 5,00/)
  assert.deepEqual(view.ids(), ['D', 'C'])
  assert.doesNotMatch(textOf(view.ticket('D')), /devolu/)
  assert.equal(view.$('#costs-dates').textContent, 'Fechas: 23/12/2026')
  assert.match(textOf(view.ticket('D').children[0]), /23\/12\/2026 15:00 · 1 intento/)

  // The choices outlive the view: leaving and coming back keeps them.
  view.api.closeCosts()
  view.api.renderCosts()
  await view.answer(costReport(insights()))
  assert.deepEqual(view.ids(), ['D', 'C'])

  view.choose('#costs-stage', '')
  view.choose('#costs-period', 'ayer')
  assert.match(view.$('#costs-note').textContent, /Quedan fuera US\$ 8,00 de sesiones compartidas que siguieron/)
  assert.equal(view.$('#costs-dates').textContent, 'Fechas: 22/12/2026')

  assert.equal(view.$('#costs-range').hidden, true)
  view.choose('#costs-period', 'range')
  assert.equal(view.$('#costs-range').hidden, false)
  assert.match(view.text('#costs-kpis'), /Costo de los flujos US\$ 21,75/, 'no dates yet is no filter')
  view.choose('#costs-since', '2026-12-20')
  view.choose('#costs-until', '2026-12-22')
  assert.match(view.text('#costs-kpis'), /Costo del período US\$ 9,25/)
  assert.equal(view.$('#costs-dates').textContent, 'Fechas: 20/12/2026 al 22/12/2026')
  view.choose('#costs-until', '2026-12-19')
  assert.equal(view.$('#costs-content').hidden, true)
  assert.equal(view.$('#costs-empty').textContent, 'La fecha «Desde» es posterior a «Hasta».')
  assert.equal(view.$('#costs-note').hidden, true)

  view.choose('#costs-period', '0')
  assert.equal(view.ids().length, 5)
  assert.equal(view.$('#costs-dates').textContent, 'Fechas: 01/12/2026 al 23/12/2026')
  assert.equal(view.api.formatUsd(.004), '< US$ 0,01')
  assert.equal(view.api.formatUsd(null), 'sin dato')

  view.api.closeCosts()
  view.api.renderCosts()
  await view.answer(costReport({tickets:{}, attempts:[]}))
  assert.equal(view.$('#costs-content').hidden, true)
  assert.match(view.$('#costs-empty').textContent, /Todavía no hay tareas con flujo/)
})

test('an open ticket is summed by stage, or lists its attempts, and what was open stays open', async t => {
  t.mock.timers.enable({apis:['Date'], now})
  const view = page()
  view.ctx.Date = Date
  view.api.renderCosts()
  await view.answer(costReport(insights()))
  const table = name => all(view.ticket(name), item => item.tag === 'table')[0]
  const rows = name => table(name).children[1].children
  const headers = name => table(name).children[0].children[0].children.map(cell => cell.textContent)

  assert.deepEqual(headers('D'), ['Etapa', 'Intentos', 'Duración total', 'Modelos', 'Tokens', 'Sin éxito', 'Repetidas', 'Costo'])
  assert.match(shownText(table('D')), /qa 2 2 min haiku, sonnet sin dato — US\$ 2,00 \(1\) US\$ 2,00 push 1 .* sin costo propio \(1\) — compartido/)
  assert.match(shownText(table('D')), /Sesión compartida: push, qa sonnet US\$ 5,00/)
  assert.doesNotMatch(shownText(table('D')), /Intento 1/)
  assert.match(textOf(view.ticket('C').children[0]), /sin dato/)
  assert.doesNotMatch(textOf(view.ticket('C')), /US\$/)
  assert.equal(all(view.ticket('A'), item => item.tag === 'a')[0].href, '#ticket=A')

  const toggle = () => all(view.ticket('D'), item => item.className === 'cost-toggle')[0]
  assert.equal(toggle().attributes['aria-expanded'], 'false')
  toggle().onclick()
  assert.equal(toggle().attributes['aria-expanded'], 'true')
  assert.match(shownText(table('D')), /Intento 1 22\/12\/2026 12:00 Completado 1 min sonnet sin dato No No compartido Intento 2 23\/12\/2026 15:00 Completado ya aprobada 1 min haiku sin dato No Sí US\$ 2,00/)

  const open = view.ticket('D')
  open.open = true
  open.ontoggle()
  toggle().focus()
  view.$('#costs').scrollTop = 120
  view.choose('#costs-order', 'recent')
  assert.deepEqual(view.ids(), ['D', 'C', 'B', 'A', 'E'])
  assert.equal(view.ticket('D').open, true)
  assert.equal(toggle().attributes['aria-expanded'], 'true')
  assert.equal(view.document.activeElement, toggle(), 'the focus goes to the new node of the same row')
  assert.equal(view.$('#costs').scrollTop, 120)

  view.choose('#costs-by', 'attempt')
  assert.deepEqual(headers('D'), ['Etapa', 'Intento', 'Resultado', 'Modelo · effort', 'Duración', 'Tokens', 'Costo'])
  assert.equal(view.ticket('D').open, true)
  assert.deepEqual(rows('D').map(row => textOf(row.children.at(-1))), ['compartido', 'compartido', 'US$ 2,00', 'US$ 5,00'])
  assert.equal(all(view.ticket('D'), item => item.className === 'cost-toggle').length, 0)
})

test('an expensive ticket keeps its mark under any filter, and a stage that never ran says so', async t => {
  t.mock.timers.enable({apis:['Date'], now})
  const view = page()
  view.ctx.Date = Date
  view.api.renderCosts()
  const names = ['a', 'b', 'c', 'd', 'e']
  const row = (ticket, costUsd, end, extra) => ({ticket, stage:'dev', tryIndex:0, returnIndex:0, outcome:'succeeded', costUsd,
    queuedAt:end, runningAt:end, endedAt:end, models:['sonnet'], ...extra})
  await view.answer(costReport({tickets:Object.fromEntries(names.map(name => [name, {delivered:true}])), attempts:[
    ...names.map(name => row(name, 1, at(23, 9))), row('e', 9, at(20)),
    row('a', undefined, at(23, 10), {stage:'qa', outcome:'blocked', runningAt:null, models:[]}),
  ]}))
  assert.match(view.$('#costs-threshold').textContent, /^«Caro»: costo completo mayor a US\$ 2,00, el doble de la mediana .*US\$ 1,00/)
  const summary = name => textOf(view.ticket(name).children[0])
  assert.match(summary('e'), /Entregado Caro US\$ 10,00/)
  assert.doesNotMatch(summary('a'), /Caro/)
  view.choose('#costs-period', '1')
  assert.match(summary('e'), /Caro US\$ 1,00 .*costo completo US\$ 10,00/)
  assert.match(view.text('#costs-stages'), /qa no se ejecutó 1 intento · 1 no se ejecutó/)
  view.choose('#costs-by', 'attempt')
  assert.match(textOf(view.ticket('a')), /qa 23\/12\/2026 10:00 Intento 1 Bloqueado — — — no se ejecutó/)
  view.choose('#costs-delivery', 'no')
  assert.match(view.text('#costs-tickets'), /No hay tickets sin entregar en este filtro\./)
})

test('a rejection is noted apart from the attempts without success, in the ticket and in its stage', async t => {
  t.mock.timers.enable({apis:['Date'], now})
  const view = page()
  view.ctx.Date = Date
  view.api.renderCosts()
  await view.answer(costReport(insights()))
  const ticket = view.ticket('E')
  assert.match(textOf(ticket.children[0]), /· rechazos US\$ 0,50 \(1\) · repetidas/)
  assert.doesNotMatch(textOf(ticket.children[0]), /sin éxito/)
  all(ticket, item => item.className === 'cost-toggle')[0].onclick()
  const [stage, first, second] = all(ticket, item => item.tag === 'tbody')[0].children
  assert.equal(textOf(stage.children[5]), '— rechazos US$ 0,50 (1)')
  assert.match(textOf(second.children[1]), /Rechazado/)
  assert.deepEqual([first, second].map(row => textOf(row.children[5])), ['No', 'No'])
})

test('a page left open reads the new day as today', async t => {
  t.mock.timers.enable({apis:['Date'], now})
  const view = page()
  view.ctx.Date = Date
  view.api.renderCosts()
  await view.answer(costReport(insights()))
  view.choose('#costs-period', '1')
  const before = view.tickets()
  assert.equal(before.length, 5)
  assert.equal(view.timers.length, 1)
  view.timers[0].run()
  assert.equal(view.tickets()[0], before[0], 'the same day repaints nothing')

  t.mock.timers.tick(Date.parse(at(24, 0, 1)) - now)
  view.timers[0].run()
  assert.equal(view.$('#costs-content').hidden, true)
  assert.equal(view.$('#costs-empty').textContent, 'No hay intentos hoy. Última actividad: 10:00.')
  assert.match(view.$('#costs-note').textContent, /solo del período/)
  assert.equal(view.calls.length, 1)
})

/** Four operator sessions of the synthetic days: two ticket-less ones, one without a cost and one counted whole. */
function operatorData() {
  const session = (task, day, hour, costUsd, model, extra = {}) => ({task, whole:false, ...extra, steps:[
    {at:at(day, hour), costUsd, models:costUsd === null ? {} : {[model]:costUsd}, used:[model], turns:2, tokens:1500}]})
  return {sessions:[session('A', 23, 10, 5, 'opus'), session(null, 22, 10, 2, 'sonnet'), session(null, 23, 11, null, 'opus'),
    session(null, 23, 12, 1, 'opus', {whole:true})]}
}

async function openWith(t, report) {
  t.mock.timers.enable({apis:['Date'], now})
  const view = page()
  view.ctx.Date = Date
  view.api.renderCosts()
  await view.answer(report)
  return view
}

test('the operator has its own block, a figure added to the flows, and a line apart in its ticket', async t => {
  const view = await openWith(t, {...costReport(insights()), operator:operatorData()})
  assert.equal(view.$('#costs-operator').hidden, false)
  assert.equal(view.text('#costs-operator-summary'), '4 sesiones · 1 sin costo US$ 8,00')
  assert.match(view.text('#costs-operator-models'), /opus US\$ 6,00 sonnet US\$ 2,00/)
  assert.match(view.text('#costs-kpis'), /Costo de los flujos US\$ 21,75 4 de 5 tickets con costo/)
  assert.match(view.text('#costs-kpis'), /Flujos \+ operador US\$ 29,75 Operador US\$ 8,00 · sin contar 1 sesión sin costo/)
  // Nothing else moves: the average, the tickets without delivery and the cost of each ticket are of the flows.
  assert.match(view.text('#costs-kpis'), /Promedio por ticket entregado US\$ 7,00/)
  assert.match(view.text('#costs-kpis'), /Sin entregar US\$ 7,75/)
  assert.match(textOf(view.ticket('A')), /operador, aparte: US\$ 5,00/)
  assert.doesNotMatch(textOf(view.ticket('B')), /operador/)

  const rows = all(view.$('#costs-operator-sessions'), item => item.tag === 'tr').slice(1).map(textOf)
  assert.match(rows[0], /^23\/12\/2026 10:00 A opus 2 1,5\sK US\$ 5,00$/)
  assert.deepEqual(rows.map(row => row.match(/US\$ [\d,]+|sin dato$/)[0]), ['US$ 5,00', 'US$ 2,00', 'US$ 1,00', 'sin dato'])
  assert.match(view.$('#costs-foot').textContent, /Incluye los flujos y el operador\. No incluye el chat del proyecto/)
  // Without a date filter a session counted whole changes nothing.
  assert.doesNotMatch(view.$('#costs-operator-note').textContent, /entera/)
})

test('the operator follows the period, and is out of sight with a stage', async t => {
  const view = await openWith(t, {...costReport(insights()), operator:operatorData()})
  view.choose('#costs-period', '1')
  assert.equal(view.text('#costs-operator-summary'), '3 sesiones · 1 sin costo US$ 6,00')
  assert.match(view.$('#costs-operator-note').textContent, /1 sesión no se puede repartir por día y cuenta entera en su última actividad/)

  view.choose('#costs-stage', 'dev')
  assert.equal(view.$('#costs-operator').hidden, true)
  assert.doesNotMatch(view.text('#costs-kpis'), /operador/i)
  assert.ok(!view.tickets().some(row => /operador/.test(textOf(row))))
  assert.match(view.$('#costs-note').textContent, /El operador no tiene etapas/)
  view.choose('#costs-stage', '')
  assert.equal(view.$('#costs-operator').hidden, false)
})

test('a period with the operator and no attempts keeps its block and shows no flow figures', async t => {
  const session = {task:null, whole:false, steps:[{at:at(5), costUsd:2, models:{opus:2}, used:['opus'], turns:1, tokens:10}]}
  const view = await openWith(t, {...costReport(insights()), operator:{sessions:[session]}})
  view.choose('#costs-period', 'range')
  view.choose('#costs-since', '2026-12-05')
  view.choose('#costs-until', '2026-12-05')
  assert.equal(view.$('#costs-content').hidden, false)
  assert.equal(view.$('#costs-flows').hidden, true)
  assert.match(view.text('#costs-kpis'), /Flujos \+ operador US\$ 2,00/)
  assert.doesNotMatch(view.text('#costs-kpis'), /Intentos sin éxito|Sin entregar/)
  // A period with neither says so instead of showing zeros for the operator.
  view.choose('#costs-since', '2026-12-04')
  view.choose('#costs-until', '2026-12-04')
  assert.equal(view.$('#costs-content').hidden, true)
})

test('a long list of operator sessions is cut and says how many are left', async t => {
  const sessions = Array.from({length:23}, (_, i) => ({task:null, whole:false,
    steps:[{at:at(23, 1), costUsd:i + 1, models:{opus:i + 1}, used:['opus'], turns:1, tokens:10}]}))
  const view = await openWith(t, {...costReport(insights()), operator:{sessions}})
  const rows = all(view.$('#costs-operator-sessions'), item => item.tag === 'tr').slice(1)
  assert.equal(rows.length, 20)
  assert.match(textOf(rows[0]), /US\$ 23,00/)
  assert.match(view.text('#costs-operator-sessions'), /Y 3 sesiones más de igual o menor costo\./)
})

test('without operator data there is no block and no zeros, and a record that cannot be read says so', async t => {
  const view = await openWith(t, costReport(insights()))
  assert.equal(view.$('#costs-operator').hidden, true)
  assert.doesNotMatch(view.text('#costs-kpis'), /operador/i)
  assert.doesNotMatch(view.$('#costs-foot').textContent, /Incluye/)

  view.$('#costs-refresh').onclick()
  await view.answer({...costReport(insights()), operator:{unreadable:true}})
  assert.equal(view.$('#costs-operator').hidden, false)
  assert.equal(view.text('#costs-operator-summary'), 'No se pudo leer el registro del operador. Vuelve a probar con «Actualizar».')
  assert.equal(view.$('#costs-operator-list').hidden, true)
  assert.doesNotMatch(view.text('#costs-kpis'), /Flujos \+ operador/)
})

test('the view is wired wherever the views are listed', () => {
  assert.match(html, /id="optimization-nav" href="#view=token-saver">.*<\/a>\n<a class="navitem" id="costs-nav" href="#view=costs">.*Costos<\/a>/)
  assert.match(html, /<section id="costs" [^>]*hidden>/)
  assert.ok(html.includes('Costo informado por Claude Code; no es la factura de una suscripción. No incluye el chat del proyecto, las sesiones independientes ni los resúmenes.'))
  // Every place that asks about the other views asks about this one.
  const lists = html.split('\n').filter(line => /[!|] ?!?optimizationView\(\)/.test(line))
  assert.ok(lists.length >= 4)
  for (const line of lists) assert.match(line, /costsView\(\)/, line.trim())
  for (const line of html.split('\n').filter(line => /showProgress (\|\||&&)/.test(line))) assert.match(line, /showCosts/, line.trim())
  for (const line of html.split('\n').filter(line => line.includes('#optimization,'))) assert.match(line, /#costs\b/, line.trim())
  assert.ok(!view.includes('innerHTML'))
})
