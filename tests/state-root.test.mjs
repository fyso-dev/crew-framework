import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveStateRoot } from '../tools/state-root.mjs'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const execute = promisify(execFile)
const env = { ...process.env, CREW_SESSION: 'shared-session', CREW_AGENT: 'Worker', CREW_MODEL: 'test-model' }
const read = path => readFileSync(path, 'utf8')

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'crew-state-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const shared = join(root, 'shared')
  const first = join(root, 'first')
  const second = join(root, 'second')
  for (const directory of [shared, first, second]) mkdirSync(directory)
  return { root, shared, first, second }
}

function cliResult(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' })
}

function run(cwd, ...args) {
  const result = cliResult(cwd, ...args)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

test('resolves an explicit relative state root against the invocation directory', t => {
  const { root, shared, first } = fixture(t)
  run(first, 'init', '--state-root', '../shared')
  assert.equal(resolveStateRoot('./shared', root), shared)
  assert.equal(JSON.parse(run(first, 'status', '--state-root', '../shared')).stateRoot, shared)
  assert.equal(existsSync(join(first, '.crew')), false)
})

test('rejects empty, missing, malformed, and unsafe explicit project state', t => {
  const { root, shared, first } = fixture(t)
  assert.throws(() => resolveStateRoot('', root), /non-empty path/)
  assert.throws(() => resolveStateRoot('missing', root), /does not exist/)
  assert.notEqual(cliResult(first, 'init', '--state-root', '../missing').status, 0)
  const crew = join(shared, '.crew')
  mkdirSync(crew)
  assert.throws(() => resolveStateRoot(shared), /not initialized/)
  const config = join(crew, 'config.json')
  writeFileSync(config, '{broken')
  assert.throws(() => resolveStateRoot(shared), /Invalid JSON/)
  writeFileSync(config, '{"name":"project","framework":"latest"}')
  assert.throws(() => resolveStateRoot(shared), /semantic version/)
  writeFileSync(config, '{"name":"project","framework":"0.2.1","purpose":false}')
  assert.throws(() => resolveStateRoot(shared), /purpose must be text/)
  writeFileSync(config, '{"name":"project","framework":"0.2.1"}')
  symlinkSync(shared, join(first, 'alias'))
  assert.throws(() => resolveStateRoot('alias', first), /Unsafe project state directory/)
  symlinkSync(crew, join(first, '.crew'))
  assert.notEqual(cliResult(root, 'init', '--state-root', 'first').status, 0)
  symlinkSync(crew, join(crew, 'history'))
  assert.throws(() => resolveStateRoot(shared), /Unsafe project state directory/)
  rmSync(join(crew, 'history'))
  rmSync(config)
  symlinkSync(join(crew, 'missing'), config)
  assert.throws(() => resolveStateRoot(shared), /Unsafe file/)
  assert.equal(existsSync(join(crew, 'live.log')), false)
})

test('uses shared history, roles, knowledge and proposals from two Git worktrees', t => {
  const { first, second, shared } = fixture(t)
  git(first, 'init')
  git(first, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'base')
  git(first, 'worktree', 'add', '--detach', second)
  run(first, 'init', '--state-root', '../shared', 'Shared project')
  run(second, 'init', 'Separate project')
  const task = { id: 'shared-lesson', task: 'Shared task', status: 'resolved', evidence: 'Two worktrees',
    agents: { Worker: null }, lesson: { scope: 'candidate', text: 'Share explicit state' }, reuses: [] }
  const sharedHistory = join(shared, '.crew/history/tasks.jsonl')
  writeFileSync(sharedHistory, JSON.stringify(task) + '\n')
  writeFileSync(join(shared, '.crew/agents/Worker.md'), 'Shared role')
  writeFileSync(join(shared, '.crew/knowledge/note.md'), 'Shared knowledge')
  for (const cwd of [first, second]) {
    assert.match(run(cwd, 'report', '--state-root', '../shared'), /Shared task/)
    assert.equal(JSON.parse(run(cwd, 'recall', '--state-root', '../shared', 'shared'))[0].id, task.id)
    const js = "const read = require('node:fs').readFileSync; const root = process.env.CREW_STATE_ROOT; for (const entry of ['agents/Worker.md', 'knowledge/note.md']) console.log(read(root + '/.crew/' + entry, 'utf8'))"
    assert.equal(run(cwd, 'run', '--state-root', '../shared', 'context', process.execPath, '-e', js), 'Shared role\nShared knowledge\n')
    run(cwd, 'say', '--state-root', '../shared', `Shared from ${cwd === first ? 'first' : 'second'}`)
  }
  for (const file of ['live.log', 'sessions/shared-session.log']) {
    const log = read(join(shared, '.crew', file))
    assert.match(log, /Shared from first/)
    assert.match(log, /Shared from second/)
  }
  const privateLog = read(join(second, '.crew/live.log'))
  assert.doesNotMatch(privateLog, /Shared from/)
  assert.doesNotMatch(run(second, 'report'), /Shared task/)
  assert.equal(existsSync(join(first, '.crew')), false)
  writeFileSync(join(second, 'summary.md'), 'Validated workflow for a shared project.')
  const rejected = cliResult(second, 'contribute', '--state-root', '../shared', task.id, sharedHistory)
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /private Crew state/)
  const proposal = run(second, 'contribute', '--state-root', '../shared', task.id, 'summary.md').trim()
  assert.equal(proposal, join(shared, '.crew/proposals/shared-lesson.md'))
  assert.match(read(proposal), /Validated workflow/)
  assert.doesNotMatch(read(proposal), /Shared task|Shared role|Shared knowledge/)
  assert.equal(existsSync(join(second, '.crew/proposals')), false)
})

