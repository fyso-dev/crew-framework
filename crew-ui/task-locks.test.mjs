// Task locks: identity, proven-stale classification, safe cleanup, startup reconcile, races. Fake liveness is injected through
// `deps` so no real process is ever signalled; the dead pids come from short-lived children that really exited.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { alive } from './operator.mjs'
import { area, writeLaunchRecord } from './operator.mjs'
import { acquireLock, classifyLock, clearStaleTask, reconcileLocks, runningTask, staleRecords, taskLocks } from './task-locks.mjs'

const sid = n => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`
const started = 'Tue Dec 15 14:04:57 2026'
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
const files = async state => (await readdir(area(state)).catch(() => [])).sort()
const snapshot = async state => Object.fromEntries(await Promise.all((await files(state)).filter(name => !name.endsWith('.mutex')).map(async name => [name, await readFile(join(area(state), name), 'utf8').catch(() => 'dir')])))

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'crew-locks-'))
  const state = join(root, '.crew'); await mkdir(area(state), {recursive:true})
  return {root, state, cleanup: () => rm(root, {recursive:true, force:true, maxRetries:10, retryDelay:100})}
}
/** A pid that really existed and exited. */
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding:'utf8'}).stdout)
/** Fake liveness: `living` maps pid -> {started, command}. */
const world = living => ({isAlive: pid => pid in living, identity: async pid => living[pid] ?? null})
const put = (state, name, pid) => writeFile(join(area(state), name + '.lock'), String(pid))

test('a live task is denied, never released, and never signalled', async () => {
  const f = await setup()
  try {
    const pid = 4242, live = world({[pid]:{started, command:`bin/crew ETP-1 run -- claude-${sid(1).slice(0, 8)} claude --session-id ${sid(1)}`}})
    const held = await acquireLock(f.state, 'ETP-1', pid, 'ETP-1', {sessionId:sid(1), agent:'qa', model:'opus', cwd:'/w/ETP-1'}, live)
    assert.ok(held)
    const info = await classifyLock(f.state, 'ETP-1', live)
    assert.deepEqual([info.state, info.cause, info.legacy, info.sessionId, info.agent, info.cwd, info.started], ['alive', 'running', false, sid(1), 'qa', '/w/ETP-1', started])
    assert.equal(await acquireLock(f.state, 'ETP-1', 99, 'ETP-1', {}, live), null)
    const before = await snapshot(f.state)
    const result = await clearStaleTask(f.state, {ticket:'ETP-1', deps:live})
    assert.equal(result.status, 'denied'); assert.equal(result.locks[0].action, 'denied')
    assert.deepEqual(await snapshot(f.state), before)
    assert.equal(await runningTask(f.state, 'ETP-1', live), pid)
    // A holder that cannot be read is unknown, not stale: it is denied too.
    const murky = {isAlive: () => true, identity: async () => null}
    assert.deepEqual((await classifyLock(f.state, 'ETP-1', murky)).cause, 'process_unreadable')
    assert.equal((await clearStaleTask(f.state, {ticket:'ETP-1', deps:murky})).locks[0].action, 'denied')
    assert.equal(await acquireLock(f.state, 'ETP-1', 99, 'ETP-1', {}, murky), null)
  } finally { await f.cleanup() }
})

async function etendoExecFixture(t, resume = false) {
  const f = await setup()
  t.after(f.cleanup)
  const pid = 4242, ticket = 'ETP-12', session = sid(12)
  const root = join(f.root, 'worktrees', ticket)
  const settings = join(root, '.claude', 'settings.local.json')
  const label = 'claude-' + session.slice(0, 8)
  const flag = resume ? '--resume' : '--session-id'
  const args = `-p --model sonnet --permission-mode acceptEdits --mcp-config /fixture/mcp.json --allowedTools mcp__crew__crew_status --append-system-prompt fixture\ninstructions ${flag} ${session}`
  const launch = `bash ${join(f.root, 'bin', 'crew')} ${ticket} run -- ${label} claude ${args}`
  const installed = join(f.state, 'toolchain', 'node_modules', '.bin', 'crew')
  const afterExec = `node ${installed} run --state-root ${f.root} --cwd ${root} -- ${label} claude --settings ${settings} ${args}`
  const shell = {[process.pid]:{started, command:'node'}, [pid]:{started, command:launch}}
  const held = await acquireLock(f.state, ticket, process.pid, ticket, {sessionId:session, agent:'developer', model:'sonnet', cwd:root}, world(shell))
  assert.equal(await held.set(pid), true)
  const receipt = {ticket, sessionId:session, pid, started, cwd:root, worktree:root, root,
    adapter:'etendo', label, resume, agent:'developer', model:'sonnet', at:new Date().toISOString()}
  const current = command => world({[pid]:{started, command}})
  return {f, pid, ticket, session, root, settings, launch, afterExec, receipt, current, held}
}

test('an existing Etendo launcher lock still owns the same process after it execs the installed Crew CLI', async t => {
  const {f, pid, ticket, session, root, settings, launch, afterExec, receipt, current} = await etendoExecFixture(t)
  const check = command => classifyLock(f.state, ticket, current(command))
  assert.equal((await check(launch)).state, 'alive')
  assert.equal((await check(afterExec)).cause, 'command_mismatch')

  for (const changed of [{pid:pid + 1}, {started:'different'}, {cwd:f.root}, {worktree:f.root}, {root:f.root},
    {adapter:'generic'}, {label:'claude-other'}, {resume:true}]) {
    await writeLaunchRecord(f.state, {...receipt, ...changed})
    assert.equal((await check(afterExec)).cause, 'command_mismatch')
  }
  await writeLaunchRecord(f.state, receipt)

  const before = await snapshot(f.state)
  const [row] = await taskLocks(f.state, {ticket, deps:current(afterExec)})
  assert.deepEqual([row.state, row.cause, row.evidence.commandVerified], ['alive', 'running', true])
  assert.ok(!JSON.stringify(row).includes('instructions'))
  assert.equal((await clearStaleTask(f.state, {ticket, deps:current(afterExec)})).status, 'denied')

  for (const unrelated of [
    `other-command --session-id ${session}`,
    afterExec.replace(`--state-root ${f.root}`, `--state-root ${join(f.root, 'foreign')}`),
    afterExec.replace(` --cwd ${root}`, ` --cwd ${join(f.root, 'worktrees', 'ETP-99')}`),
    afterExec.replace(settings, join(root, 'unapproved.json')),
    afterExec.replace('acceptEdits', 'plan'),
    afterExec.replace('fixture\n', `fixture ${session}\n`).replace(`--session-id ${session}`, `--session-id ${sid(99)}`),
  ]) {
    const observed = await check(unrelated)
    assert.deepEqual([observed.state, observed.cause], ['unknown', 'command_mismatch'])
  }
  const recycled = await classifyLock(f.state, ticket, world({[pid]:{started:'Tue Dec 15 15:30:00 2026', command:afterExec}}))
  assert.deepEqual([recycled.state, recycled.cause], ['stale', 'pid_reused'])
  assert.deepEqual(await snapshot(f.state), before)
})

test('a native Etendo Factory launch keeps its verified lock after exec in a ticket repository', async t => {
  const {f, pid, ticket, session, root, receipt, current, held: previous} = await etendoExecFixture(t)
  await previous.release()
  const cwd = join(root, 'schema-forge')
  const args = `-- ${receipt.label} /opt/node /opt/crew/crew-ui/factory-stage.mjs --session-id ${session}`
  const launch = `/usr/bin/env bash ${join(f.root, 'bin', 'crew')} ${ticket} run ${args}`
  const installed = join(f.state, 'toolchain', 'node_modules', '.bin', 'crew')
  const afterExec = `node ${installed} run --state-root ${f.root} --cwd ${cwd} ${args}`
  const identities = world({[process.pid]:{started, command:'node'}, [pid]:{started, command:launch}})
  const held = await acquireLock(f.state, ticket, process.pid, ticket, {sessionId:session, cwd}, identities)
  assert.equal(await held.set(pid), true)
  const check = command => classifyLock(f.state, ticket, current(command))
  assert.equal((await check(afterExec)).cause, 'command_mismatch')
  await writeLaunchRecord(f.state, {...receipt,cwd,flowJobId:sid(13)})
  assert.equal((await check(afterExec)).state, 'alive')
  assert.equal((await check(afterExec.replace('/opt/crew/', '/other/'))).cause, 'command_mismatch')
  await writeLaunchRecord(f.state, {...receipt,cwd:root,flowJobId:sid(13)})
  assert.equal((await check(afterExec)).cause, 'command_mismatch')
})

test('a resumed Etendo session at the ticket root keeps its verified launcher lock', async t => {
  const {f, ticket, afterExec, receipt, current} = await etendoExecFixture(t, true)
  await writeLaunchRecord(f.state, receipt)
  const observed = await classifyLock(f.state, ticket, current(afterExec))
  assert.deepEqual([observed.state, observed.cause, observed.evidence.commandVerified], ['alive', 'running', true])
})

test('the ETP-5417 shape: a legacy pid-only lock with a matching launch record, process gone, is stale and enriched', async () => {
  const f = await setup()
  try {
    const pid = deadPid()
    await put(f.state, 'ETP-5417', pid)
    await writeLaunchRecord(f.state, {ticket:'ETP-5417', sessionId:sid(7), pid, started, cwd:'/w/ETP-5417/schema-forge', worktree:'/w/ETP-5417', agent:'qa', model:'opus', at:'2026-12-15T17:04:57.441Z'})
    // A record of another pid must not be used.
    await writeLaunchRecord(f.state, {ticket:'ETP-5417', sessionId:sid(8), pid:pid + 1, started, cwd:'/elsewhere', agent:'dev', model:'sonnet', at:'2026-12-15T18:00:00.000Z'})
    const info = await classifyLock(f.state, 'ETP-5417')
    assert.deepEqual([info.state, info.cause, info.legacy, info.pid, info.sessionId, info.agent, info.cwd, info.enrichedFrom], ['stale', 'pid_not_found', true, pid, sid(7), 'qa', '/w/ETP-5417/schema-forge', 'launch_record'])
    assert.equal(info.evidence.serverRestart, null)   // no recorded acquirer: a restart is not claimed
    assert.equal(await runningTask(f.state, 'ETP-5417'), null)
    // dry_run: a byte-identical state directory afterwards.
    const before = await snapshot(f.state)
    const dry = await clearStaleTask(f.state, {ticket:'ETP-5417', dryRun:true})
    assert.deepEqual([dry.status, dry.dry_run, dry.locks[0].action, dry.locks[0].cause], ['would_release', true, 'would_release', 'pid_not_found'])
    assert.deepEqual(await snapshot(f.state), before)
    // Other tickets are not touched.
    await put(f.state, 'ETP-9', deadPid())
    const real = await clearStaleTask(f.state, {ticket:'ETP-5417', by:'test'})
    assert.deepEqual([real.status, real.locks[0].action], ['released', 'released'])
    assert.ok(!(await files(f.state)).includes('ETP-5417.lock')); assert.ok((await files(f.state)).includes('ETP-9.lock'))
    const audit = await lines(join(area(f.state), 'task-lock-audit.jsonl'))
    assert.deepEqual(audit.map(line => [line.action, line.name, line.by, line.cause, line.sessionId]), [['released', 'ETP-5417', 'test', 'pid_not_found', sid(7)]])
    assert.equal((await readFile(join(area(f.state), 'stale-tasks', 'ETP-5417.json'), 'utf8')).includes('"status":"released"'), true)
    assert.equal((await clearStaleTask(f.state, {ticket:'ETP-5417'})).status, 'no_lock')
  } finally { await f.cleanup() }
})

test('a legacy pid-only lock whose pid exists is unknown (blocks, never released); malformed or unsafe locks are unknown at any age', async () => {
  const f = await setup()
  try {
    await put(f.state, 'ETP-2', process.pid)
    const info = await classifyLock(f.state, 'ETP-2')
    assert.deepEqual([info.state, info.cause, info.legacy], ['unknown', 'identity_unverified', true])
    assert.equal((await clearStaleTask(f.state, {ticket:'ETP-2'})).locks[0].action, 'denied')
    assert.equal(await acquireLock(f.state, 'ETP-2'), null)
    // Garbage proves no dead owner, however old: unknown, denied by clear, and it blocks a launch.
    await writeFile(join(area(f.state), 'ETP-3.lock'), 'not a pid')
    await utimes(join(area(f.state), 'ETP-3.lock'), new Date(Date.now() - 3600000), new Date(Date.now() - 3600000))
    assert.deepEqual([(await classifyLock(f.state, 'ETP-3')).state, (await classifyLock(f.state, 'ETP-3')).cause], ['unknown', 'invalid_lock'])
    assert.equal((await clearStaleTask(f.state, {ticket:'ETP-3'})).locks[0].action, 'denied')
    assert.equal(await acquireLock(f.state, 'ETP-3'), null)
    assert.equal(await readFile(join(area(f.state), 'ETP-3.lock'), 'utf8'), 'not a pid')
    // A directory or an oversized file in the lock's place is unsafe, not stale.
    await mkdir(join(area(f.state), 'ETP-4.lock'))
    await writeFile(join(area(f.state), 'ETP-5.lock'), '1'.repeat(500))
    for (const name of ['ETP-4', 'ETP-5']) assert.deepEqual([(await classifyLock(f.state, name)).state, (await classifyLock(f.state, name)).cause], ['unknown', 'unsafe_lock'])
    assert.ok((await clearStaleTask(f.state, {ticket:'ETP-4'})).locks.every(item => item.action === 'denied'))
  } finally { await f.cleanup() }
})

test('pid reuse is stale with its own cause, from the lock, the launch record or the lock age', async () => {
  const f = await setup()
  try {
    // 1. a lock with a recorded start time, the pid now belongs to another process
    const pid = 5151
    const first = world({[pid]:{started, command:`claude --session-id ${sid(1)}`}})
    await acquireLock(f.state, 'ETP-1', pid, 'ETP-1', {sessionId:sid(1)}, first)
    const reused = world({[pid]:{started:'Tue Dec 15 15:30:00 2026', command:'vim notes.txt'}})
    const one = await classifyLock(f.state, 'ETP-1', reused)
    assert.deepEqual([one.state, one.cause, one.evidence.recorded.started, one.evidence.live.started], ['stale', 'pid_reused', started, 'Tue Dec 15 15:30:00 2026'])
    assert.equal((await clearStaleTask(f.state, {ticket:'ETP-1', dryRun:true, deps:reused})).locks[0].action, 'would_release')
    // 2. a legacy lock reaches the same verdict through the launch record
    await put(f.state, 'ETP-2', pid)
    await writeLaunchRecord(f.state, {ticket:'ETP-2', sessionId:sid(2), pid, started, cwd:'/w', agent:'qa', model:'opus', at:'2026-12-15T17:00:00.000Z'})
    assert.equal((await classifyLock(f.state, 'ETP-2', reused)).cause, 'pid_reused')
    // 3. no record at all: a process that started well after the lock was last written cannot be its holder
    await put(f.state, 'ETP-3', pid)
    await utimes(join(area(f.state), 'ETP-3.lock'), new Date('2026-12-15T10:00:00'), new Date('2026-12-15T10:00:00'))
    assert.equal((await classifyLock(f.state, 'ETP-3', reused)).cause, 'pid_reused')
    // ...while a process that started before the write has no independent identity to confirm it: unknown, never alive.
    await utimes(join(area(f.state), 'ETP-3.lock'), new Date('2026-12-15T16:00:00'), new Date('2026-12-15T16:00:00'))
    assert.deepEqual([(await classifyLock(f.state, 'ETP-3', reused)).state, (await classifyLock(f.state, 'ETP-3', reused)).cause], ['unknown', 'identity_unverified'])
    // 4. same start time but a command line without the session: unknown, not stale
    const odd = world({[pid]:{started, command:'something else'}})
    assert.deepEqual([(await classifyLock(f.state, 'ETP-1', odd)).state, (await classifyLock(f.state, 'ETP-1', odd)).cause], ['unknown', 'command_mismatch'])
  } finally { await f.cleanup() }
})

test('a proven stale lock never blocks a new launch, and the old holder cannot remove the new lock', async () => {
  const f = await setup()
  try {
    const gone = deadPid()
    const old = await acquireLock(f.state, 'ETP-1', gone, 'ETP-1', {sessionId:sid(1), agent:'qa'}, world({[gone]:{started, command:'x'}}))
    const fresh = await acquireLock(f.state, 'ETP-1', process.pid, 'ETP-1', {sessionId:sid(2), agent:'dev'})
    assert.ok(fresh)
    assert.deepEqual((await classifyLock(f.state, 'ETP-1')).sessionId, sid(2))
    const audit = await lines(join(area(f.state), 'task-lock-audit.jsonl'))
    assert.deepEqual(audit.map(line => [line.action, line.by, line.sessionId]), [['reclaimed', 'acquire', sid(1)]])
    assert.deepEqual(await staleRecords(f.state), [])          // acknowledged by the reclaim
    // The previous handle neither releases nor re-sets the new holder's lock.
    await old.release()
    assert.equal(await old.set(1234), false)
    assert.equal((await classifyLock(f.state, 'ETP-1')).pid, process.pid)
    await fresh.release()
    assert.equal(await classifyLock(f.state, 'ETP-1'), null)
    // set after the lock was released does not bring it back.
    assert.equal(await fresh.set(process.pid), false)
    assert.equal(await classifyLock(f.state, 'ETP-1'), null)
  } finally { await f.cleanup() }
})

test('a damaged stale record or lock sidecar is kept when a new one takes its place', async t => {
  t.mock.method(console, 'error', () => {})
  const f = await setup()
  try {
    const truncated = '{"status":"sta'
    const records = join(area(f.state), 'stale-tasks')
    await mkdir(records)
    await writeFile(join(records, 'ETP-6.json'), truncated)
    await put(f.state, 'ETP-6', deadPid())
    await reconcileLocks(f.state, world({}))
    const bad = (await readdir(records)).find(name => name.startsWith('ETP-6.json.bad-'))
    assert.equal(await readFile(join(records, bad), 'utf8'), truncated)
    assert.deepEqual((await staleRecords(f.state)).map(record => record.name), ['ETP-6'])
    await writeFile(join(area(f.state), 'ETP-7.lockmeta.json'), truncated)
    await (await acquireLock(f.state, 'ETP-7', 7001, 'ETP-7', {}, world({}))).release()
    const sidecar = (await files(f.state)).find(name => name.startsWith('ETP-7.lockmeta.json.bad-'))
    assert.equal(await readFile(join(area(f.state), sidecar), 'utf8'), truncated)
  } finally { await f.cleanup() }
})

test('startup reconcile records only the shared stale locks and touches nothing else', async () => {
  const f = await setup()
  try {
    const gone = deadPid()
    const detached = world({}); const pid = 7001
    const mixed = world({[pid]:{started, command:`claude --session-id ${sid(5)}`}})
    // healthy detached session (alive), stale session, stale worktree creation, stale relocation, stale operator chat, task-agnostic lock
    await acquireLock(f.state, 'ETP-5', pid, 'ETP-5', {sessionId:sid(5)}, mixed)
    await put(f.state, 'ETP-6', gone); await put(f.state, 'worktree-ETP-6703', gone); await put(f.state, 'relocate-ETP-8', gone)
    await put(f.state, 'chat-project', gone); await put(f.state, 'project', gone)
    const before = await snapshot(f.state)
    const summary = await reconcileLocks(f.state, mixed)
    assert.deepEqual([summary.checked, summary.alive, summary.stale.sort(), summary.unknown], [4, ['ETP-5'], ['ETP-6', 'relocate-ETP-8', 'worktree-ETP-6703'], []])
    const after = await snapshot(f.state)
    for (const name of Object.keys(before)) assert.equal(after[name], before[name], name)   // every lock, including the healthy one, is byte-identical
    assert.deepEqual((await staleRecords(f.state)).map(record => record.name).sort(), ['ETP-6', 'relocate-ETP-8', 'worktree-ETP-6703'])
    const detectedAt = (await staleRecords(f.state))[0].detectedAt
    // Idempotent: the record and its audit line are kept, not duplicated, by a second scan or by status reads.
    await reconcileLocks(f.state, mixed); await taskLocks(f.state, {deps:mixed})
    assert.equal((await staleRecords(f.state)).length, 3); assert.equal((await staleRecords(f.state))[0].detectedAt, detectedAt)
    assert.equal((await lines(join(area(f.state), 'task-lock-audit.jsonl'))).length, 3)
    // The detached task keeps running; the stale one is listed with its evidence until it is acknowledged, but does not block a launch.
    assert.equal(await runningTask(f.state, 'ETP-5', mixed), pid); assert.equal(await runningTask(f.state, 'ETP-6', mixed), null)
    const listed = await taskLocks(f.state, {ticket:'ETP-6703', deps:mixed})
    assert.deepEqual(listed.map(item => [item.kind, item.state, item.cause]), [['create_worktree', 'stale', 'pid_not_found']])
    assert.ok(listed[0].detectedAt)
    assert.deepEqual((await clearStaleTask(f.state, {ticket:'ETP-6703', deps:mixed})).locks.map(item => item.action), ['released'])
    assert.equal((await staleRecords(f.state)).length, 2)
    // The task-agnostic locks were never inspected or removed.
    assert.ok((await files(f.state)).includes('chat-project.lock')); assert.ok((await files(f.state)).includes('project.lock'))
    void detached
  } finally { await f.cleanup() }
})

test('the server that acquired a lock is reported as restarted only with evidence', async () => {
  const f = await setup()
  try {
    const gone = deadPid()
    const holder = 8101
    const alive = world({[holder]:{started, command:'job'}})
    await acquireLock(f.state, 'worktree-ETP-4', holder, 'worktree-ETP-4', {}, {...alive, identity: async pid => pid === process.pid ? {started:'Tue Dec 15 10:00:00 2026', command:'node'} : alive.identity(pid)})
    // Holder gone while this very process (the acquirer) is the same: no restart is claimed.
    assert.equal((await classifyLock(f.state, 'worktree-ETP-4', world({}))).evidence.serverRestart, false)
    // Hand-written acquirer that no longer exists: restart proven.
    const metaPath = join(area(f.state), 'worktree-ETP-4.lockmeta.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8')); meta.owner = {pid:gone, started}
    await writeFile(metaPath, JSON.stringify(meta))
    const info = await classifyLock(f.state, 'worktree-ETP-4', world({}))
    assert.deepEqual([info.cause, info.evidence.serverRestart], ['pid_not_found', true])
  } finally { await f.cleanup() }
})

test('races: one acquirer wins over a stale lock, one clear releases it, a live lock is never lost', async () => {
  const f = await setup()
  try {
    await put(f.state, 'ETP-1', deadPid())
    const winners = (await Promise.all(Array.from({length:12}, () => acquireLock(f.state, 'ETP-1')))).filter(Boolean)
    assert.equal(winners.length, 1)
    assert.equal((await classifyLock(f.state, 'ETP-1')).token, winners[0].token)
    await winners[0].release()
    // Concurrent explicit clears of the same stale lock: exactly one releases it, nobody errors.
    await put(f.state, 'ETP-2', deadPid())
    const clears = await Promise.all(Array.from({length:8}, () => clearStaleTask(f.state, {ticket:'ETP-2'})))
    assert.equal(clears.filter(result => result.status === 'released').length, 1)
    assert.ok(clears.every(result => ['released', 'no_lock'].includes(result.status)))
    // Clear racing a launch: whoever wins, the new live lock survives and the audit is consistent.
    await put(f.state, 'ETP-3', deadPid())
    const [, launched] = await Promise.all([clearStaleTask(f.state, {ticket:'ETP-3'}), acquireLock(f.state, 'ETP-3')])
    const final = await classifyLock(f.state, 'ETP-3')
    assert.ok(launched); assert.equal(final.pid, process.pid); assert.equal(final.state, 'alive')
    // A clear can never release a lock that became alive between the check and the removal.
    await put(f.state, 'ETP-4', deadPid())
    const stale = await classifyLock(f.state, 'ETP-4')
    await writeFile(join(area(f.state), 'ETP-4.lock'), String(process.pid))
    assert.equal((await clearStaleTask(f.state, {ticket:'ETP-4'})).locks[0].action, 'denied')
    assert.equal(stale.state, 'stale'); assert.equal((await classifyLock(f.state, 'ETP-4')).state, 'unknown')
  } finally { await f.cleanup() }
})

test('clear_stale validates the ticket and reports each shared variant separately', async () => {
  const f = await setup()
  try {
    await assert.rejects(clearStaleTask(f.state, {ticket:'../x'}), {code:'invalid_ticket'})
    await assert.rejects(clearStaleTask(f.state, {}), {code:'invalid_ticket'})
    const gone = deadPid()
    await put(f.state, 'ETP-1', gone); await put(f.state, 'relocate-ETP-1', process.pid)
    const result = await clearStaleTask(f.state, {ticket:'ETP-1'})
    assert.equal(result.status, 'partial')
    assert.deepEqual(result.locks.map(item => [item.kind, item.action]), [['session', 'released'], ['relocate', 'denied']])
    assert.ok((await files(f.state)).includes('relocate-ETP-1.lock'))
  } finally { await f.cleanup() }
})

test('the public view never carries command lines, but the command identity is still checked', async () => {
  const f = await setup()
  try {
    const pid = 6161, command = `claude --session-id ${sid(4)} --mcp-config /secret/path/config.json`
    await acquireLock(f.state, 'ETP-4', pid, 'ETP-4', {sessionId:sid(4)}, world({[pid]:{started, command}}))
    const raw = await readFile(join(area(f.state), 'ETP-4.lockmeta.json'), 'utf8')
    assert.ok(!raw.includes('/secret/path'))                     // only a digest is stored
    for (const live of [world({[pid]:{started, command}}), world({[pid]:{started:'Tue Dec 15 15:00:00 2026', command}})]) {
      assert.ok(!JSON.stringify(await taskLocks(f.state, {deps:live})).includes('/secret/path'))
      assert.ok(!JSON.stringify(await clearStaleTask(f.state, {ticket:'ETP-4', dryRun:true, deps:live})).includes('/secret/path'))
    }
    // Same start time and session id on the command line, but a different command: not confirmed.
    const changed = world({[pid]:{started, command:command + ' --extra'}})
    assert.deepEqual([(await classifyLock(f.state, 'ETP-4', changed)).state, (await classifyLock(f.state, 'ETP-4', changed)).cause], ['unknown', 'command_mismatch'])
    assert.equal((await classifyLock(f.state, 'ETP-4', world({[pid]:{started, command}}))).state, 'alive')
  } finally { await f.cleanup() }
})

test('a legacy lock replaced while it is being cleared is rejected, not removed', async () => {
  const f = await setup()
  try {
    const gone = deadPid(), path = join(area(f.state), 'ETP-1.lock')
    await put(f.state, 'ETP-1', gone)
    let calls = 0
    // The second look at the lock (under the mutex) finds a different file with the same pid: another record, same text.
    const deps = {isAlive: pid => { if (++calls === 2) { renameSync(path, path + '.x'); writeFileSync(path, String(gone)); rmSync(path + '.x') } return alive(pid) }, identity: async () => null}
    const result = await clearStaleTask(f.state, {ticket:'ETP-1', deps})
    assert.deepEqual([result.status, result.locks[0].action], ['denied', 'changed'])
    assert.equal(await readFile(path, 'utf8'), String(gone))
    assert.deepEqual(await lines(join(area(f.state), 'task-lock-audit.jsonl')), [])
  } finally { await f.cleanup() }
})
