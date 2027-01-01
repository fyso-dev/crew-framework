import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const node = process.execPath

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-run-cwd-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'state')
  mkdirSync(state)
  assert.equal(spawnSync(node, [cli, 'init'], { cwd: state, encoding: 'utf8' }).status, 0)
  mkdirSync(join(root, 'worktree', 'code'), { recursive: true })
  mkdirSync(join(root, 'elsewhere'))
  const run = (cwd, label, program, extra = {}) => spawnSync(node, [cli, 'run', '--state-root', state, '--cwd', cwd, '--', label, ...program], {
    cwd: state, encoding: 'utf8',
    env: { ...process.env, CREW_SESSION: 'ETP-1', CREW_AGENT: 'Worker', CREW_MODEL: 'test-model', ...extra },
  })
  const evidence = () => (existsSync(join(state, '.crew', 'sessions', 'run-cwd.jsonl'))
    ? readFileSync(join(state, '.crew', 'sessions', 'run-cwd.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [])
  return { root, state, run, evidence }
}

test('every run records the real directory it executes in, symlinks resolved', t => {
  const { root, run, evidence } = fixture(t)
  symlinkSync(join(root, 'worktree', 'code'), join(root, 'alias'))
  const result = run(join(root, 'alias'), 'where', [node, '-e', 'process.stdout.write(process.cwd())'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, join(root, 'worktree', 'code'), 'the wrapped process runs in the real directory')
  const [record] = evidence()
  assert.deepEqual([record.session, record.label, record.agent, record.cwd], ['ETP-1', 'where', 'Worker', join(root, 'worktree', 'code')])
  assert.match(record.executionId, /^[0-9a-f-]{36}$/)
  assert.equal(record.requiredRoot, undefined)
  const status = spawnSync(node, [cli, 'status', '--state-root', join(root, 'state')], { encoding: 'utf8' })
  assert.equal(status.status, 0, status.stderr)
  assert.equal(record.framework, JSON.parse(status.stdout).build)
  const source = fileURLToPath(new URL('..', import.meta.url))
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).stdout.trim()
  assert.match(record.framework, new RegExp('\\+' + head + '(-dirty)?$'))
})

test('with a required root the run starts only inside it, and the guard does not leak to the wrapped command', t => {
  const { root, run, evidence } = fixture(t)
  const result = run(join(root, 'worktree', 'code'), 'inside', [node, '-e', 'process.stdout.write(String(process.env.CREW_REQUIRE_CWD_WITHIN))'],
    { CREW_REQUIRE_CWD_WITHIN: join(root, 'worktree') })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'undefined', 'nested runs keep their own directory')
  assert.equal(evidence()[0].requiredRoot, join(root, 'worktree'))
})

test('a run whose real directory is outside the required root is refused before START: nothing executes, nothing is logged', t => {
  const { root, state, run, evidence } = fixture(t)
  symlinkSync(join(root, 'elsewhere'), join(root, 'worktree', 'escape'))
  const marker = join(root, 'ran')
  const program = [node, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`]
  for (const cwd of [join(root, 'elsewhere'), join(root, 'worktree', 'escape'), join(root, 'worktree', 'missing'), join(root, 'worktree', 'code', '..', '..', 'elsewhere')]) {
    const result = run(cwd, 'outside', program, { CREW_REQUIRE_CWD_WITHIN: join(root, 'worktree') })
    assert.notEqual(result.status, 0, cwd)
    assert.match(result.stderr, /outside the required root|does not exist/, cwd)
  }
  assert.equal(existsSync(marker), false)
  assert.deepEqual(evidence(), [])
  assert.doesNotMatch(readFileSync(join(state, '.crew', 'live.log'), 'utf8'), /ETP-1.*START/)
})
