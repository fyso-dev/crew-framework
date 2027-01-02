import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { liveLines, liveLogPosition, readLiveSince, readLiveText } from '../tools/live-log.mjs'
import { loadProjectConfig } from '../tools/project.mjs'
import { startHeartbeat } from '../tools/run-liveness.mjs'
import { capacity } from '../tools/wip.mjs'
import { writeLaunchRecord } from './operator.mjs'
import { recentLines } from './operator-task.mjs'
import { applyRetention, pruneOutcomes, retentionSettings, rotateLogs } from './retention.mjs'

const day = 24 * 3600_000
const settings = {doneJobs:500, doneDays:30, logBytes:64}

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-retention-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  const state = join(workspace,'.crew')
  for (const folder of ['scheduler/done','scheduler/claimed','flows','operator-chat'])
    await mkdir(join(state,folder),{recursive:true})
  return {workspace,state}
}

async function outcome(state, age, extra = {}) {
  const id = randomUUID()
  await writeFile(join(state,'scheduler','done',id + '.json'),
    JSON.stringify({id, status:'dispatched', finishedAt:new Date(Date.now() - age).toISOString(), ...extra}))
  return id
}
const outcomes = async state => (await readdir(join(state,'scheduler','done'))).map(name => name.slice(0,-5)).sort()

test('outcomes are limited by age and by count, oldest first', async t => {
  const {state} = await project(t)
  const old = await outcome(state,40 * day)
  const ids = []
  for (let age = 6; age >= 1; age--) ids.push(await outcome(state,age * day))
  assert.equal(await pruneOutcomes(state,{doneJobs:4, doneDays:30}),3)
  assert.deepEqual(await outcomes(state),ids.slice(2).sort())
  assert.ok(!(await outcomes(state)).includes(old))
})

test('evidence still in use, recent outcomes and unknown files are never removed', async t => {
  const {state} = await project(t)
  const [jobId,attempt,previous,completion,claimedId,series] =
    [randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID(),randomUUID()]
  for (const id of [jobId,attempt,previous,completion,claimedId])
    await writeFile(join(state,'scheduler','done',id + '.json'),
      JSON.stringify({id, status:'dispatched', finishedAt:new Date(Date.now() - 90 * day).toISOString()}))
  const occurrence = await outcome(state,90 * day,{seriesId:series})
  const recent = await outcome(state,60_000)
  const broken = randomUUID()
  await writeFile(join(state,'scheduler','done',broken + '.json'),'not json')
  const gone = await outcome(state,90 * day)
  await writeFile(join(state,'flows','open-1.json'),JSON.stringify({task:'open-1', status:'blocked', jobId,
    timeline:[{jobId:attempt, attemptId:attempt}], ciResume:{previousJobId:previous}}))
  await writeFile(join(state,'flows','done-1.json'),JSON.stringify({task:'done-1', status:'completed',
    completionJobs:[{jobId:completion, status:'queued'}]}))
  for (const id of [claimedId,series]) await writeFile(join(state,'scheduler','claimed',id + '.1.00000000.json'),'{}')

  assert.equal(await pruneOutcomes(state,{doneJobs:1, doneDays:30}),1)
  assert.deepEqual(await outcomes(state),[jobId,attempt,previous,completion,claimedId,occurrence,recent,broken].sort())
  assert.ok(!(await outcomes(state)).includes(gone))
})

test('a run that cannot be read stops pruning but not rotation', async t => {
  const {workspace,state} = await project(t)
  const old = await outcome(state,90 * day)
  await writeFile(join(state,'flows','broken-1.json'),'{')
  await writeFile(join(state,'operator-chat','task-lock-audit.jsonl'),'x'.repeat(17 * 1024 * 1024))
  await assert.rejects(applyRetention(state),/Invalid flow file/)
  assert.deepEqual(await outcomes(state),[old])
  assert.ok((await readdir(join(workspace,'.crew','operator-chat'))).includes('task-lock-audit.jsonl.1'))
})

test('retention settings have defaults and reject anything else', async t => {
  const {workspace,state} = await project(t)
  assert.deepEqual(retentionSettings(state),{doneJobs:500, doneDays:30, logBytes:16777216, backupCopies:10, backupDays:30})
  const config = retention => writeFile(join(state,'config.json'),JSON.stringify({name:'x', framework:'0.5.2', retention}))
  await config({doneDays:7})
  assert.deepEqual(retentionSettings(state),{doneJobs:500, doneDays:7, logBytes:16777216, backupCopies:10, backupDays:30})
  for (const bad of [[], 5, {doneJobs:0}, {doneDays:'7'}, {logBytes:1.5}, {other:1}]) {
    await config(bad)
    assert.throws(() => loadProjectConfig(workspace),/retention/,JSON.stringify(bad))
  }
})

test('logs rotate at the limit and keep one private previous segment', async t => {
  const {state} = await project(t)
  const live = join(state,'live.log'), audit = join(state,'operator-chat','task-lock-audit.jsonl')
  await writeFile(live,'short\n')
  await rotateLogs(state,settings)
  await assert.rejects(stat(join(state,'history','live.log.1')),{code:'ENOENT'})
  for (const round of ['first','second']) {
    await writeFile(live,round + 'x'.repeat(80) + '\n',{mode:0o600})
    await writeFile(audit,round + 'y'.repeat(80) + '\n',{mode:0o600})
    await rotateLogs(state,settings)
  }
  assert.equal(await readFile(live,'utf8'),'')
  assert.match(await readFile(join(state,'history','live.log.1'),'utf8'),/^second/)
  assert.match(await readFile(audit + '.1','utf8'),/^second/)
  for (const path of [live,join(state,'history','live.log.1'),audit + '.1'])
    assert.equal((await stat(path)).mode & 0o777,0o600,path)
  await appendFile(live,'after\n')
  assert.match(await readLiveText(state),/^second.*\nafter\n$/)
  assert.deepEqual((await recentLines(live)).slice(-1),['after'])
  assert.equal((await recentLines(live)).length,2)
})