test('keeps run arguments literal and records the commit from the selected code cwd', t => {
  const { first, second, shared } = fixture(t)
  run(first, 'init', '--state-root', '../shared')
  git(second, 'init')
  const args = ['--cwd', 'a value', '--state-root', 'a private path', '--']
  const code = 'console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) }))'
  const output = run(first, 'run', '--state-root', '../shared', '--cwd', '../second', 'check-args', process.execPath, '-e', code, '--', ...args)
  assert.deepEqual(JSON.parse(output), { cwd: second, args })
  const implicit = run(first, 'run', '--state-root', '../shared', 'default', process.execPath, '-e', code)
  assert.deepEqual(JSON.parse(implicit), { cwd: first, args: [] })
  git(second, 'config', 'user.name', 'Test')
  git(second, 'config', 'user.email', 'test@example.invalid')
  run(first, 'run', '--cwd', '../second', '--state-root', '../shared', 'commit',
    'git', 'commit', '--allow-empty', '-m', 'private commit')
  const head = git(second, 'rev-parse', 'HEAD')
  const log = read(join(shared, '.crew/live.log'))
  assert.match(log, new RegExp('COMMIT ' + head))
  assert.doesNotMatch(log, /a private path|private commit/)
  assert.equal(existsSync(join(first, '.crew')), false)
  assert.equal(existsSync(join(second, '.crew')), false)
})

test('rejects aliased logs before writing a record', t => {
  const { first, shared } = fixture(t)
  run(first, 'init', '--state-root', '../shared')
  const outside = join(first, 'outside.log')
  writeFileSync(outside, 'untouched\n')
  const live = join(shared, '.crew/live.log')
  const sessionFile = join(shared, '.crew/sessions/shared-session.log')
  const before = read(sessionFile)
  rmSync(live)
  for (const createAlias of [symlinkSync, linkSync]) {
    createAlias(outside, live)
    const result = cliResult(first, 'say', '--state-root', '../shared', 'private marker')
    assert.notEqual(result.status, 0, result.stderr)
    assert.match(result.stderr, /Unsafe project state log/)
    assert.equal(read(outside), 'untouched\n')
    assert.equal(read(sessionFile), before)
    rmSync(live)
  }
})

test('appends every concurrent record intact from two directories to one session and feed', async t => {
  const { first, second, shared } = fixture(t)
  run(first, 'init', '--state-root', '../shared')
  const records = Array.from({ length: 32 }, (_, i) => `message-${i} ${'x'.repeat(4096)}`)
  await Promise.all(records.map((message, i) => execute(process.execPath,
    [cli, 'say', '--state-root', '../shared', message], { cwd: i % 2 ? first : second, env })))
  for (const name of ['live.log', 'sessions/shared-session.log']) {
    const file = join(shared, '.crew', name)
    const lines = read(file).trimEnd().split('\n')
    assert.equal(lines.length, 2 + records.length * 3)
    const messages = lines.map(line => line.split(' MESSAGE ')[1]).filter(Boolean)
    assert.deepEqual(messages.sort(), records.sort())
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
})
