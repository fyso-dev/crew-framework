import { test } from 'node:test'
import { readHeartbeats, startHeartbeat } from '../tools/run-liveness.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-session-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  return cwd
}
function run(cwd, ...args) {
  const env = { ...process.env, CREW_SESSION: 'run-1', CREW_AGENT: 'Luna' }
  delete env.CREW_MODEL
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env })
}
function runAs(cwd, model, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, CREW_SESSION: 'run-1', CREW_AGENT: 'Luna', CREW_MODEL: model } })
}
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim()
}

test('the initial heartbeat uses the same clock as START, including on a lagging filesystem', async t => {
  const state = project(t)
  mkdirSync(join(state, 'sessions'))
  const now = Date.now() + 2000
  t.mock.method(Date, 'now', () => now)
  const event = {executionId:'one', time:new Date(now).toISOString(), session:'clock', agent:'worker', action:'test', text:'START check'}
  const stop = startHeartbeat(state, event)
  try {
    await readHeartbeats(state, [event])
    assert.equal(event.live, true)
  } finally { stop() }
})

test('init is idempotent and migrates task history', t => {
  const cwd = project(t), history = JSON.stringify({ id: 'old', task: 'Old task', status: 'resolved', evidence: 'verified', agents: { Luna: null }, lesson: null, reuses: [] }) + '\n'
  mkdirSync(join(cwd, '.crew'))
  writeFileSync(join(cwd, '.crew/tasks.jsonl'), history)
  assert.equal(run(cwd, 'init').status, 0)
  const config = readFileSync(join(cwd, '.crew/config.json'), 'utf8')
  assert.equal(readFileSync(join(cwd, '.crew/history/tasks.jsonl'), 'utf8'), history)
  assert.equal(run(cwd, 'init').status, 0)
  assert.equal(readFileSync(join(cwd, '.crew/config.json'), 'utf8'), config)
  assert.equal(readFileSync(join(cwd, '.crew/history/tasks.jsonl'), 'utf8'), history)
  assert.match(run(cwd, 'report').stdout, /Old task · Luna \(USD unknown\)/)
})

test('report shows each task agent USD value or its unknown state', t => {
  const cwd = project(t)
  assert.equal(run(cwd, 'init').status, 0)
  const records = [
    { id: 'priced', task: 'Measured work', status: 'resolved', evidence: 'Invoice record', agents: { Luna: 0.125 }, lesson: null, reuses: [] },
    { id: 'unpriced', task: 'Unpriced work', status: 'blocked', evidence: 'No provider record', agents: { Sol: null }, lesson: null, reuses: [] },
  ]
  writeFileSync(join(cwd, '.crew/history/tasks.jsonl'), records.map(JSON.stringify).join('\n') + '\n')
  const result = run(cwd, 'report')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /priced · resolved · Measured work · Luna \(USD 0\.125\)/)
  assert.match(result.stdout, /unpriced · blocked · Unpriced work · Sol \(USD unknown\)/)
})

test('run logs lifecycle without command output or arguments and preserves failure status', t => {
  const cwd = project(t)
  assert.equal(run(cwd, 'init').status, 0)
  const result = runAs(cwd, 'gpt-6-luna', 'run', 'verify', process.execPath, '-e', "process.stdout.write('secret-output'); process.exit(7)", 'secret-argument')
  assert.equal(result.status, 7)
  assert.equal(runAs(cwd, 'gpt-6-luna', 'run', 'shell', '/bin/sh', '-c', 'exit 0').status, 0)
  const session = readFileSync(join(cwd, '.crew/sessions/run-1.log'), 'utf8')
  const live = readFileSync(join(cwd, '.crew/live.log'), 'utf8')
  for (const log of [session, live]) {
    assert.match(log, /requested_by=Luna  verify  START executor=node model=gpt-6-luna/)
    assert.match(log, /requested_by=Luna  verify  FAIL exit=7 .* executor=node model=gpt-6-luna/)
    assert.match(log, /requested_by=Luna  shell  START executor=process model=gpt-6-luna/)
    assert.match(log, /requested_by=Luna  shell  END exit=0 .* executor=process model=gpt-6-luna/)
    assert.doesNotMatch(log, /secret-output|secret-argument/)
  }
  assert.equal(run(cwd, 'run', 'default-model', process.execPath, '-e', 'process.exit(0)').status, 0)
  assert.match(readFileSync(join(cwd, '.crew/live.log'), 'utf8'), /requested_by=Luna  default-model  START executor=node model=unknown/)
  assert.notEqual(runAs(cwd, '../bad', 'run', 'invalid-model', process.execPath, '-e', 'process.exit(0)').status, 0)
})

test('rejects path traversal session identifiers', t => {
  const cwd = project(t)
  assert.equal(run(cwd, 'init').status, 0)
  const result = spawnSync(process.execPath, [cli, 'report'], { cwd, encoding: 'utf8', env: { ...process.env, CREW_SESSION: '../escape' } })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Invalid session/)
})