test('a launch still finds its records after a rotation, and only its own', async t => {
  const {state} = await project(t)
  const live = join(state,'live.log')
  const earlier = '2020-01-01T00:00:00.000Z  t-1  requested_by=developer  claude-1  END exit=0 earlier\n'
  await writeFile(live,earlier,{mode:0o600})
  const launch = await liveLogPosition(state)
  const spawnedAt = new Date().toISOString()
  const own = spawnedAt + '  t-1  requested_by=developer  claude-1  START\n'
  await appendFile(live,own)
  await rotateLogs(state,settings)
  await appendFile(live,'later\n')
  assert.equal(await readLiveSince(state,launch),own + 'later\n')
  // Written before records carried the identity of their segment.
  const legacy = {liveLogOffset:launch.liveLogOffset, spawnedAt}
  const archive = join(state,'history','live.log.1')
  // Filesystem mtime can lag the wall-clock timestamp in the record.
  const slightlyEarlier = new Date(Date.parse(spawnedAt) - 2)
  await utimes(archive,slightlyEarlier,slightlyEarlier)
  assert.equal(await readLiveSince(state,legacy),own + 'later\n')
  // Written by an older Crew after the rotation: it refers to the current segment.
  await utimes(join(state,'history','live.log.1'),new Date('2020-06-01'),new Date('2020-06-01'))
  assert.equal(await readLiveSince(state,{liveLogOffset:0, spawnedAt}),'later\n')
  // Two rotations later the segment is gone.
  await writeFile(live,new Date().toISOString() + '  ' + 'z'.repeat(80) + '\n')
  await rotateLogs(state,settings)
  assert.equal(await readLiveSince(state,launch),null)
  assert.equal(await readLiveSince(state,{liveLogOffset:0, spawnedAt:'2019-01-01T00:00:00.000Z'}),null)
})

test('the latest lines include a launch left in the previous segment', async t => {
  const {state} = await project(t)
  const live = join(state,'live.log')
  await writeFile(live,'ETP-1 START\n',{mode:0o600})
  await rotateLogs(state,{...settings, logBytes:1})
  await appendFile(live,'ETP-1 END\npartial')
  assert.deepEqual(await liveLines(state,1024),['ETP-1 START','ETP-1 END'])
  // The oldest line is cut by the limit, so it is left out.
  assert.deepEqual(await liveLines(state,20),['ETP-1 END'])
})

test('rotation waits while a live run outside any flow started in the previous segment', async t => {
  const {state} = await project(t)
  const live = join(state,'live.log'), executionId = randomUUID()
  const execution = {executionId, time:new Date().toISOString(), session:'manual', agent:'developer', action:'claude-0a1b2c3d'}
  const line = text => `${new Date().toISOString()}  manual  requested_by=developer  claude-0a1b2c3d  ${text} execution=${executionId}\n`
  await mkdir(join(state,'sessions'))
  const stop = startHeartbeat(state,execution)
  let stopped = false
  t.after(() => { if (!stopped) stop() })
  await writeFile(live,line('START executor=process').replace(/^\S+/,execution.time),{mode:0o600})
  const config = {stage:4, developer:1, stages:{dev:'developer'}, fixed:[]}
  const second = async () => (await capacity(state,config,'other-1','developer')).verdict.ok
  await rotateLogs(state,settings)
  for (let round = 0; round < 2; round++) {
    await appendFile(live,'x'.repeat(80) + '\n')
    await rotateLogs(state,settings)
  }
  assert.equal(await second(),false)
  assert.match(await readFile(join(state,'history','live.log.1'),'utf8'),/START/)
  await appendFile(live,line('END exit=0'))
  stop()
  stopped = true
  await rotateLogs(state,settings)
  assert.doesNotMatch(await readFile(join(state,'history','live.log.1'),'utf8'),/START/)
  assert.equal(await second(),true)
})

test('rotation waits while a running stage still needs the previous segment', async t => {
  const {state} = await project(t)
  const live = join(state,'live.log'), sessionId = randomUUID(), jobId = randomUUID()
  await writeFile(live,'',{mode:0o600})
  await writeLaunchRecord(state,{ticket:'t-1', sessionId, flowJobId:jobId, ...await liveLogPosition(state)})
  await writeFile(live,'first' + 'x'.repeat(80) + '\n')
  await rotateLogs(state,settings)
  const run = status => writeFile(join(state,'flows','t-1.json'),
    JSON.stringify({task:'t-1', session:'t-1', sessionId, jobId, status}))
  await run('running')
  await writeFile(live,'second' + 'x'.repeat(80) + '\n')
  await rotateLogs(state,settings)
  assert.match(await readFile(join(state,'history','live.log.1'),'utf8'),/^first/)
  await run('blocked')
  await rotateLogs(state,settings)
  assert.match(await readFile(join(state,'history','live.log.1'),'utf8'),/^second/)
})
