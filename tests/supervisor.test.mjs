import assert from 'node:assert/strict'
import { reference } from './fixtures/approved-reference.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, delimiter } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const verified = { status: 'verified', outcome: 'First check passed', evidence: 'Check A exited 0', next: 'Run check B', blocker: null }
const complete = { ...verified, status: 'complete', outcome: 'Goal verified', evidence: 'Check B exited 0' }
const blocked = { ...verified, status: 'blocked', evidence: 'Fixture unavailable', blocker: 'fixture', retryable: true }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-supervisor-'))
  const cleanup = []
  t.after(async () => {
    try {
      for (const callback of cleanup) await callback()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const state = join(root, 'state')
  const work = join(root, 'work')
  const other = join(root, 'other')
  const bin = join(root, 'bin')
  for (const directory of [state, work, other, bin]) mkdirSync(directory)
  const goal = join(state, '.crew/goal.md')
  const turns = join(root, 'turns')
  const env = { ...process.env, PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter),
    CREW_SESSION: 'SUPERVISE', CREW_AGENT: 'Stub', CREW_MODEL: 'test-model',
    STUB_ROOT: root, STUB_GOAL: goal }
  delete env.CREW_EVOLVING
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const dir = process.env.STUB_ROOT
const turnFile = path.join(dir, 'turns')
const turn = fs.existsSync(turnFile) ? Number(fs.readFileSync(turnFile)) : 0
fs.writeFileSync(path.join(dir, 'prompt-' + turn), fs.readFileSync(0, 'utf8'))
fs.writeFileSync(turnFile, String(turn + 1))
const step = JSON.parse(process.env.STUB_OUTCOMES)[turn]
if (!step || step.fail) process.exit(7)
if (step.goal) fs.writeFileSync(process.env.STUB_GOAL, step.goal)
if (step.summary) fs.writeFileSync('summary.md', step.summary)
function finish() {
  const stream = process.env.STUB_STREAM
  const reply = () => console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(step) } }))
  const end = () => console.log(JSON.stringify({ type: 'turn.completed', usage: { output_tokens: 4 } }))
  if (stream !== 'too-early') reply()
  end()
  if (stream === 'duplicate-end') end()
  if (stream === 'later-message' || stream === 'too-early') reply()
  if (stream === 'new-turn') console.log(JSON.stringify({ type: 'turn.started' }))
}
if (step.hold) {
  fs.writeFileSync(path.join(dir, 'worker'), JSON.stringify({ pid: process.pid, runner: process.ppid }))
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(dir, 'release'))) return
    clearInterval(timer)
    finish()
  }, 20)
} else finish()
`, { mode: 0o755 })
  const args = (command, flags) => [cli, command, '--state-root', state, ...flags]
  const init = spawnSync(process.execPath, args('init', []), { cwd: work, env, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  writeFileSync(goal, 'Agreed fixture goal\n')
  const file = reference(state, work)
  reference(state, other)
  const options = (steps, cwd = work, overrides = {}) =>
    ({ cwd, env: { ...env, STUB_OUTCOMES: JSON.stringify(steps), ...overrides }, timeout: 3000 })
  return {
    root, other, work, state, file, cleanup,
    run: (steps, flags = ['--supervise', '4'], cwd, overrides) =>
      spawnSync(process.execPath, args('evolve', flags), { ...options(steps, cwd, overrides), encoding: 'utf8' }),
    start: steps => spawn(process.execPath, args('evolve', ['--supervise', '4']),
      { ...options(steps), stdio: 'ignore' }),
    count: () => existsSync(turns) ? Number(readFileSync(turns)) : 0,
    prompt: index => readFileSync(join(root, 'prompt-' + index), 'utf8'),
    records: () => readFileSync(join(state, '.crew/history/tasks.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map(JSON.parse),
    proposal: id => readFileSync(join(state, '.crew/proposals', id + '.md'), 'utf8'),
  }
}

test('supervisor continues from verified evidence in the same goal and session', t => {
  const fx = fixture(t)
  const first = fx.run([{ ...verified, lesson: { scope: 'local', text: 'Run check A before check B' } }], [])
  assert.equal(first.status, 2, first.stderr)
  const [previous] = fx.records()
  const run = fx.run([null, { ...complete, reuses: [previous.id] }])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /stopped: complete \(1 turn/)
  assert.match(fx.prompt(1), /Check A exited 0/)
  assert.deepEqual(fx.records().map(record => record.evolution.session), ['SUPERVISE', 'SUPERVISE'])
  assert.deepEqual(fx.records().map(record => record.evolution.goal), [previous.evolution.goal, previous.evolution.goal])
  assert.deepEqual(fx.records().at(-1).reuses, [previous.id])
  assert.equal(fx.records().at(-1).evolution.usage.output_tokens, 4)
  assert.equal(fx.run([]).status, 0)
  assert.equal(fx.count(), 2)
})

test('supervisor never accepts a response from outside the completed turn', t => {
  for (const stream of ['too-early','duplicate-end','later-message','new-turn']) {
    const fx = fixture(t)
    const run = fx.run([complete],['--supervise','1'],fx.work,{STUB_STREAM:stream})
    assert.equal(run.status,1,stream + ' ' + run.stdout)
    const [record] = fx.records()
    assert.equal(record.status,'blocked')
    assert.equal(record.evolution.blocker,'model-turn-failed')
    assert.equal(record.evolution.acceptance,undefined)
    assert.equal(fx.count(),1)
  }
})

test('only accepted evolution lessons leave the original goal and session', t => {
  for (const item of [blocked,verified,complete]) {
    const fx = fixture(t)
    const lesson = {scope:'local',text:'Check exact bytes before shipping the sample.'}
    const accepted = item.status==='complete'
    const code = accepted ? 0 : 2
    assert.equal(fx.run([{...item,lesson}],['--supervise','1']).status,code)
    const [source] = fx.records()
    const lookup = spawnSync(process.execPath,[cli,'recall','--state-root',fx.state,'shipping'],
      {cwd:fx.work,encoding:'utf8'})
    assert.equal(lookup.status,0,lookup.stderr)
    assert.deepEqual(JSON.parse(lookup.stdout).map(row=>row.id),accepted ? [source.id] : [],item.status)
    const next = fx.run([null,{...complete,reuses:[source.id]}],['--supervise','1'],fx.work,{CREW_SESSION:'OTHER'})
    assert.equal(next.status,accepted ? 0 : 1,next.stdout)
    const [,result] = fx.records()
    assert.equal(result.status,accepted ? 'resolved' : 'blocked')
    if (!accepted) assert.equal(result.evolution.blocker,'invalid-outcome')
  }
})

test('one supervised invocation reaches the same two checkpoints as two one-shot invocations', t => {
  const baseline = fixture(t)
  const supervised = fixture(t)
  const steps = [verified, complete]
  assert.equal(baseline.run(steps, []).status, 2)
  assert.equal(baseline.count(), 1)
  assert.equal(baseline.run(steps, []).status, 0)
  const run = supervised.run(steps)
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /stopped: complete \(2 turns/)
  const checkpoints = fx => fx.records().map(record => [record.evolution.status, record.evidence])
  assert.deepEqual(checkpoints(supervised), checkpoints(baseline))
  assert.equal(supervised.count(), baseline.count())
})

test('supervisor uses one local contribution authorization and continues after the draft', t => {
  const fx = fixture(t)
  const run = fx.run([{ ...verified, lesson: { scope: 'candidate', text: 'Compare both fixtures' },
    summary: 'Checks passed in two independent fixtures.' }, complete],
  ['--supervise', '3', '--contribute', 'summary.md'])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /stopped: complete \(2 turns/)
  assert.match(fx.proposal(fx.records()[0].id), /Checks passed in two independent fixtures/)
  assert.doesNotMatch(fx.prompt(1), /authorized this literal summary destination/)
})

for (const [reason, steps, count, code, flags] of [
  ['no-progress', [verified, { ...verified, outcome: 'Reworded', evidence: '  Check  A exited 0 ' }, complete], 2, 2],
  ['repeat-blocker', [blocked, { ...blocked, evidence: 'Alternate fixture check failed' }, complete], 2, 2],
  ['blocked', [{ ...blocked, retryable: false }, complete], 1, 2],
  ['error', [{ fail: true }, complete], 1, 1],
  ['goal-changed', [{ ...verified, goal: 'Updated fixture goal' }, complete], 1, 2],
  ['budget', [verified, complete], 1, 2, ['--supervise', '1']],
]) {
  test('supervisor stops on ' + reason, t => {
    const fx = fixture(t)
    const run = fx.run(steps, flags)
    assert.equal(run.status, code, run.stderr)
    assert.match(run.stdout, new RegExp('stopped: ' + reason))
    assert.equal(fx.count(), count)
    if (reason === 'goal-changed') assert.equal(fx.records().at(-1).evolution.blocker, 'goal-changed')
  })
}

test('supervisor reports a retryable blocker when no more turns are authorized', t => {
  const fx = fixture(t)
  const run = fx.run([blocked], ['--supervise', '1'])
  assert.equal(fx.count(), 1)
  assert.equal(fx.records().at(-1).evolution.status, 'blocked')
  assert.equal(run.status, 2, run.stderr)
  assert.match(run.stdout, /stopped: blocked/)
})

test('supervisor can recover from a retryable blocker within the authorized budget', t => {
  const fx = fixture(t)
  const run = fx.run([blocked, complete], ['--supervise', '2'])
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /stopped: complete/)
  assert.deepEqual(fx.records().map(record => record.evolution.status), ['blocked', 'complete'])
})

const repeatedComplete = { ...complete, evidence: '  Check  A exited 0 ' }

test('supervisor rejects completion that repeats earlier verification evidence', t => {
  const fx = fixture(t)
  const run = fx.run([verified, repeatedComplete], ['--supervise', '2'])
  assert.equal(fx.count(), 2)
  assert.equal(run.status, 2, run.stderr)
  assert.match(run.stdout, /stopped: no-progress/)
  assert.deepEqual(fx.records().map(record => record.evolution.status), ['verified', 'blocked'])
})

test('supervisor rejects completion that repeats evidence from an earlier invocation', t => {
  const fx = fixture(t)
  assert.equal(fx.run([verified], ['--supervise', '1']).status, 2)
  const run = fx.run([null, repeatedComplete], ['--supervise', '1'])
  assert.equal(run.status, 2, run.stderr)
  assert.match(run.stdout, /stopped: no-progress/)
  assert.deepEqual(fx.records().map(record => record.evolution.status), ['verified', 'blocked'])
})

test('completion needs a current operator reference even when the worker claims success', t => {
  for (const mode of ['no-reference', 'no-output', 'wrong-bytes', 'different-goal', 'alias']) {
    const fx = fixture(t)
    const cfg = join(fx.state, '.crew/config.json')
    if (mode === 'no-reference') writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg)), evolution: {} }))
    if (mode === 'no-output') rmSync(fx.file)
    if (mode === 'wrong-bytes') writeFileSync(fx.file, 'different result')
    if (mode === 'different-goal') writeFileSync(join(fx.state, '.crew/goal.md'), 'Another objective')
    if (mode === 'alias') linkSync(fx.file, join(fx.work, 'other.txt'))
    const run = fx.run([{ ...complete, proof: 'worker provided', acceptance: { approved: true } }])
    assert.equal(run.status, 2, mode + run.stdout)
    assert.doesNotMatch(run.stdout, /stopped: complete/)
    assert.equal(fx.records().at(-1)?.status, 'blocked')
    assert.match(fx.records().at(-1).evolution.blocker, /acceptance/)
  }
})

test('replay rechecks current files, goal proof and workspace without another worker', t => {
  const fx = fixture(t)
  assert.equal(fx.run([complete]).status, 0)
  const [row] = fx.records()
  assert.match(row.evolution.acceptance.proof, /^[a-f0-9]{64}$/)
  assert.equal(row.evolution.acceptance.attempt, row.id)
  assert.equal(fx.run([]).status, 0)
  reference(fx.state, fx.other)
  assert.equal(fx.run([], [], fx.other).status, 2)
  writeFileSync(fx.file, 'changed')
  assert.equal(fx.run([]).status, 2)
  writeFileSync(fx.file, 'expected result\n')
  delete row.evolution.acceptance
  writeFileSync(join(fx.state, '.crew/history/tasks.jsonl'), JSON.stringify(row))
  assert.equal(fx.run([]).status, 2, 'legacy declaration alone is insufficient')
  assert.equal(fx.count(), 1)
})

test('one-shot checkpoints stay pending and cannot close on duplicate evidence', t => {
  const fx = fixture(t)
  const run = fx.run([verified], [])
  assert.equal(run.status, 2)
  assert.equal(fx.records()[0].status, 'checkpoint')
  assert.equal(fx.run([null, repeatedComplete], []).status, 2)
  assert.equal(fx.records().at(-1).evolution.blocker, 'no-progress')
  const report = spawnSync(process.execPath, [cli, 'report', '--state-root', fx.state], { cwd:fx.work, encoding:'utf8' })
  assert.equal(report.status, 0)
  assert.match(report.stdout, /resolved 0 · blocked 1 · checkpoints 1/)
})

test('invalid supervisor budgets fail before starting a worker', t => {
  const fx = fixture(t)
  for (const budget of ['0', '1.5', '101', 'NaN']) {
    const run = fx.run([complete], ['--supervise', budget])
    assert.equal(run.status, 1)
    assert.match(run.stderr, /1.*100/)
  }
  assert.equal(fx.count(), 0)
})

test('both modes exclude another worktree even after a runner crash until its worker exits', async t => {
  const fx = fixture(t)
  const first = fx.start([{ ...verified, hold: true }, complete])
  const closed = once(first, 'close')
  fx.cleanup.push(async () => {
    writeFileSync(join(fx.root, 'release'), '')
    await closed
  })
  const workerFile = join(fx.root, 'worker')
  for (let tries = 0; tries < 100 && !existsSync(workerFile) && first.exitCode === null; tries++) await delay(20)
  assert.ok(existsSync(workerFile), 'first worker started')
  const second = fx.run([null, complete], [], fx.other, { CREW_SESSION: 'OTHER' })
  assert.equal(second.status, 2, second.stderr)
  assert.match(second.stderr, /already running/)
  assert.equal(fx.count(), 1)
  const { pid, runner } = JSON.parse(readFileSync(workerFile))
  process.kill(runner, 'SIGKILL')
  assert.deepEqual(await closed, [1, null])
  const orphan = fx.run([null, complete], ['--supervise', '2'], fx.other, { CREW_SESSION: 'OTHER' })
  assert.equal(orphan.status, 2, orphan.stderr)
  assert.match(orphan.stderr, /already running/)
  assert.equal(fx.count(), 1)
  process.kill(pid, 'SIGKILL')
  let retry
  for (let tries = 0; tries < 20; tries++) {
    retry = fx.run([null, complete], [], fx.other, { CREW_SESSION: 'OTHER' })
    if (retry.status !== 2) break
    await delay(20)
  }
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(fx.count(), 2)
})

test('supervised stop is logged by autopilot', t => {
  const fx = fixture(t)
  const run = fx.run([complete], ['--supervise', '4'], undefined, { CREW_AGENT: 'tester' })
  assert.equal(run.status, 0, run.stderr)
  const log = readFileSync(join(fx.root, 'state/.crew/sessions/SUPERVISE.log'), 'utf8')
  assert.match(log, /  autopilot  evolve  Evolution supervisor stopped: complete \(1 turn\)\./)
  assert.doesNotMatch(log, /tester {2}evolve {2}Evolution supervisor stopped/)
})
