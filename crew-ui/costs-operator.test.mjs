// The cost of the operator: what is read from its record and transcripts, and what a period leaves of it.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {operatorLog, operatorProject, operatorSession as id} from '../tests/fixtures/operator-costs-fixture.mjs'
import {sessions as flowSessions} from '../tests/fixtures/insights-fixture.mjs'
import {operatorActivity, operatorFingerprint, operatorSessions} from './costs-operator.mjs'
import {createCostsReader} from './costs-reader.mjs'
import {costOperator, costRange} from './costs-summary.mjs'
import {costReport} from './costs.mjs'
import {computeInsights} from './insights.mjs'

async function project(t, options) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-costs-operator-')))
  t.after(() => rm(root, {recursive:true, force:true}))
  return operatorProject(root, options)
}
const at = (day, hour = 12, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString()
const now = Date.parse(at(23, 20))
const view = (activity, period = '0', dates = {}) => costOperator(activity, costRange({period, now, ...dates}))
const figures = result => result.sessions.map(session => [session.task, session.costUsd, session.turns, session.tokens])
const opus = 'claude-opus-5-6', sonnet = 'claude-sonnet-5-6'

test('each session once, without the ones of a flow or the jobs that never started', async t => {
  const {crew, home} = await project(t)
  const activity = operatorActivity(crew, {home})
  // Six sessions: the one a flow also used and the provisional id of a queued job are not among them.
  assert.equal(activity.sessions.length, 6)
  const all = view(activity)
  assert.deepEqual(figures(all), [
    [null, 3, 2, 4000],
    ['ETP-1', 1.5, 2, 6000],
    [null, .4, 2, 2000],
    [null, .25, 1, 1000],
    ['ETP-2', null, 1, 1000],
    [null, null, 0, null],
  ])
  assert.equal(all.costUsd, 5.15)
  assert.equal(all.withoutCost, 2)
  assert.deepEqual(all.models, {[opus]:4.15, [sonnet]:1})
  assert.deepEqual(all.sessions[0].used, [opus, sonnet])
  // A session without a cost still names the model that answered.
  assert.deepEqual(all.sessions[4].used, [opus])
  assert.equal(all.byTask.get('ETP-1'), 1.5)
  assert.equal(all.byTask.get('ETP-2'), null)
})

test('no session ids, paths or message text leave', async t => {
  const {crew, home} = await project(t)
  const text = JSON.stringify(costReport(computeInsights(crew, {home, sharedCost:true}), operatorActivity(crew, {home})).operator)
  for (const secret of ['secret', home, crew, 'jsonl', 'aaaaaaaa', 'bbbbbbbb']) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), secret)
})

test('the operator changes no figure of the flows', async t => {
  const {crew, home} = await project(t)
  const insights = computeInsights(crew, {home, sharedCost:true})
  const {operator, ...rest} = costReport(insights, operatorActivity(crew, {home}))
  assert.equal(operator.sessions.length, 6)
  assert.deepEqual(rest, costReport(insights))
})

test('a run of a session counts on the day it ended, from the totals the CLI wrote and not from token prices', async t => {
  const {crew, home} = await project(t)
  const activity = operatorActivity(crew, {home})
  // The first session ran on the 22nd (0.6) and was resumed on the 23rd (total 1.5).
  assert.deepEqual(figures(view(activity, 'ayer')).filter(row => row[0] === 'ETP-1'), [['ETP-1', .6, 1, 3000]])
  assert.deepEqual(figures(view(activity, '1')).filter(row => row[0] === 'ETP-1'), [['ETP-1', .9, 1, 3000]])
  assert.equal(view(activity, 'range', {since:'2026-12-22', until:'2026-12-23'}).byTask.get('ETP-1'), 1.5)
  assert.equal(view(activity, 'range', {since:'2026-12-23', until:'2026-12-22'}).sessions.length, 0)
  const days = ['ayer', '1'].map(period => view(activity, period).costUsd)
  assert.equal(Math.round((days[0] + days[1]) * 1e6) / 1e6, view(activity, '7').costUsd)
})

test('a session whose totals went down counts whole at its last activity, and says so', async t => {
  const {crew, home} = await project(t)
  const activity = operatorActivity(crew, {home})
  // It started on the 22nd with a total of 0.7 and the CLI began again on the 23rd at 0.4.
  assert.equal(view(activity, 'ayer').sessions.filter(session => session.whole).length, 0)
  const today = view(activity, '1')
  assert.deepEqual(today.sessions.filter(session => session.whole).map(session => [session.costUsd, session.turns]), [[.4, 2]])
  assert.equal(today.whole, 1)
  // Without a date filter nothing has to be told apart.
  assert.equal(view(activity).whole, 0)
})