test('say logs sanitized argument and stdin messages with validated model', t => {
  const cwd = project(t)
  assert.equal(run(cwd, 'init').status, 0)
  assert.equal(run(cwd, 'say', 'public\ntext').status, 0)
  const stdin = spawnSync(process.execPath, [cli, 'say'], { cwd, input: 'from stdin\n', encoding: 'utf8', env: { ...process.env, CREW_SESSION: 'run-1', CREW_AGENT: 'Luna', CREW_MODEL: 'gpt-6-luna' } })
  assert.equal(stdin.status, 0)
  const live = readFileSync(join(cwd, '.crew/live.log'), 'utf8')
  assert.match(live, /Luna  say  MODEL unknown MESSAGE public text/)
  assert.match(live, /Luna  say  MODEL gpt-6-luna MESSAGE from stdin/)
  assert.equal((live.match(/MESSAGE /g) ?? []).length, 2)
  const invalid = spawnSync(process.execPath, [cli, 'say', 'hidden'], { cwd, encoding: 'utf8', env: { ...process.env, CREW_SESSION: 'run-1', CREW_AGENT: 'Luna', CREW_MODEL: '../bad' } })
  assert.notEqual(invalid.status, 0)
  assert.doesNotMatch(readFileSync(join(cwd, '.crew/live.log'), 'utf8'), /MESSAGE hidden/)
})

test('listen forwards completed agent messages and ignores other events', t => {
  const cwd = project(t)
  assert.equal(run(cwd, 'init').status, 0)
  const events = [
    { type: 'item.completed', item: { type: 'reasoning', text: 'private reasoning' } },
    { type: 'item.completed', item: { type: 'tool_call', text: 'private tool' } },
    { type: 'item.started', item: { type: 'agent_message', text: 'not completed' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'public\nreply' } },
  ].map(JSON.stringify).join('\n') + '\nnot-json\nnull\n'
  const result = spawnSync(process.execPath, [cli, 'listen'], { cwd, input: events, encoding: 'utf8', env: { ...process.env, CREW_SESSION: 'run-1', CREW_AGENT: 'Luna', CREW_MODEL: 'gpt-6-luna' } })
  assert.equal(result.status, 0)
  const live = readFileSync(join(cwd, '.crew/live.log'), 'utf8')
  assert.match(live, /MODEL gpt-6-luna MESSAGE public reply/)
  assert.doesNotMatch(live, /private reasoning|private tool|not completed/)
  assert.equal((live.match(/MESSAGE /g) ?? []).length, 1)
})

test('records changed commit HEAD and verifies exact origin branch publication', t => {
  const root = project(t), cwd = join(root, 'repo'), remote = join(root, 'remote.git')
  mkdirSync(cwd)
  git(root, 'init', '--bare', remote)
  git(cwd, 'init', '-b', 'main')
  git(cwd, 'config', 'user.name', 'Test Agent')
  git(cwd, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(cwd, 'tracked.txt'), 'initial\n')
  git(cwd, 'add', 'tracked.txt')
  git(cwd, 'commit', '-m', 'initial')
  git(cwd, 'remote', 'add', 'origin', remote)
  assert.equal(run(cwd, 'init').status, 0)

  const committed = run(cwd, 'run', 'commit', 'git', 'commit', '--allow-empty', '-m', 'secret-commit-message')
  assert.equal(committed.status, 0)
  const sha = git(cwd, 'rev-parse', 'HEAD')
  let live = readFileSync(join(cwd, '.crew/live.log'), 'utf8')
  assert.match(live, new RegExp('COMMIT ' + sha))
  assert.doesNotMatch(live, /secret-commit-message/)
  const count = (live.match(/COMMIT /g) ?? []).length
  assert.notEqual(run(cwd, 'run', 'commit', 'git', 'commit', '-m', 'no-change').status, 0)
  assert.equal((readFileSync(join(cwd, '.crew/live.log'), 'utf8').match(/COMMIT /g) ?? []).length, count)

  const rejection = expected => {
    const result = run(cwd, 'verify-push')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, expected)
    assert.doesNotMatch(result.stderr, /private-origin/)
    assert.doesNotMatch(readFileSync(join(cwd, '.crew/live.log'), 'utf8'), /PUBLISHED /)
  }
  rejection(/Remote branch was not found/)
  git(cwd, 'remote', 'set-url', 'origin', join(root, 'private-origin'))
  rejection(/Could not read origin/)
  git(cwd, 'remote', 'set-url', 'origin', remote)
  git(cwd, 'push', 'origin', 'HEAD~1:refs/heads/main')
  rejection(/Remote branch does not match local HEAD/)
  git(cwd, 'push', '-u', 'origin', 'main')
  assert.equal(run(cwd, 'verify-push').status, 0)
  live = readFileSync(join(cwd, '.crew/live.log'), 'utf8')
  assert.match(live, new RegExp('PUBLISHED ' + sha + ' branch=main'))
})