test('a reply after the last total leaves the session with a part without cost, never with zero', async t => {
  const {crew, home} = await project(t)
  await operatorLog(home, id(2), [
    {type:'user', timestamp:at(23, 15), message:{content:'secret again'}},
    {type:'assistant', timestamp:at(23, 15, 1), message:{id:'late', model:opus, usage:{input_tokens:1000}, content:[]}},
  ])
  const all = view(operatorActivity(crew, {home}))
  assert.deepEqual([all.sessions[0].costUsd, all.sessions[0].partial, all.sessions[0].turns], [3, true, 3])
  assert.equal(all.partial, 1)
  // Alone in its period, that part has no cost at all.
  const only = view({sessions:[{task:null, whole:false, steps:[{at:at(23), costUsd:null, models:{}, used:[opus], turns:1, tokens:10}]}]}, '1')
  assert.deepEqual([only.costUsd, only.sessions[0].costUsd, only.withoutCost, only.partial], [null, null, 1, 0])
})

test('an unknown model cost is no data', async t => {
  const {crew, home} = await project(t)
  await operatorLog(home, id(2), [{type:'cost-state', totalCostUSD:9, hasUnknownModelCost:true, startTime:2}])
  const activity = operatorActivity(crew, {home})
  assert.equal(view(activity).costUsd, 2.15)
  assert.equal(view(activity).withoutCost, 3)
})

test('a project without operator sessions has no operator at all', async t => {
  const {crew, home, write} = await project(t)
  await write({sessions:[], jobs:[]})
  assert.equal(operatorActivity(crew, {home}), null)
  // Only sessions that the flows count.
  await write({sessions:[flowSessions.ctx], jobs:[]})
  assert.equal(operatorActivity(crew, {home}), null)
  await rm(join(crew, 'operator-chat'), {recursive:true})
  assert.equal(operatorActivity(crew, {home}), null)
  assert.equal(operatorFingerprint(crew, {home}), 'none')
  assert.ok(!('operator' in costReport(computeInsights(crew, {home}), operatorActivity(crew, {home}))))
})

test('a record being rewritten is read again, and one that stays broken is reported without its content', async t => {
  const {crew, home, record} = await project(t)
  const good = await readFile(record, 'utf8')
  await writeFile(record, good.slice(0, 40))
  assert.deepEqual(operatorActivity(crew, {home}), {unreadable:true})
  assert.match(operatorFingerprint(crew, {home}), /^unreadable:40:/)
  // Another process finishes the write while the read is trying again.
  const writer = spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(process.argv[1], process.argv[2]), 100)', record, good])
  const closed = once(writer, 'close')
  assert.equal(operatorSessions(crew, {attempts:500, waitMs:20}).length, 7)
  await closed
})

test('the fingerprint and the reader follow the record and the transcripts of the operator', async t => {
  const {crew, home, write, data} = await project(t)
  const first = operatorFingerprint(crew, {home})
  // Writing the record again, as every job does, changes nothing by itself.
  await write({...data, taskThreads:{}, workspace:'/elsewhere'})
  assert.equal(operatorFingerprint(crew, {home}), first)
  await write({...data, sessions:[...data.sessions, id(9)]})
  assert.notEqual(operatorFingerprint(crew, {home}), first)
  await write(data)

  const read = createCostsReader({state:crew, home})
  const total = async () => view(JSON.parse(await read()).operator).costUsd
  assert.equal(await total(), 5.15)
  await operatorLog(home, id(2), [{type:'cost-state', totalCostUSD:4, hasUnknownModelCost:false, startTime:2, modelUsage:{[opus]:{costUSD:3}, [sonnet]:{costUSD:1}}}])
  assert.equal(await total(), 6.15)
  await mkdir(join(home, '.claude', 'projects', '-operator'), {recursive:true})
  await appendFile(join(home, '.claude', 'projects', '-operator', id(9) + '.jsonl'),
    JSON.stringify({type:'cost-state', totalCostUSD:1, hasUnknownModelCost:false, startTime:9, modelUsage:{}}) + '\n')
  await write({...data, sessions:[...data.sessions, id(9)]})
  assert.equal(await total(), 7.15)
})
